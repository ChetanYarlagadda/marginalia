// ---------------------------------------------------------------------------
// anchor.js -- THE CORE IDEA OF THE WHOLE EXTENSION.
//
// A highlight is not a DOM element. It is a set of coordinates into the
// page's text. Store a <mark> and it dies the moment the site ships a
// redesign; store coordinates plus the quote itself and it survives.
//
// We record three selectors, from the W3C Web Annotation model:
//   1. TextQuoteSelector    -- exact text + 48 chars of prefix/suffix context.
//                              Survives DOM changes. Ambiguous on repeated text,
//                              which is exactly what the context disambiguates.
//   2. TextPositionSelector -- character offsets into the flattened text.
//                              O(1) to check, but breaks if anything above the
//                              highlight changes length.
//   3. Fuzzy fallback       -- whitespace-normalised search, then head/tail
//                              anchors, for text that was lightly edited.
//
// Strategy on load: try (2) for free, fall back to (1), then to (3). Anything
// still unfound is an "orphan" -- kept in the DB, shown in the sidebar, never
// silently deleted.
// ---------------------------------------------------------------------------
self.MG = self.MG || {};

(() => {
  const CONTEXT = 48;
  // Skipped wholesale. Must be IDENTICAL at describe-time and locate-time or
  // every offset shifts and nothing ever re-anchors.
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "SELECT", "OPTION", "TEMPLATE", "SVG", "MATH", "IFRAME", "OBJECT", "CANVAS", "AUDIO", "VIDEO"]);

  // A flattened, addressable view of a subtree's text.
  class TextIndex {
    constructor(root) {
      this.root = root;
      this.nodes = [];
      this.starts = [];
      let text = "";
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode(n) {
          if (!n.nodeValue) return NodeFilter.FILTER_REJECT;
          for (let p = n.parentElement; p && p !== root.parentElement; p = p.parentElement) {
            if (SKIP.has(p.tagName)) return NodeFilter.FILTER_REJECT;
            if (p.getAttribute && p.getAttribute("aria-hidden") === "true") return NodeFilter.FILTER_REJECT;
            if (p.dataset && p.dataset.mgUi === "1") return NodeFilter.FILTER_REJECT; // our own UI
          }
          return NodeFilter.FILTER_ACCEPT;
        }
      });
      let n;
      while ((n = walker.nextNode())) {
        this.nodes.push(n);
        this.starts.push(text.length);
        text += n.nodeValue;
      }
      this.text = text;
    }

    // Binary search: which text node contains this global char offset?
    nodeAt(offset) {
      let lo = 0, hi = this.starts.length - 1, best = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (this.starts[mid] <= offset) { best = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return best;
    }

    offsetsFromRange(range) {
      const at = (node, off) => {
        if (node.nodeType === Node.TEXT_NODE) {
          const i = this.nodes.indexOf(node);
          return i < 0 ? null : this.starts[i] + off;
        }
        // Container is an element: walk to the nearest text node boundary.
        const kid = node.childNodes[off] || node.lastChild;
        if (!kid) return null;
        const w = document.createTreeWalker(kid, NodeFilter.SHOW_TEXT);
        const first = w.nextNode();
        const i = first ? this.nodes.indexOf(first) : -1;
        return i < 0 ? null : this.starts[i];
      };
      const start = at(range.startContainer, range.startOffset);
      const end = at(range.endContainer, range.endOffset);
      if (start == null || end == null) return null;
      return { start: Math.min(start, end), end: Math.max(start, end) };
    }

    rangeFromOffsets(start, end) {
      if (start == null || end == null || start >= this.text.length) return null;
      end = Math.min(end, this.text.length);
      const si = this.nodeAt(start), ei = this.nodeAt(end);
      const r = document.createRange();
      try {
        r.setStart(this.nodes[si], Math.min(start - this.starts[si], this.nodes[si].nodeValue.length));
        r.setEnd(this.nodes[ei], Math.min(end - this.starts[ei], this.nodes[ei].nodeValue.length));
      } catch { return null; }
      return r.collapsed ? null : r;
    }
  }

  // Whitespace-normalised copy of a string + a map back to raw offsets.
  function normalize(text) {
    let out = "", map = [];
    let prevSpace = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      const isSpace = /\s/.test(c);
      if (isSpace) {
        if (prevSpace) continue;
        out += " "; map.push(i); prevSpace = true;
      } else {
        out += c; map.push(i); prevSpace = false;
      }
    }
    return { text: out, map };
  }

  function contextScore(text, at, len, prefix, suffix) {
    const gotPre = text.slice(Math.max(0, at - prefix.length), at);
    const gotSuf = text.slice(at + len, at + len + suffix.length);
    const tail = (a, b) => {
      let n = 0;
      while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
      return n;
    };
    const head = (a, b) => {
      let n = 0;
      while (n < a.length && n < b.length && a[n] === b[n]) n++;
      return n;
    };
    return tail(prefix, gotPre) + head(suffix, gotSuf);
  }

  MG.anchor = {
    TextIndex,
    index: (root) => new TextIndex(root),

    // Range -> storable selector bundle.
    describe(range, idx) {
      const off = idx.offsetsFromRange(range);
      if (!off) return null;
      const { start, end } = off;
      const exact = idx.text.slice(start, end);
      if (!exact.trim()) return null;
      return {
        exact,
        prefix: idx.text.slice(Math.max(0, start - CONTEXT), start),
        suffix: idx.text.slice(end, end + CONTEXT),
        start,
        end
      };
    },

    // Selector bundle -> {start, end, how} or null.
    resolve(sel, idx) {
      const T = idx.text;
      const { exact, prefix = "", suffix = "", start = 0, end = 0 } = sel;
      if (!exact) return null;

      // (2) Position selector -- free when the page hasn't changed.
      if (T.slice(start, end) === exact) return { start, end, how: "position" };

      // (1) Quote selector -- every occurrence, scored by context + proximity.
      let best = null, bestScore = -Infinity;
      for (let i = T.indexOf(exact); i >= 0; i = T.indexOf(exact, i + 1)) {
        const ctx = contextScore(T, i, exact.length, prefix, suffix);
        const drift = Math.abs(i - start) / Math.max(1, T.length);
        const score = ctx * 10 - drift; // context dominates, position tie-breaks
        if (score > bestScore) { bestScore = score; best = i; }
      }
      if (best != null) return { start: best, end: best + exact.length, how: "quote" };

      // (3) Fuzzy -- whitespace differences only.
      const nT = normalize(T), nE = normalize(exact);
      let j = nT.text.indexOf(nE.text);
      if (j >= 0) {
        const s = nT.map[j];
        const e = nT.map[Math.min(nT.map.length - 1, j + nE.text.length - 1)] + 1;
        return { start: s, end: e, how: "fuzzy" };
      }

      // (3b) Head/tail anchors -- the paragraph was edited in the middle.
      if (exact.length > 60) {
        const head = exact.slice(0, 30), tail = exact.slice(-30);
        const h = T.indexOf(head);
        const t = h >= 0 ? T.indexOf(tail, h + head.length) : -1;
        if (h >= 0 && t > h && t - h < exact.length * 3) {
          return { start: h, end: t + tail.length, how: "partial" };
        }
      }
      return null;
    },

    // Convenience: selector bundle -> live Range.
    locate(sel, idx) {
      const hit = this.resolve(sel, idx);
      if (!hit) return null;
      const range = idx.rangeFromOffsets(hit.start, hit.end);
      return range ? { range, ...hit } : null;
    }
  };
})();

// ---------------------------------------------------------------------------
// highlighter.js -- paint ranges WITHOUT touching the DOM.
//
// The old way was wrapping text in <mark> elements. That mutates the page:
// it breaks React reconciliation, trips MutationObservers, splits text nodes
// so the next highlight's offsets shift, and can't span block boundaries.
//
// The CSS Custom Highlight API (Chrome 105+) instead registers Range objects
// with the document and styles them via the ::highlight() pseudo-element.
// Zero DOM mutation. Ranges can overlap freely. This is the right tool.
//
// CSP note: we install styles via adoptedStyleSheets (CSSOM), never an inline
// <style> element -- a site with `style-src 'self'` would block the latter.
// ---------------------------------------------------------------------------
self.MG = self.MG || {};

(() => {
  const SUPPORTED =
    typeof CSS !== "undefined" && CSS.highlights && typeof Highlight === "function";

  let stylesInstalled = false;

  function css() {
    const rules = MG.COLORS.map(
      (c) => `::highlight(mg-${c.id}){background-color:${c.bg};color:inherit;text-decoration:none;}` +
             `::highlight(mg-${c.id}-active){background-color:${c.bg.replace(/[\d.]+\)$/, "0.85)")};color:inherit;}`
    ).join("\n");
    return rules + `\n::highlight(mg-orphan){background:repeating-linear-gradient(45deg,rgba(148,163,184,.25) 0 6px,transparent 6px 12px);}`;
  }

  function installStyles(doc = document) {
    if (stylesInstalled) return;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css());
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet];
      stylesInstalled = true;
    } catch {
      // Very old engine: fall back to a <style> tag and accept CSP risk.
      const el = doc.createElement("style");
      el.dataset.mgUi = "1";
      el.textContent = css();
      (doc.head || doc.documentElement).appendChild(el);
      stylesInstalled = true;
    }
  }

  // items: [{ id, color, start, end }] -- offsets, already resolved.
  // Returns a Map id -> Range for hit-testing and scroll-to.
  function render(idx, items, opts = {}) {
    installStyles(idx.root.ownerDocument || document);
    const ranges = new Map();
    const buckets = new Map();

    for (const it of items) {
      const range = idx.rangeFromOffsets(it.start, it.end);
      if (!range) continue;
      ranges.set(it.id, range);
      const name = it.id === opts.activeId
        ? `mg-${it.color}-active`
        : `mg-${it.color || "yellow"}`;
      if (!buckets.has(name)) buckets.set(name, []);
      buckets.get(name).push(range);
    }

    if (SUPPORTED) {
      // Clear only our own registrations; leave the page's alone.
      for (const key of [...CSS.highlights.keys()]) {
        if (String(key).startsWith("mg-")) CSS.highlights.delete(key);
      }
      for (const [name, rs] of buckets) CSS.highlights.set(name, new Highlight(...rs));
    } else {
      wrapFallback(idx, items);
    }
    return ranges;
  }

  // Legacy path: wrap each range's text nodes in <mark>. Mutates the DOM, so
  // callers must rebuild their TextIndex afterwards.
  function wrapFallback(idx, items) {
    for (const it of items) {
      const range = idx.rangeFromOffsets(it.start, it.end);
      if (!range) continue;
      const color = MG.colorById(it.color);
      const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
      const touched = [];
      let n;
      while ((n = walker.nextNode())) if (range.intersectsNode(n)) touched.push(n);
      for (const node of touched) {
        const r = document.createRange();
        r.selectNodeContents(node);
        if (node === range.startContainer) r.setStart(node, range.startOffset);
        if (node === range.endContainer) r.setEnd(node, range.endOffset);
        if (r.collapsed) continue;
        const mark = document.createElement("mark");
        mark.dataset.mgId = it.id;
        mark.style.cssText = `background:${color.bg};color:inherit;`;
        try { r.surroundContents(mark); } catch {}
      }
    }
  }

  function clear() {
    if (!SUPPORTED) {
      document.querySelectorAll("mark[data-mg-id]").forEach((m) => {
        m.replaceWith(...m.childNodes);
      });
      return;
    }
    for (const key of [...CSS.highlights.keys()]) {
      if (String(key).startsWith("mg-")) CSS.highlights.delete(key);
    }
  }

  // The API's one real drawback: highlights aren't elements, so they can't be
  // click targets. We resolve clicks by mapping the click point back to a text
  // offset and testing it against the stored ranges.
  function hitTest(x, y, idx, items) {
    let node, offset;
    if (document.caretPositionFromPoint) {
      const pos = document.caretPositionFromPoint(x, y);
      if (!pos) return null;
      node = pos.offsetNode; offset = pos.offset;
    } else if (document.caretRangeFromPoint) {
      const r = document.caretRangeFromPoint(x, y);
      if (!r) return null;
      node = r.startContainer; offset = r.startOffset;
    } else return null;

    if (!node || node.nodeType !== Node.TEXT_NODE) return null;
    const i = idx.nodes.indexOf(node);
    if (i < 0) return null;
    const at = idx.starts[i] + offset;
    // Innermost match wins when highlights overlap.
    let hit = null;
    for (const it of items) {
      if (at >= it.start && at <= it.end) {
        if (!hit || it.end - it.start < hit.end - hit.start) hit = it;
      }
    }
    return hit;
  }

  MG.highlighter = { SUPPORTED, render, clear, hitTest, installStyles };
})();

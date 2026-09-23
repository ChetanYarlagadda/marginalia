// ---------------------------------------------------------------------------
// frame.js -- runs INSIDE the sandboxed reader iframe.
//
// Why a sandboxed iframe at all: the saved HTML came from the internet. Even
// though extract.js sanitised it with an allow-list, rendering it directly in
// the extension's own origin would mean one sanitiser bug = full access to
// chrome.* APIs and the whole archive. The iframe has `allow-scripts` but NOT
// `allow-same-origin`, so it runs in an opaque origin: our script works, and
// the document can't reach the parent, the extension APIs, or storage.
//
// Consequence: no blob: URLs from the parent (origin-scoped), so offline
// images are inlined as data: URIs. And all parent<->frame traffic is
// postMessage.
//
// It reuses anchor.js and highlighter.js unchanged -- the same code that
// anchors highlights on the live page anchors them here, against a different
// DOM. That is the payoff of storing quotes instead of DOM paths.
// ---------------------------------------------------------------------------
(() => {
  const root = document.getElementById("mg-article");
  const data = window.__MG_DATA__ || { highlights: [] };
  let items = [];
  let idx = null;
  let ranges = new Map();

  const post = (msg) => parent.postMessage({ ...msg, __mg: true }, "*");

  function reindex() { idx = MG.anchor.index(root); }

  function resolveAll(list) {
    reindex();
    return list.map((h) => {
      const hit = MG.anchor.resolve(h, idx);
      return hit ? { ...h, start: hit.start, end: hit.end, how: hit.how, orphan: false }
                 : { ...h, orphan: true };
    });
  }

  function paint(activeId) {
    ranges = MG.highlighter.render(idx, items.filter((h) => !h.orphan), { activeId });
  }

  function setHighlights(list) {
    items = resolveAll(list);
    paint();
    post({
      type: "MG_PLACED",
      placed: items.filter((h) => !h.orphan).map((h) => h.id),
      orphans: items.filter((h) => h.orphan).map((h) => h.id)
    });
  }

  // ---- selection toolbar -------------------------------------------------
  const bar = document.createElement("div");
  bar.id = "mg-bar";
  bar.dataset.mgUi = "1";
  MG.COLORS.forEach((c) => {
    const b = document.createElement("button");
    b.style.background = c.dot;
    b.title = c.label;
    b.onmousedown = (e) => { e.preventDefault(); create(c.id); };
    bar.appendChild(b);
  });
  document.body.appendChild(bar);

  function showBar(rect) {
    bar.classList.add("show");
    const w = bar.offsetWidth, h = bar.offsetHeight;
    let left = rect.left + rect.width / 2 - w / 2 + window.scrollX;
    let top = rect.top - h - 8 + window.scrollY;
    if (rect.top - h - 8 < 0) top = rect.bottom + 8 + window.scrollY;
    bar.style.left = Math.max(6, Math.min(left, window.innerWidth - w - 6)) + "px";
    bar.style.top = top + "px";
  }
  const hideBar = () => bar.classList.remove("show");

  function create(color) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) return;
    reindex();
    const desc = MG.anchor.describe(range, idx);
    hideBar();
    sel.removeAllRanges();
    if (desc) post({ type: "MG_NEW", desc, color });
  }

  document.addEventListener("mouseup", (e) => {
    if (bar.contains(e.target)) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || String(sel).trim().length < 2) return hideBar();
      showBar(sel.getRangeAt(0).getBoundingClientRect());
    }, 10);
  });

  document.addEventListener("mousedown", (e) => {
    if (bar.contains(e.target)) return;
    hideBar();
    if (!idx || !items.length) return;
    const hit = MG.highlighter.hitTest(e.clientX, e.clientY, idx, items.filter((h) => !h.orphan));
    if (hit) { paint(hit.id); post({ type: "MG_FOCUS", id: hit.id }); }
  });

  // ---- messages from the library page -----------------------------------
  window.addEventListener("message", (ev) => {
    if (ev.source !== parent || !ev.data || !ev.data.__mg) return;   // ignore page noise
    const m = ev.data;
    if (m.type === "MG_SET") setHighlights(m.highlights || []);
    if (m.type === "MG_SCROLL") {
      const r = ranges.get(m.id);
      if (r) {
        const rect = r.getBoundingClientRect();
        window.scrollTo({ top: window.scrollY + rect.top - window.innerHeight / 3, behavior: "smooth" });
        paint(m.id);
      }
    }
    if (m.type === "MG_ACTIVE") paint(m.id);
  });

  setHighlights(data.highlights);
  post({ type: "MG_READY", words: MG.wordCount(root.textContent || "") });
})();

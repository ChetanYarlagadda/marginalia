// ---------------------------------------------------------------------------
// content.js -- everything that happens on the live page.
//
// Responsibilities:
//   * capture the article when asked (extract.js does the work)
//   * show the selection toolbar and turn a Range into stored selectors
//   * re-anchor and paint saved highlights on every visit
//   * survive SPA navigation
//
// It never touches IndexedDB (see the warning at the top of db.js) -- all
// persistence goes through the service worker by message.
// ---------------------------------------------------------------------------
(() => {
  if (window.__marginaliaLoaded) return;   // guard against double injection
  window.__marginaliaLoaded = true;

  const state = {
    canonicalUrl: MG.canonicalUrl(location.href),
    idx: null,
    items: [],          // [{id, color, note, exact, prefix, suffix, start, end, orphan}]
    ranges: new Map(),
    lastColor: "yellow",
    root: document.body,
    enabled: false,          // assume off until settings are read
    toolbarMode: "selection"
  };

  const send = (msg) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          void chrome.runtime.lastError;         // swallow "no receiver" noise
          resolve(res || { ok: false });
        });
      } catch { resolve({ ok: false }); }
    });

  // ======================================================================
  // UI -- lives in a shadow root so page CSS cannot reach it and our CSS
  // cannot leak out. Styles go in via adoptedStyleSheets, which is immune to
  // the page's style-src CSP.
  // ======================================================================
  const UI_CSS = `
  :host{all:initial}
  .layer{position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
  .bar,.pop{position:absolute;pointer-events:auto;background:#1b1d23;color:#e8eaed;border:1px solid #33373f;
    border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.45);display:none}
  .bar{padding:5px;gap:3px;align-items:center}
  .bar.show,.pop.show{display:flex}
  .swatch{width:22px;height:22px;border-radius:6px;border:1.5px solid rgba(255,255,255,.25);cursor:pointer;flex:0 0 auto}
  .swatch:hover{transform:scale(1.12)}
  .sep{width:1px;height:20px;background:#3a3f48;margin:0 3px}
  .btn{background:none;border:0;color:#c9ccd3;cursor:pointer;font-size:12px;padding:4px 7px;border-radius:6px;white-space:nowrap}
  .btn:hover{background:#2a2e36;color:#fff}
  .pop{flex-direction:column;padding:10px;width:290px;gap:8px}
  .pop textarea{width:100%;min-height:74px;resize:vertical;background:#12141a;color:#e8eaed;border:1px solid #3a3f48;
    border-radius:7px;padding:7px;font:13px/1.45 inherit;box-sizing:border-box}
  .pop textarea:focus{outline:none;border-color:#6b7280}
  .quote{font-size:12px;color:#9aa0aa;max-height:62px;overflow:auto;border-left:2px solid #4b5563;padding-left:8px;line-height:1.45}
  .row{display:flex;gap:6px;align-items:center;justify-content:space-between}
  .colors{display:flex;gap:4px}
  .toast{position:fixed;left:50%;transform:translateX(-50%);bottom:26px;pointer-events:none;background:#1b1d23;
    color:#e8eaed;border:1px solid #33373f;border-radius:999px;padding:9px 16px;font-size:13px;opacity:0;
    transition:opacity .18s, transform .18s;box-shadow:0 8px 28px rgba(0,0,0,.45)}
  .toast.show{opacity:1;transform:translateX(-50%) translateY(-4px)}
  `;

  let ui = null;
  function buildUI() {
    if (ui) return ui;
    const host = document.createElement("div");
    host.dataset.mgUi = "1";                 // TextIndex skips our own text
    host.style.cssText = "all:initial";
    const shadow = host.attachShadow({ mode: "closed" });
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(UI_CSS);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      const s = document.createElement("style");
      s.textContent = UI_CSS;
      shadow.appendChild(s);
    }

    const layer = document.createElement("div");
    layer.className = "layer";
    layer.innerHTML = `
      <div class="bar" part="bar">
        <div class="colors"></div>
        <div class="sep"></div>
        <button class="btn" data-act="note" title="Highlight and add a note">Note</button>
        <button class="btn" data-act="copy" title="Copy selection">Copy</button>
        <button class="btn" data-act="save" title="Save this page">Save page</button>
      </div>
      <div class="pop">
        <div class="quote"></div>
        <textarea placeholder="Your note..."></textarea>
        <div class="row">
          <div class="colors pop-colors"></div>
          <div>
            <button class="btn" data-act="delete">Delete</button>
            <button class="btn" data-act="done">Done</button>
          </div>
        </div>
      </div>
      <div class="toast"></div>`;
    shadow.appendChild(layer);
    (document.body || document.documentElement).appendChild(host);

    const mkSwatches = (el, handler) => {
      MG.COLORS.forEach((c) => {
        const b = document.createElement("div");
        b.className = "swatch";
        b.style.background = c.dot;
        b.title = c.label;
        b.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); handler(c.id); });
        el.appendChild(b);
      });
    };

    ui = {
      host, shadow,
      bar: layer.querySelector(".bar"),
      pop: layer.querySelector(".pop"),
      quote: layer.querySelector(".quote"),
      textarea: layer.querySelector("textarea"),
      toastEl: layer.querySelector(".toast"),
      editing: null
    };

    mkSwatches(layer.querySelector(".bar .colors"), (color) => createHighlight(color, false));
    mkSwatches(layer.querySelector(".pop-colors"), async (color) => {
      if (!ui.editing) return;
      await send({ type: "UPDATE_HIGHLIGHT", id: ui.editing.id, patch: { color } });
      ui.editing.color = color;
      paint();
    });

    ui.bar.addEventListener("mousedown", (e) => e.preventDefault()); // keep selection alive
    ui.bar.addEventListener("click", (e) => {
      const act = e.target.dataset?.act;
      if (act === "note") createHighlight(state.lastColor, true);
      if (act === "copy") {
        navigator.clipboard.writeText(String(window.getSelection())).then(() => toast("Copied"));
        hideBar();
      }
      if (act === "save") { send({ type: "SAVE_PAGE" }); hideBar(); }
    });

    ui.pop.addEventListener("click", async (e) => {
      const act = e.target.dataset?.act;
      if (act === "done") await closePopover();
      if (act === "delete") {
        const id = ui.editing?.id;
        if (id) {
          await send({ type: "DELETE_HIGHLIGHT", id });
          state.items = state.items.filter((h) => h.id !== id);
          paint(); toast("Highlight deleted");
        }
        ui.editing = null;
        ui.pop.classList.remove("show");
      }
    });

    return ui;
  }

  let toastTimer;
  function toast(msg) {
    const u = buildUI();
    u.toastEl.textContent = msg;
    u.toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => u.toastEl.classList.remove("show"), 1900);
  }

  function place(el, rect) {
    const u = buildUI();
    el.classList.add("show");
    const w = el.offsetWidth || 240, h = el.offsetHeight || 40;
    let left = rect.left + rect.width / 2 - w / 2;
    let top = rect.top - h - 9;
    if (top < 8) top = rect.bottom + 9;                       // flip below
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    top = Math.max(8, Math.min(top, window.innerHeight - h - 8));
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
    void u;
  }

  const hideBar = () => ui && ui.bar.classList.remove("show");

  // ======================================================================
  // Highlight lifecycle
  // ======================================================================
  function reindex() {
    state.root = document.body || document.documentElement;
    state.idx = MG.anchor.index(state.root);
  }

  function paint(activeId) {
    if (!state.idx) reindex();
    const resolved = state.items.filter((h) => !h.orphan);
    state.ranges = MG.highlighter.render(state.idx, resolved, { activeId });
  }

  async function loadHighlights() {
    if (!state.enabled) return;
    const res = await send({ type: "GET_HIGHLIGHTS", canonicalUrl: state.canonicalUrl });
    if (!res.ok) return;
    reindex();
    state.items = (res.highlights || []).map((h) => {
      const hit = MG.anchor.resolve(h, state.idx);
      return hit ? { ...h, start: hit.start, end: hit.end, how: hit.how, orphan: false }
                 : { ...h, orphan: true };
    });
    paint();
    const orphans = state.items.filter((h) => h.orphan).length;
    if (state.items.length) {
      const msg = `${state.items.length - orphans} highlight${state.items.length - orphans === 1 ? "" : "s"} restored` +
                  (orphans ? ` · ${orphans} couldn't be placed` : "");
      // Only announce when something actually needed restoring.
      if (orphans) toast(msg);
    }
  }

  async function createHighlight(color, withNote) {
    if (!state.enabled) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!state.idx) reindex();

    const desc = MG.anchor.describe(range, state.idx);
    if (!desc) { toast("Couldn't anchor that selection"); return; }

    state.lastColor = color;
    const rect = range.getBoundingClientRect();

    const res = await send({
      type: "SAVE_HIGHLIGHT",
      highlight: {
        canonicalUrl: state.canonicalUrl,
        url: location.href,
        title: document.title,
        domain: MG.domainOf(location.href),
        color, note: "",
        exact: desc.exact, prefix: desc.prefix, suffix: desc.suffix,
        start: desc.start, end: desc.end
      }
    });
    if (!res.ok) { toast("Save failed"); return; }

    const item = { ...res.highlight, start: desc.start, end: desc.end, orphan: false };
    state.items.push(item);
    sel.removeAllRanges();
    hideBar();
    paint(item.id);

    if (withNote) openPopover(item, rect);
    else toast(`Highlighted · ${MG.colorById(color).label}`);
  }

  function openPopover(item, rect) {
    const u = buildUI();
    u.editing = item;
    u.quote.textContent = item.exact.length > 220 ? item.exact.slice(0, 220) + "…" : item.exact;
    u.textarea.value = item.note || "";
    hideBar();
    place(u.pop, rect || { left: window.innerWidth / 2, top: 120, width: 0, height: 0, bottom: 160 });
    u.textarea.focus();
    paint(item.id);
  }

  async function closePopover() {
    const u = buildUI();
    if (u.editing) {
      const note = u.textarea.value.trim();
      if (note !== (u.editing.note || "")) {
        await send({ type: "UPDATE_HIGHLIGHT", id: u.editing.id, patch: { note } });
        const h = state.items.find((x) => x.id === u.editing.id);
        if (h) h.note = note;
        toast(note ? "Note saved" : "Note cleared");
      }
    }
    u.editing = null;
    u.pop.classList.remove("show");
    paint();
  }

  // ======================================================================
  // Events
  // ======================================================================
  document.addEventListener("mouseup", (e) => {
    if (!state.enabled || state.toolbarMode !== "selection") return;
    if (ui && (ui.host.contains(e.target))) return;
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !String(sel).trim()) { hideBar(); return; }
      if (String(sel).trim().length < 2) { hideBar(); return; }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (!rect.width && !rect.height) return;
      buildUI();
      place(ui.bar, rect);
    }, 10);
  }, true);

  document.addEventListener("mousedown", (e) => {
    if (!state.enabled) return;
    if (ui && ui.host.contains(e.target)) return;
    hideBar();
    // Clicking an existing highlight opens its note editor.
    if (!state.items.length || !state.idx) return;
    const hit = MG.highlighter.hitTest(e.clientX, e.clientY, state.idx, state.items.filter((h) => !h.orphan));
    if (hit) {
      const r = state.ranges.get(hit.id);
      openPopover(hit, r ? r.getBoundingClientRect() : null);
    } else if (ui && ui.pop.classList.contains("show")) {
      closePopover();
    }
  }, true);

  document.addEventListener("keydown", (e) => {
    if (!state.enabled) return;
    if (e.altKey && (e.key === "h" || e.key === "H")) {
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) { e.preventDefault(); createHighlight(state.lastColor, false); }
    }
    if (e.key === "Escape") { hideBar(); if (ui?.pop.classList.contains("show")) closePopover(); }
  }, true);

  // Repaint on resize/scroll is unnecessary (the API tracks ranges), but the
  // floating panels are position:fixed and must follow their anchor.
  window.addEventListener("scroll", () => { hideBar(); }, { passive: true, capture: true });

  // ---- SPA support -----------------------------------------------------
  // Two separate problems: (a) the URL changed, so a different set of
  // highlights applies; (b) the DOM was re-rendered under us, so our offsets
  // are stale even though the URL is the same.
  const onUrlMaybeChanged = MG.debounce(() => {
    if (!state.enabled) return;
    const next = MG.canonicalUrl(location.href);
    if (next === state.canonicalUrl) return;
    state.canonicalUrl = next;
    state.items = [];
    MG.highlighter.clear();
    loadHighlights();
  }, 250);

  const onDomChurn = MG.debounce(() => {
    if (!state.enabled || !state.items.length) return;
    reindex();
    state.items = state.items.map((h) => {
      const hit = MG.anchor.resolve(h, state.idx);
      return hit ? { ...h, start: hit.start, end: hit.end, orphan: false } : { ...h, orphan: true };
    });
    paint();
  }, 600);

  for (const m of ["pushState", "replaceState"]) {
    const orig = history[m];
    history[m] = function (...a) { const r = orig.apply(this, a); onUrlMaybeChanged(); return r; };
  }
  window.addEventListener("popstate", onUrlMaybeChanged);
  new MutationObserver(() => { onUrlMaybeChanged(); onDomChurn(); })
    .observe(document.documentElement, { childList: true, subtree: true });

  // ======================================================================
  // Messages from the service worker
  // ======================================================================
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    switch (msg.type) {
      case "PAGE_INFO": {
        const text = (document.body?.innerText || "");
        const words = MG.wordCount(text);
        sendResponse({
          ok: true, title: document.title, url: location.href,
          canonicalUrl: state.canonicalUrl, domain: MG.domainOf(location.href),
          wordCount: words, readMinutes: MG.readMinutes(words),
          highlights: state.items.length,
          orphans: state.items.filter((h) => h.orphan).length
        });
        return false;
      }
      case "CAPTURE": {
        if (!state.enabled) { sendResponse({ ok: false, error: "Marginalia is off for this site." }); return false; }
        try {
          const art = MG.extract.article(document);
          sendResponse({ ok: true, article: { ...art, url: location.href, canonicalUrl: state.canonicalUrl, domain: MG.domainOf(location.href) } });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
        return false;
      }
      case "HIGHLIGHT_SELECTION":
        if (!state.enabled) { sendResponse({ ok: false, error: "Marginalia is off for this site." }); return false; }
        createHighlight(msg.color || state.lastColor, false);
        sendResponse({ ok: true });
        return false;
      case "TOAST":
        toast(msg.message);
        sendResponse({ ok: true });
        return false;
      case "RELOAD_HIGHLIGHTS":
        loadHighlights();
        sendResponse({ ok: true });
        return false;
      case "SCROLL_TO": {
        const h = state.items.find((x) => x.id === msg.id);
        const r = h && state.ranges.get(h.id);
        if (r) {
          const rect = r.getBoundingClientRect();
          window.scrollTo({ top: window.scrollY + rect.top - window.innerHeight / 3, behavior: "smooth" });
          paint(h.id);
        }
        sendResponse({ ok: !!r });
        return false;
      }
    }
    return false;
  });

  // ======================================================================
  // The on/off switch
  //
  // Read once at startup, then watch chrome.storage. Watching means flipping
  // the toggle takes effect in every open tab immediately -- no page reload,
  // which is what makes an "off" switch feel like an off switch. The content
  // script still loads on every page (the manifest decides that), but while
  // off it registers no highlights, paints nothing, and refuses every command.
  // ======================================================================
  async function applySettings() {
    const s = await MG.settingsGet();
    const on = MG.isEnabledFor(location.href, s);
    const was = state.enabled;
    state.enabled = on;
    state.toolbarMode = s.toolbarMode;
    state.lastColor = s.defaultColor || state.lastColor;

    if (!on && was) {
      // Tear down: unpaint, hide UI, drop in-memory highlights. Nothing is
      // deleted from the database -- turning it back on restores everything.
      MG.highlighter.clear();
      hideBar();
      if (ui) { ui.pop.classList.remove("show"); ui.editing = null; }
      state.items = [];
      state.ranges = new Map();
    } else if (on && !was) {
      loadHighlights();
    }
    return on;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    if ("enabled" in changes || "disabledSites" in changes || "toolbarMode" in changes || "defaultColor" in changes) {
      applySettings();
    }
  });

  applySettings().then((on) => {
    console.log("[marginalia]", on ? "active" : "off", "on", location.hostname,
                "| Highlight API:", MG.highlighter.SUPPORTED ? "native" : "fallback");
  });
})();

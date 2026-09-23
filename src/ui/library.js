// ---------------------------------------------------------------------------
// library.js -- the archive UI. This page IS the extension origin, so unlike
// the content script it may talk to IndexedDB directly (see db.js).
// ---------------------------------------------------------------------------
(() => {
  const $ = (id) => document.getElementById(id);
  const state = {
    pages: [], highlights: [],
    filter: "all", query: "", sort: "recent",
    tag: null, domain: null, colors: new Set(),
    current: null, currentHls: []
  };

  const byPage = (pageId) => state.highlights.filter((h) => h.pageId === pageId);
  const hlsForUrl = (url) => state.highlights.filter((h) => h.canonicalUrl === url);

  let toastTimer;
  function toast(msg) {
    $("toast").textContent = msg;
    $("toast").classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $("toast").classList.remove("show"), 2000);
  }

  // =====================================================================
  // Load + derive
  // =====================================================================
  async function load() {
    [state.pages, state.highlights] = await Promise.all([MG.db.pagesAll(), MG.db.highlightsAll()]);
    renderSidebar();
    renderList();
    renderStorage();
  }

  function matches(p) {
    if (state.filter === "unread" && p.readState === "read") return false;
    if (state.filter === "read" && p.readState !== "read") return false;
    if (state.filter === "starred" && !p.starred) return false;
    if (state.filter === "annotated" && !hlsForUrl(p.canonicalUrl).length) return false;
    if (state.tag && !(p.tags || []).includes(state.tag)) return false;
    if (state.domain && p.domain !== state.domain) return false;
    if (state.colors.size) {
      const has = hlsForUrl(p.canonicalUrl).some((h) => state.colors.has(h.color));
      if (!has) return false;
    }
    if (state.query) {
      const q = state.query.toLowerCase();
      const hay = [
        p.title, p.excerpt, p.domain, (p.tags || []).join(" "), p.note || "",
        ...hlsForUrl(p.canonicalUrl).flatMap((h) => [h.exact, h.note || ""])
      ].join(" ").toLowerCase();
      // Full text last: it's the big string, so short-circuit on metadata first.
      if (!hay.includes(q) && !(p.text || "").toLowerCase().includes(q)) return false;
    }
    return true;
  }

  const SORTS = {
    recent: (a, b) => b.savedAt - a.savedAt,
    oldest: (a, b) => a.savedAt - b.savedAt,
    title: (a, b) => (a.title || "").localeCompare(b.title || ""),
    longest: (a, b) => (b.wordCount || 0) - (a.wordCount || 0),
    highlights: (a, b) => hlsForUrl(b.canonicalUrl).length - hlsForUrl(a.canonicalUrl).length
  };

  // =====================================================================
  // Sidebar
  // =====================================================================
  function renderSidebar() {
    const counts = {
      all: state.pages.length,
      unread: state.pages.filter((p) => p.readState !== "read").length,
      read: state.pages.filter((p) => p.readState === "read").length,
      starred: state.pages.filter((p) => p.starred).length,
      annotated: state.pages.filter((p) => hlsForUrl(p.canonicalUrl).length).length
    };
    const items = [
      ["all", "All pages"], ["unread", "Unread"], ["read", "Read"],
      ["starred", "Starred"], ["annotated", "With highlights"]
    ];
    $("filters").innerHTML = items.map(([k, label]) =>
      `<button class="navitem" data-f="${k}" aria-current="${state.filter === k}">
         <span>${label}</span><span class="n">${counts[k]}</span></button>`).join("");
    $("filters").querySelectorAll("[data-f]").forEach((b) => {
      b.onclick = () => { state.filter = b.dataset.f; renderSidebar(); renderList(); };
    });

    const tagCounts = {};
    state.pages.forEach((p) => (p.tags || []).forEach((t) => (tagCounts[t] = (tagCounts[t] || 0) + 1)));
    const tags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]);
    $("tags").innerHTML = tags.length
      ? tags.map(([t, n]) => `<span class="chip" data-tag="${MG.escapeHtml(t)}" aria-pressed="${state.tag === t}">${MG.escapeHtml(t)} ${n}</span>`).join("")
      : `<span class="tiny muted">No tags yet</span>`;
    $("tags").querySelectorAll("[data-tag]").forEach((el) => {
      el.onclick = () => { state.tag = state.tag === el.dataset.tag ? null : el.dataset.tag; renderSidebar(); renderList(); };
    });

    const domCounts = {};
    state.pages.forEach((p) => (domCounts[p.domain] = (domCounts[p.domain] || 0) + 1));
    const doms = Object.entries(domCounts).sort((a, b) => b[1] - a[1]).slice(0, 24);
    $("domains").innerHTML = doms.map(([d, n]) =>
      `<span class="chip" data-dom="${MG.escapeHtml(d)}" aria-pressed="${state.domain === d}">${MG.escapeHtml(d)} ${n}</span>`).join("")
      || `<span class="tiny muted">Nothing saved yet</span>`;
    $("domains").querySelectorAll("[data-dom]").forEach((el) => {
      el.onclick = () => { state.domain = state.domain === el.dataset.dom ? null : el.dataset.dom; renderSidebar(); renderList(); };
    });

    $("colorfilter").innerHTML = MG.COLORS.map((c) =>
      `<button class="sw" data-c="${c.id}" title="${c.label}" style="background:${c.dot}" aria-pressed="${state.colors.has(c.id)}"></button>`).join("");
    $("colorfilter").querySelectorAll("[data-c]").forEach((b) => {
      b.onclick = () => {
        state.colors.has(b.dataset.c) ? state.colors.delete(b.dataset.c) : state.colors.add(b.dataset.c);
        renderSidebar(); renderList();
      };
    });
  }

  async function renderStorage() {
    const s = await MG.db.stats();
    const pct = s.quota ? Math.min(100, (s.usage / s.quota) * 100).toFixed(1) : null;
    let persisted = false;
    try { persisted = await navigator.storage.persisted(); } catch {}
    $("storage").innerHTML =
      `${MG.fmtNum(s.pages)} pages · ${MG.fmtNum(s.highlights)} highlights<br>
       ${MG.fmtNum(s.words)} words archived<br>
       ${s.usage ? `${MG.fmtBytes(s.usage)} used${pct ? ` (${pct}% of quota)` : ""}<br>` : ""}
       ${persisted ? "✓ persistent" : "⚠ evictable"}`;
    $("persist").hidden = persisted;
  }

  $("persist").onclick = async () => {
    const ok = await navigator.storage.persist();
    toast(ok ? "Storage is now persistent" : "Chrome declined — try again after more use");
    renderStorage();
  };

  // =====================================================================
  // List
  // =====================================================================
  function snippet(p) {
    if (!state.query) return MG.escapeHtml(p.excerpt || "").slice(0, 260);
    const q = state.query.toLowerCase();
    const src = p.text || p.excerpt || "";
    const at = src.toLowerCase().indexOf(q);
    if (at < 0) return MG.escapeHtml(p.excerpt || "").slice(0, 260);
    const from = Math.max(0, at - 90);
    const raw = (from ? "…" : "") + src.slice(from, at + q.length + 150);
    return MG.escapeHtml(raw).replace(
      new RegExp(state.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"),
      (m) => `<mark>${m}</mark>`
    );
  }

  function renderList() {
    const rows = state.pages.filter(matches).sort(SORTS[state.sort]);
    $("count").textContent =
      `${rows.length} of ${state.pages.length} page${state.pages.length === 1 ? "" : "s"}` +
      (state.query ? ` matching “${state.query}”` : "");

    if (!rows.length) {
      $("list").innerHTML = state.pages.length
        ? `<div class="empty"><h2>Nothing matches</h2><div class="tiny">Clear the search or filters.</div></div>`
        : `<div class="empty"><h2>Your archive is empty</h2>
             <div class="tiny">Open any article and press <b>Ctrl+Shift+S</b>, or click the Marginalia icon.<br>
             Select text and press <b>Alt+H</b> to highlight without saving.</div></div>`;
      return;
    }

    $("list").innerHTML = rows.map((p) => {
      const hls = hlsForUrl(p.canonicalUrl);
      const dots = [...new Set(hls.map((h) => h.color))]
        .map((c) => `<span class="dot" style="background:var(--${c})"></span>`).join("");
      return `<article class="card" data-id="${p.id}">
        <div>
          <h3>${p.starred ? "★ " : ""}${MG.escapeHtml(p.title || p.url)}</h3>
          <div class="sub">
            <span class="chip">${MG.escapeHtml(p.domain)}</span>
            <span class="chip">${MG.fmtWhen(p.savedAt)}</span>
            <span class="chip">${MG.fmtNum(p.wordCount || 0)} words · ~${p.readMinutes || 1} min</span>
            ${p.readState === "read" ? `<span class="chip">read</span>` : ""}
            ${hls.length ? `<span class="chip">${dots} ${hls.length}</span>` : ""}
            ${(p.tags || []).map((t) => `<span class="chip">#${MG.escapeHtml(t)}</span>`).join("")}
          </div>
          <div class="ex">${snippet(p)}</div>
        </div>
        <div class="side">
          ${p.leadImage ? `<img class="thumb" src="${MG.escapeHtml(p.leadImage)}" alt="" referrerpolicy="no-referrer">` : ""}
          ${p.assetCount ? `<span class="tiny muted">${p.assetCount} imgs offline</span>` : ""}
        </div>
      </article>`;
    }).join("");

    $("list").querySelectorAll(".card").forEach((c) => {
      c.onclick = () => openReader(c.dataset.id);
    });
  }

  // =====================================================================
  // Reader
  // =====================================================================
  const blobToDataUrl = (blob) =>
    new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });

  const READER_CSS = `
  *{box-sizing:border-box}
  html{scroll-behavior:smooth}
  body{margin:0;background:var(--bg);color:var(--fg);
    font:18px/1.72 Georgia,"Iowan Old Style","Times New Roman",serif;padding:38px 22px 120px}
  #mg-article{max-width:720px;margin:0 auto}
  h1,h2,h3,h4{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;line-height:1.28;
    letter-spacing:-.015em;margin:1.7em 0 .55em}
  h1{font-size:1.85em;margin-top:0}h2{font-size:1.35em}h3{font-size:1.14em}
  p,li,blockquote{overflow-wrap:break-word}
  p{margin:0 0 1.15em}
  a{color:var(--link);text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--link) 40%,transparent)}
  img{max-width:100%;height:auto;border-radius:8px;display:block;margin:1.5em auto}
  figure{margin:1.6em 0}figcaption{font-size:.78em;color:var(--fg-2);text-align:center;margin-top:.5em;font-family:ui-sans-serif,system-ui,sans-serif}
  blockquote{margin:1.5em 0;padding:.2em 0 .2em 1.1em;border-left:3px solid var(--line);color:var(--fg-2)}
  pre{background:var(--bg-2);padding:14px 16px;border-radius:9px;overflow:auto;font-size:.76em;line-height:1.6;
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.85em;background:var(--bg-2);
    padding:.12em .35em;border-radius:4px}
  pre code{background:none;padding:0;font-size:1em}
  table{border-collapse:collapse;width:100%;font-size:.86em;margin:1.5em 0;display:block;overflow-x:auto}
  th,td{border:1px solid var(--line);padding:7px 10px;text-align:left}
  th{background:var(--bg-2)}
  hr{border:0;border-top:1px solid var(--line);margin:2.2em 0}
  .mg-head{font-family:ui-sans-serif,system-ui,sans-serif;font-size:.74em;color:var(--fg-2);
    border-bottom:1px solid var(--line);padding-bottom:12px;margin-bottom:28px}
  #mg-bar{position:absolute;display:none;gap:4px;padding:5px;background:#1b1d23;border:1px solid #33373f;
    border-radius:9px;box-shadow:0 8px 26px rgba(0,0,0,.45);z-index:9999}
  #mg-bar.show{display:flex}
  #mg-bar button{width:21px;height:21px;border-radius:6px;border:1.5px solid rgba(255,255,255,.22);cursor:pointer}
  ::selection{background:color-mix(in srgb,var(--link) 28%,transparent)}
  `;

  async function buildSrcdoc(page, highlights, dark) {
    // Swap remote <img src> for stored Blobs as data: URIs. Sandboxed iframes
    // are an opaque origin, so blob: URLs minted by this page are unreadable
    // there -- data: is the only offline option.
    let html = page.html || "";
    const assets = await MG.db.assetsByPage(page.id);
    for (const a of assets) {
      try {
        const dataUrl = await blobToDataUrl(a.blob);
        html = html.split(`src="${a.url}"`).join(`src="${dataUrl}"`);
      } catch {}
    }

    // Inline the SAME anchoring/highlighting code the live page uses. The
    // iframe is an opaque origin, so it can't load extension URLs itself --
    // we fetch the sources here and paste them in.
    const [util, anchor, highlighter, frame] = await Promise.all(
      ["src/lib/util.js", "src/lib/anchor.js", "src/lib/highlighter.js", "src/ui/frame.js"]
        .map((f) => fetch(chrome.runtime.getURL(f)).then((r) => r.text()))
    );

    const vars = dark
      ? `--bg:#14161b;--bg-2:#1b1e25;--fg:#e4e6ea;--fg-2:#9aa1ad;--line:#2b2f37;--link:#7ab3f5;`
      : `--bg:#fffefb;--bg-2:#f4f4f1;--fg:#1a1c20;--fg-2:#5b6270;--line:#e2e5ea;--link:#1d4ed8;`;

    const head = `<div class="mg-head">
      <div><b>${MG.escapeHtml(page.title || "")}</b></div>
      ${page.byline ? `<div>${MG.escapeHtml(page.byline)}</div>` : ""}
      <div>${MG.escapeHtml(page.siteName || page.domain)} · saved ${new Date(page.savedAt).toLocaleString()}
        · ${MG.fmtNum(page.wordCount || 0)} words</div></div>`;

    return `<!doctype html><html lang="${MG.escapeHtml(page.lang || "en")}"><head><meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<style>:root{${vars}}${READER_CSS}</style></head>
<body><div id="mg-article">${head}${html}</div>
<script id="mg-data" type="application/json">${JSON.stringify({ highlights }).replace(/</g, "\\u003c")}<\/script>
<script>window.__MG_DATA__=JSON.parse(document.getElementById("mg-data").textContent);<\/script>
<script>${util}<\/script><script>${anchor}<\/script><script>${highlighter}<\/script><script>${frame}<\/script>
</body></html>`;
  }

  async function openReader(pageId) {
    const page = await MG.db.pageGet(pageId);
    if (!page) return toast("That page is gone");
    state.current = page;
    state.currentHls = hlsForUrl(page.canonicalUrl).sort((a, b) => (a.start ?? 0) - (b.start ?? 0));

    $("reader").hidden = false;
    $("rtitle").textContent = page.title || page.url;
    $("rorig").href = page.url;
    $("rstar").textContent = page.starred ? "★" : "☆";
    $("rread").textContent = page.readState === "read" ? "Mark unread" : "Mark read";
    $("rtags").value = (page.tags || []).join(", ");
    $("rnote").value = page.note || "";
    $("rmeta").innerHTML =
      `${MG.escapeHtml(page.domain)} · saved ${MG.fmtWhen(page.savedAt)}<br>
       ${MG.fmtNum(page.wordCount || 0)} words · ~${page.readMinutes} min · ${page.assetCount || 0} images offline<br>
       extraction: ${page.quality || "good"}${page.saveCount > 1 ? ` · re-saved ${page.saveCount}×` : ""}`;

    const theme = document.documentElement.dataset.theme;
    const dark = theme === "dark" ||
                 (theme !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
    $("frame").srcdoc = await buildSrcdoc(page, state.currentHls, dark);
    renderHighlightList();
    location.hash = `page=${encodeURIComponent(pageId)}`;
  }

  function closeReader() {
    $("reader").hidden = true;
    $("frame").srcdoc = "";
    state.current = null;
    location.hash = "";
    renderList();
  }

  function renderHighlightList(placedIds) {
    const list = state.currentHls;
    $("hcount").textContent = `Highlights (${list.length})`;
    if (!list.length) {
      $("hlist").innerHTML = `<div class="tiny muted">Select text in the saved page to highlight it here.</div>`;
      return;
    }
    $("hlist").innerHTML = list.map((h) => {
      const orphan = placedIds && !placedIds.includes(h.id);
      return `<div class="hcard ${orphan ? "orphan" : ""}" data-id="${h.id}"
                   style="border-left-color:var(--${h.color})">
        <div>${MG.escapeHtml(h.exact.length > 260 ? h.exact.slice(0, 260) + "…" : h.exact)}</div>
        ${h.note ? `<div class="note">${MG.escapeHtml(h.note)}</div>` : ""}
        <div class="row">
          <span class="tiny muted">${MG.fmtWhen(h.createdAt)}${orphan ? " · not found in text" : ""}</span>
          <span>
            <button class="btn ghost tiny" data-note="${h.id}">Note</button>
            <button class="btn ghost tiny" data-del="${h.id}">×</button>
          </span>
        </div></div>`;
    }).join("");

    $("hlist").querySelectorAll(".hcard").forEach((el) => {
      el.onclick = (e) => {
        if (e.target.dataset.del || e.target.dataset.note) return;
        $("frame").contentWindow.postMessage({ __mg: true, type: "MG_SCROLL", id: el.dataset.id }, "*");
      };
    });
    $("hlist").querySelectorAll("[data-del]").forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation();
        await MG.db.highlightDelete(b.dataset.del);
        state.highlights = state.highlights.filter((h) => h.id !== b.dataset.del);
        state.currentHls = state.currentHls.filter((h) => h.id !== b.dataset.del);
        pushHighlightsToFrame();
        renderHighlightList();
        toast("Highlight deleted");
      };
    });
    $("hlist").querySelectorAll("[data-note]").forEach((b) => {
      b.onclick = async (e) => {
        e.stopPropagation();
        const h = state.currentHls.find((x) => x.id === b.dataset.note);
        const note = prompt("Note for this highlight:", h.note || "");
        if (note === null) return;
        await MG.db.patchHighlight(h.id, { note });
        h.note = note;
        renderHighlightList();
      };
    });
  }

  const pushHighlightsToFrame = () =>
    $("frame").contentWindow?.postMessage({ __mg: true, type: "MG_SET", highlights: state.currentHls }, "*");

  // ---- iframe -> parent -------------------------------------------------
  window.addEventListener("message", async (ev) => {
    if (ev.source !== $("frame").contentWindow || !ev.data?.__mg) return;
    const m = ev.data;

    if (m.type === "MG_PLACED") renderHighlightList(m.placed);

    if (m.type === "MG_NEW") {
      const page = state.current;
      const h = await MG.db.saveHighlight({
        pageId: page.id, canonicalUrl: page.canonicalUrl, url: page.url,
        title: page.title, domain: page.domain, color: m.color, note: "",
        exact: m.desc.exact, prefix: m.desc.prefix, suffix: m.desc.suffix,
        start: m.desc.start, end: m.desc.end, origin: "reader"
      });
      state.highlights.push(h);
      state.currentHls = hlsForUrl(page.canonicalUrl).sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
      pushHighlightsToFrame();
      renderHighlightList();
      toast("Highlighted");
    }

    if (m.type === "MG_FOCUS") {
      const el = $("hlist").querySelector(`[data-id="${m.id}"]`);
      if (el) { el.scrollIntoView({ block: "nearest", behavior: "smooth" }); el.style.borderColor = "var(--accent)"; setTimeout(() => (el.style.borderColor = ""), 900); }
    }
  });

  // ---- reader chrome ----------------------------------------------------
  $("rback").onclick = closeReader;
  $("rstar").onclick = async () => {
    const p = await MG.db.patchPage(state.current.id, { starred: !state.current.starred });
    state.current = p;
    Object.assign(state.pages.find((x) => x.id === p.id), p);
    $("rstar").textContent = p.starred ? "★" : "☆";
    renderSidebar();
  };
  $("rread").onclick = async () => {
    const next = state.current.readState === "read" ? "unread" : "read";
    const p = await MG.db.patchPage(state.current.id, { readState: next });
    state.current = p;
    Object.assign(state.pages.find((x) => x.id === p.id), p);
    $("rread").textContent = next === "read" ? "Mark unread" : "Mark read";
    renderSidebar();
  };
  $("rdel").onclick = async () => {
    if (!confirm(`Delete “${state.current.title}” and its highlights? This can't be undone.`)) return;
    await MG.db.pageDelete(state.current.id);
    toast("Deleted");
    closeReader();
    await load();
  };
  $("rtags").onchange = async () => {
    const tags = $("rtags").value.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
    const p = await MG.db.patchPage(state.current.id, { tags });
    state.current = p;
    Object.assign(state.pages.find((x) => x.id === p.id), p);
    renderSidebar();
    toast("Tags saved");
  };
  $("rnote").onchange = async () => {
    await MG.db.patchPage(state.current.id, { note: $("rnote").value });
    toast("Note saved");
  };

  function toMarkdown(page, hls) {
    const lines = [
      `# ${page.title}`, "",
      `> ${page.url}`,
      `> Saved ${new Date(page.savedAt).toISOString().slice(0, 10)} · ${MG.fmtNum(page.wordCount)} words`,
      page.byline ? `> By ${page.byline}` : "", ""
    ];
    if (page.note) lines.push("## My notes", "", page.note, "");
    if (hls.length) {
      lines.push(`## Highlights (${hls.length})`, "");
      for (const h of hls) {
        lines.push(`- ==${h.exact.replace(/\s+/g, " ").trim()}==`);
        if (h.note) lines.push(`  - ${h.note}`);
      }
      lines.push("");
    }
    if ((page.tags || []).length) lines.push((page.tags || []).map((t) => `#${t}`).join(" "), "");
    return lines.filter((l) => l !== "").join("\n") + "\n";
  }

  const download = (name, text, type = "text/plain") => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  $("rmd").onclick = () => {
    const slug = (state.current.title || "page").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60);
    download(`${slug}.md`, toMarkdown(state.current, state.currentHls), "text/markdown");
    toast("Markdown downloaded");
  };
  $("hcopy").onclick = () => {
    navigator.clipboard.writeText(toMarkdown(state.current, state.currentHls));
    toast("Copied to clipboard");
  };

  // ---- topbar -----------------------------------------------------------
  $("q").oninput = MG.debounce(() => { state.query = $("q").value.trim(); renderList(); }, 180);
  $("sort").onchange = () => { state.sort = $("sort").value; renderList(); };
  $("theme").onclick = () => {
    const cur = document.documentElement.dataset.theme;
    const next = cur === "dark" ? "light" : cur === "light" ? "" : "dark";
    if (next) document.documentElement.dataset.theme = next;
    else delete document.documentElement.dataset.theme;
    localStorage.setItem("mg-theme", next);
    if (state.current) openReader(state.current.id);
  };
  $("export").onclick = async () => {
    const data = await MG.db.exportAll();
    download(`marginalia-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2), "application/json");
    toast(`Exported ${data.pages.length} pages`);
  };
  $("importBtn").onclick = () => $("importFile").click();
  $("importFile").onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const res = await MG.db.importAll(JSON.parse(await file.text()));
      toast(`Imported ${res.added} pages (${res.merged} already here)`);
      await load();
    } catch (err) { toast(`Import failed: ${err.message}`); }
    e.target.value = "";
  };

  document.addEventListener("keydown", (e) => {
    if (e.key === "/" && document.activeElement !== $("q") && $("reader").hidden) { e.preventDefault(); $("q").focus(); }
    if (e.key === "Escape") { if (!$("reader").hidden) closeReader(); else { $("q").value = ""; state.query = ""; renderList(); } }
  });

  // ---- boot -------------------------------------------------------------
  try {
    const saved = localStorage.getItem("mg-theme");
    if (saved) document.documentElement.dataset.theme = saved;
  } catch {}

  load().then(() => {
    const m = /page=([^&]+)/.exec(location.hash);
    if (m) openReader(decodeURIComponent(m[1]));
    navigator.storage?.persist?.().catch(() => {});
  });
})();

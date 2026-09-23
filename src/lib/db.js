// ---------------------------------------------------------------------------
// db.js -- IndexedDB, raw (no Dexie). Deliberately dependency-free so you can
// see the actual API.
//
// !! CRITICAL GOTCHA !!
// A content script shares the PAGE's storage origin. If you call indexedDB
// from content.js you write into nytimes.com's database, not yours -- and it
// vanishes when the user clears site data. So this file is loaded ONLY in the
// service worker and in extension pages. The content script asks the service
// worker to persist things via messages. That is the single most important
// architectural constraint in this extension.
//
// Why IndexedDB and not chrome.storage.local:
//   - storage.local is one JSON blob, ~10MB, serialised on every write
//   - IndexedDB stores Blobs natively and gives you real indexes
// ---------------------------------------------------------------------------
self.MG = self.MG || {};

(() => {
  const NAME = "marginalia";
  const VERSION = 1;
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);

      req.onupgradeneeded = (ev) => {
        const db = req.result;
        const from = ev.oldVersion;

        if (from < 1) {
          // --- pages: one row per saved document -----------------------------
          const pages = db.createObjectStore("pages", { keyPath: "id" });
          pages.createIndex("canonicalUrl", "canonicalUrl", { unique: true });
          pages.createIndex("savedAt", "savedAt");
          pages.createIndex("domain", "domain");
          pages.createIndex("tags", "tags", { multiEntry: true }); // one entry per tag
          pages.createIndex("readState", "readState");

          // --- highlights: separate store, not nested in pages ---------------
          // Nesting would mean rewriting the whole page record (incl. its HTML)
          // every time you highlight a sentence. Separate store = cheap writes
          // and highlights can exist for a URL you never saved.
          const hl = db.createObjectStore("highlights", { keyPath: "id" });
          hl.createIndex("pageId", "pageId");
          hl.createIndex("canonicalUrl", "canonicalUrl");
          hl.createIndex("createdAt", "createdAt");
          hl.createIndex("color", "color");

          // --- assets: image Blobs for offline reading ------------------------
          const assets = db.createObjectStore("assets", { keyPath: "id" });
          assets.createIndex("pageId", "pageId");

          db.createObjectStore("meta", { keyPath: "key" });
        }
      };

      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("IndexedDB blocked by another tab"));
    });
    return dbp;
  }

  // Promise wrapper. IndexedDB's event API is from 2010; this is the whole
  // reason libraries like Dexie exist.
  const wrap = (req) =>
    new Promise((res, rej) => {
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });

  async function store(name, mode = "readonly") {
    const db = await open();
    return db.transaction(name, mode).objectStore(name);
  }

  const put    = async (s, v)     => wrap((await store(s, "readwrite")).put(v));
  const get    = async (s, k)     => wrap((await store(s)).get(k));
  const all    = async (s)        => wrap((await store(s)).getAll());
  const del    = async (s, k)     => wrap((await store(s, "readwrite")).delete(k));
  const byIndex = async (s, i, k) => wrap((await store(s)).index(i).getAll(k));

  MG.db = {
    open,

    // ---- pages -----------------------------------------------------------
    async savePage(page) {
      const existing = await this.pageByUrl(page.canonicalUrl);
      const row = existing
        ? { ...existing, ...page, id: existing.id, savedAt: existing.savedAt, updatedAt: Date.now(), saveCount: (existing.saveCount || 1) + 1 }
        : { ...page, id: page.id || MG.uid(), savedAt: Date.now(), updatedAt: Date.now(), saveCount: 1 };
      await put("pages", row);
      return row;
    },
    pageGet: (id) => get("pages", id),
    async pageByUrl(canonicalUrl) {
      const s = await store("pages");
      return wrap(s.index("canonicalUrl").get(canonicalUrl));
    },
    pagesAll: () => all("pages"),
    async patchPage(id, patch) {
      const p = await get("pages", id);
      if (!p) return null;
      const row = { ...p, ...patch, updatedAt: Date.now() };
      await put("pages", row);
      return row;
    },
    async pageDelete(id) {
      // Cascade by hand -- IndexedDB has no foreign keys.
      const hls = await byIndex("highlights", "pageId", id);
      const ass = await byIndex("assets", "pageId", id);
      await Promise.all([
        ...hls.map((h) => del("highlights", h.id)),
        ...ass.map((a) => del("assets", a.id)),
        del("pages", id)
      ]);
      return { highlights: hls.length, assets: ass.length };
    },

    // ---- highlights ------------------------------------------------------
    async saveHighlight(h) {
      const row = { ...h, id: h.id || MG.uid(), createdAt: h.createdAt || Date.now(), updatedAt: Date.now() };
      await put("highlights", row);
      return row;
    },
    highlightGet: (id) => get("highlights", id),
    highlightsByPage: (pageId) => byIndex("highlights", "pageId", pageId),
    highlightsByUrl: (canonicalUrl) => byIndex("highlights", "canonicalUrl", canonicalUrl),
    highlightsAll: () => all("highlights"),
    highlightDelete: (id) => del("highlights", id),
    async patchHighlight(id, patch) {
      const h = await get("highlights", id);
      if (!h) return null;
      const row = { ...h, ...patch, updatedAt: Date.now() };
      await put("highlights", row);
      return row;
    },

    // ---- assets ----------------------------------------------------------
    assetPut: (a) => put("assets", a),
    assetsByPage: (pageId) => byIndex("assets", "pageId", pageId),

    // ---- meta ------------------------------------------------------------
    async metaGet(key, dflt = null) {
      const r = await get("meta", key);
      return r ? r.value : dflt;
    },
    metaSet: (key, value) => put("meta", { key, value }),

    // ---- aggregate -------------------------------------------------------
    async stats() {
      const [pages, highlights] = await Promise.all([all("pages"), all("highlights")]);
      let quota = null;
      try { quota = await navigator.storage.estimate(); } catch {}
      return {
        pages: pages.length,
        highlights: highlights.length,
        words: pages.reduce((n, p) => n + (p.wordCount || 0), 0),
        unread: pages.filter((p) => p.readState !== "read").length,
        usage: quota ? quota.usage : null,
        quota: quota ? quota.quota : null
      };
    },

    async exportAll() {
      const [pages, highlights] = await Promise.all([all("pages"), all("highlights")]);
      // Assets (Blobs) are skipped: they don't survive JSON. Images fall back
      // to their remote URLs on import.
      return { format: "marginalia/v1", exportedAt: new Date().toISOString(), pages, highlights };
    },

    async importAll(payload) {
      if (!payload || !Array.isArray(payload.pages)) throw new Error("Not a Marginalia export");
      let added = 0, merged = 0;
      for (const p of payload.pages) {
        const existing = await this.pageByUrl(p.canonicalUrl);
        if (existing) { merged++; continue; }           // never clobber local
        await put("pages", { ...p, id: p.id || MG.uid() });
        added++;
      }
      for (const h of payload.highlights || []) {
        if (!(await get("highlights", h.id))) await put("highlights", h);
      }
      return { added, merged };
    }
  };
})();

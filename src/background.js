// ---------------------------------------------------------------------------
// background.js -- the service worker. Owns the database and coordinates
// everything. Remember: this process is DISPOSABLE. No module-level state
// that matters, and anything that must happen later uses chrome.alarms, not
// setTimeout.
// ---------------------------------------------------------------------------
importScripts("lib/util.js", "lib/db.js");

// Settings live in MG.SETTINGS_DEFAULTS / MG.settingsGet (src/lib/util.js) so
// the service worker, the content script and the popup all read one contract.
const getSettings = () => MG.settingsGet();

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(async () => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "mg-save", title: "Save page to Marginalia", contexts: ["page", "link"] });
    chrome.contextMenus.create({ id: "mg-highlight", title: "Highlight selection", contexts: ["selection"] });
    MG.COLORS.forEach((c) =>
      chrome.contextMenus.create({ id: `mg-hl-${c.id}`, parentId: "mg-highlight", title: c.label, contexts: ["selection"] })
    );
    chrome.contextMenus.create({ id: "mg-sep", type: "separator", contexts: ["page", "selection"] });
    chrome.contextMenus.create({ id: "mg-library", title: "Open Marginalia library", contexts: ["page", "selection", "action"] });
  });

  // Ask the browser not to evict our archive under disk pressure. Without
  // this, IndexedDB is "best effort" and Chrome may clear it silently.
  try { await navigator.storage.persist?.(); } catch {}
  await MG.db.open();
});

// ---------------------------------------------------------------------------
// Content script availability
// A tab loaded BEFORE the extension installed/reloaded has no content script.
// Rather than telling the user to reload, inject on demand.
// ---------------------------------------------------------------------------
const CS_FILES = ["src/lib/util.js", "src/lib/anchor.js", "src/lib/highlighter.js", "src/lib/extract.js", "src/content.js"];

async function ask(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: CS_FILES });
      return await chrome.tabs.sendMessage(tabId, msg);
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }
}

async function flashBadge(tabId, text, color) {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
  } catch {}
}

// Badge reflects saved state for the active tab: a check when archived, the
// highlight count when there are highlights.
async function refreshBadge(tabId, url) {
  const settings = await getSettings();
  if (!settings.enabled) {
    try { await chrome.action.setTitle({ tabId, title: "Marginalia — off" }); } catch {}
    return flashBadge(tabId, "", "#64748b");
  }
  if (url && !MG.isEnabledFor(url, settings)) {
    try { await chrome.action.setTitle({ tabId, title: `Marginalia — off on ${MG.domainOf(url)}` }); } catch {}
    return flashBadge(tabId, "", "#64748b");
  }
  try { await chrome.action.setTitle({ tabId, title: "Marginalia" }); } catch {}
  if (!url || !MG.isCapturable(url)) return flashBadge(tabId, "", "#64748b");
  const cu = MG.canonicalUrl(url);
  const [page, hls] = await Promise.all([MG.db.pageByUrl(cu), MG.db.highlightsByUrl(cu)]);
  if (hls.length) return flashBadge(tabId, String(hls.length), "#f59e0b");
  if (page) return flashBadge(tabId, "✓", "#16a34a");
  return flashBadge(tabId, "", "#64748b");
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try { const t = await chrome.tabs.get(tabId); refreshBadge(tabId, t.url); } catch {}
});
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === "complete") refreshBadge(tabId, tab.url);
});

// ---------------------------------------------------------------------------
// Saving a page
// ---------------------------------------------------------------------------
async function inlineImages(pageId, html, settings) {
  if (!settings.saveImages) return { count: 0, bytes: 0 };
  // Pull <img src> out of the stored HTML with a regex. Normally parsing HTML
  // with a regex is a sin, but the service worker has no DOMParser and this
  // HTML is already sanitised by us, so the shape is known and narrow.
  const urls = [...new Set([...html.matchAll(/<img[^>]+src="([^"]+)"/gi)].map((m) => m[1]))]
    .filter((u) => /^https?:/i.test(u))
    .slice(0, settings.maxImages);

  let bytes = 0, count = 0;
  for (const url of urls) {
    if (bytes >= settings.maxTotalImageBytes) break;
    try {
      const res = await fetch(url, { credentials: "omit", cache: "force-cache" });
      if (!res.ok) continue;
      const blob = await res.blob();
      if (!blob.type.startsWith("image/")) continue;
      if (blob.size > settings.maxImageBytes) continue;
      await MG.db.assetPut({ id: `${pageId}::${url}`, pageId, url, type: blob.type, size: blob.size, blob });
      bytes += blob.size; count++;
    } catch { /* hotlink-protected or offline -- the remote URL still works online */ }
  }
  return { count, bytes };
}

async function savePage(tabId, opts = {}) {
  const tab = await chrome.tabs.get(tabId);
  if (!MG.isCapturable(tab.url)) {
    return { ok: false, error: "This kind of page can't be saved (browser-internal URL)." };
  }
  const settings = await getSettings();
  // "Off" means off: an explicit Save is still refused, so the user is never
  // surprised by a page landing in the archive after they switched it off.
  if (!settings.enabled) {
    return { ok: false, error: "Marginalia is off. Turn it back on from the toolbar icon.", off: "global" };
  }
  if (!MG.isEnabledFor(tab.url, settings)) {
    return { ok: false, error: `Marginalia is off on ${MG.domainOf(tab.url)}.`, off: "site" };
  }
  if (settings.skipSensitive && MG.isSensitive(tab.url) && !opts.force) {
    return { ok: false, error: "Looks like a sensitive site. Use “Save anyway” to override.", needsConfirm: true };
  }

  const res = await ask(tabId, { type: "CAPTURE" });
  if (!res?.ok) return { ok: false, error: res?.error || "Couldn't read the page." };
  const a = res.article;

  const page = await MG.db.savePage({
    canonicalUrl: a.canonicalUrl,
    url: a.url,
    domain: a.domain,
    title: a.title,
    byline: a.byline,
    siteName: a.siteName,
    publishedAt: a.publishedAt,
    excerpt: a.excerpt,
    leadImage: a.leadImage,
    lang: a.lang,
    html: a.html,
    text: a.text,
    wordCount: a.wordCount,
    readMinutes: a.readMinutes,
    quality: a.quality || "good",
    tags: opts.tags || [],
    readState: "unread",
    starred: false
  });

  // Highlights may already exist for this URL (highlighted before saving).
  // Bind them to the page row now.
  const orphanHls = await MG.db.highlightsByUrl(a.canonicalUrl);
  await Promise.all(
    orphanHls.filter((h) => h.pageId !== page.id).map((h) => MG.db.patchHighlight(h.id, { pageId: page.id }))
  );

  const img = await inlineImages(page.id, a.html, settings);
  await MG.db.patchPage(page.id, { assetCount: img.count, assetBytes: img.bytes });

  await refreshBadge(tabId, tab.url);
  await ask(tabId, {
    type: "TOAST",
    message: `Saved · ${MG.fmtNum(a.wordCount)} words · ${img.count} image${img.count === 1 ? "" : "s"} offline`
  });
  return { ok: true, page: { ...page, assetCount: img.count }, images: img };
}

// ---------------------------------------------------------------------------
// Message router. Every handler is async, so each case MUST `return true`
// to keep the response channel open -- the classic MV3 footgun.
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = msg.tabId ?? sender.tab?.id;

  (async () => {
    try {
      switch (msg.type) {
        case "SAVE_PAGE":
          return sendResponse(await savePage(tabId, msg));

        case "GET_HIGHLIGHTS":
          return sendResponse({ ok: true, highlights: await MG.db.highlightsByUrl(msg.canonicalUrl) });

        case "SAVE_HIGHLIGHT": {
          const page = await MG.db.pageByUrl(msg.highlight.canonicalUrl);
          const highlight = await MG.db.saveHighlight({ ...msg.highlight, pageId: page?.id || null });
          if (tabId) refreshBadge(tabId, msg.highlight.url);
          return sendResponse({ ok: true, highlight });
        }

        case "UPDATE_HIGHLIGHT":
          return sendResponse({ ok: true, highlight: await MG.db.patchHighlight(msg.id, msg.patch) });

        case "DELETE_HIGHLIGHT": {
          const h = await MG.db.highlightGet(msg.id);
          await MG.db.highlightDelete(msg.id);
          if (tabId && h) refreshBadge(tabId, h.url);
          return sendResponse({ ok: true });
        }

        case "PAGE_STATUS": {
          const cu = MG.canonicalUrl(msg.url);
          const [page, hls, info] = await Promise.all([
            MG.db.pageByUrl(cu),
            MG.db.highlightsByUrl(cu),
            tabId ? ask(tabId, { type: "PAGE_INFO" }) : Promise.resolve(null)
          ]);
          return sendResponse({ ok: true, page, highlights: hls, info, sensitive: MG.isSensitive(msg.url), capturable: MG.isCapturable(msg.url) });
        }

        case "PATCH_PAGE":
          return sendResponse({ ok: true, page: await MG.db.patchPage(msg.id, msg.patch) });

        case "DELETE_PAGE":
          return sendResponse({ ok: true, removed: await MG.db.pageDelete(msg.id) });

        case "OPEN_LIBRARY":
          await openLibrary(msg.pageId);
          return sendResponse({ ok: true });

        case "STATS":
          return sendResponse({ ok: true, stats: await MG.db.stats() });

        default:
          return sendResponse({ ok: false, error: `Unknown message: ${msg.type}` });
      }
    } catch (err) {
      console.error("[bg]", msg.type, err);
      sendResponse({ ok: false, error: String(err?.message || err) });
    }
  })();

  return true; // keep the channel open for the async work above
});

// When the master or per-site switch flips, every open tab's badge and title
// are stale. Content scripts fix themselves (they watch storage too); badges
// have no such hook, so refresh them here.
chrome.storage.onChanged.addListener(async (changes, area) => {
  if (area !== "sync") return;
  if (!("enabled" in changes) && !("disabledSites" in changes)) return;
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) if (t.id && t.url) refreshBadge(t.id, t.url);
});

async function openLibrary(pageId) {
  const base = chrome.runtime.getURL("src/ui/library.html");
  const url = pageId ? `${base}#page=${encodeURIComponent(pageId)}` : base;
  const existing = await chrome.tabs.query({ url: `${base}*` });
  if (existing.length) {
    await chrome.tabs.update(existing[0].id, { active: true, url });
    await chrome.windows.update(existing[0].windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts and context menus
// ---------------------------------------------------------------------------
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === "open-library") return openLibrary();
  if (!tab?.id) return;
  if (command === "save-page") {
    const r = await savePage(tab.id);
    if (!r.ok) {
      await flashBadge(tab.id, "!", "#dc2626");
      await ask(tab.id, { type: "TOAST", message: r.error });
    }
  }
  if (command === "highlight-selection") {
    const settings = await getSettings();
    if (!MG.isEnabledFor(tab.url, settings)) {
      return flashBadge(tab.id, "off", "#64748b");
    }
    await ask(tab.id, { type: "HIGHLIGHT_SELECTION", color: settings.defaultColor });
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "mg-library") return openLibrary();
  if (!tab?.id) return;
  if (info.menuItemId === "mg-save") {
    const r = await savePage(tab.id);
    if (!r.ok) await ask(tab.id, { type: "TOAST", message: r.error });
  }
  if (String(info.menuItemId).startsWith("mg-hl-")) {
    await ask(tab.id, { type: "HIGHLIGHT_SELECTION", color: String(info.menuItemId).replace("mg-hl-", "") });
  }
});

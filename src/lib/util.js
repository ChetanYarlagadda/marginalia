// ---------------------------------------------------------------------------
// util.js -- shared helpers. Classic script (no ES modules) so the SAME file
// works in all three contexts: content script, service worker (importScripts),
// and extension pages (<script src>). Everything hangs off a single global.
// ---------------------------------------------------------------------------
self.MG = self.MG || {};

(() => {
  // Query params that identify a *campaign*, not a *document*. Stripping them
  // is what makes dedup work: the same article shared from Twitter and from a
  // newsletter must collapse to one saved page.
  const JUNK_PARAM = /^(utm_|ga_|mc_|pk_|hsa_|_hs|vero_|mtm_)|^(fbclid|gclid|dclid|msclkid|igshid|twclid|ref|ref_src|ref_url|source|spm|scid|yclid|si)$/i;

  MG.canonicalUrl = (raw) => {
    try {
      const u = new URL(raw);
      u.hash = "";                       // fragments are a view, not a document
      u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
      u.protocol = u.protocol === "http:" ? "https:" : u.protocol;
      [...u.searchParams.keys()].forEach((k) => {
        if (JUNK_PARAM.test(k)) u.searchParams.delete(k);
      });
      // Normalise trailing slash so /post and /post/ are one page.
      if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
      return u.toString();
    } catch {
      return raw;
    }
  };

  MG.domainOf = (raw) => {
    try { return new URL(raw).hostname.replace(/^www\./, ""); } catch { return ""; }
  };

  MG.faviconFor = (raw) => {
    // Chrome's own favicon cache. Free, offline-capable, no network request.
    try {
      const u = new URL(chrome.runtime.getURL("/_favicon/"));
      u.searchParams.set("pageUrl", raw);
      u.searchParams.set("size", "32");
      return u.toString();
    } catch { return ""; }
  };

  MG.uid = () =>
    Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 9);

  MG.wordCount = (text) => (text.trim().match(/\S+/g) || []).length;

  // 230 wpm is the middle of the commonly cited 200-250 range for adult
  // non-fiction reading.
  MG.readMinutes = (words) => Math.max(1, Math.round(words / 230));

  MG.fmtBytes = (n) => {
    if (!n) return "0 B";
    const k = 1024, u = ["B", "KB", "MB", "GB"];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(k)));
    return `${(n / k ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
  };

  MG.fmtNum = (n) => n.toLocaleString("en-US");

  MG.fmtWhen = (ts) => {
    const s = (Date.now() - ts) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    if (s < 604800) return `${Math.floor(s / 86400)}d ago`;
    return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  };

  MG.escapeHtml = (s) =>
    String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  MG.debounce = (fn, ms) => {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  };

  MG.COLORS = [
    { id: "yellow", label: "Yellow", bg: "rgba(250, 204, 21, 0.42)", dot: "#facc15" },
    { id: "green",  label: "Green",  bg: "rgba(74, 222, 128, 0.40)", dot: "#4ade80" },
    { id: "blue",   label: "Blue",   bg: "rgba(96, 165, 250, 0.42)", dot: "#60a5fa" },
    { id: "pink",   label: "Pink",   bg: "rgba(244, 114, 182, 0.40)", dot: "#f472b6" },
    { id: "purple", label: "Purple", bg: "rgba(167, 139, 250, 0.42)", dot: "#a78bfa" }
  ];
  MG.colorById = (id) => MG.COLORS.find((c) => c.id === id) || MG.COLORS[0];

  // Pages we refuse to capture unless the user explicitly overrides. Saving a
  // logged-in bank statement to disk by reflex is a privacy bug, not a feature.
  MG.SENSITIVE = [
    /(^|\.)(chase|wellsfargo|bankofamerica|citi|capitalone|amex|discover)\.com$/i,
    /(^|\.)(paypal|venmo|stripe|coinbase|robinhood|fidelity|vanguard|schwab)\.com$/i,
    /(^|\.)(irs\.gov|ssa\.gov|login\.gov|id\.me)$/i,
    /(^|\.)(mail\.google\.com|outlook\.(live|office)\.com)$/i,
    /(^|\.)(myuab|healthcare|mychart|labcorp|questdiagnostics)\./i
  ];
  MG.isSensitive = (url) => {
    const h = MG.domainOf(url);
    return !!h && MG.SENSITIVE.some((re) => re.test(h));
  };

  // ------------------------------------------------------------------
  // Settings. chrome.storage.sync (not local) so they follow the browser
  // profile, and because a content script may read it directly -- unlike
  // IndexedDB, chrome.storage belongs to the EXTENSION in every context.
  // ------------------------------------------------------------------
  MG.SETTINGS_DEFAULTS = {
    enabled: true,              // master switch
    disabledSites: [],          // hostnames where Marginalia stays dormant
    toolbarMode: "selection",   // "selection" = bar on select | "manual" = Alt+H only
    saveImages: true,
    maxImages: 40,
    maxImageBytes: 3 * 1024 * 1024,
    maxTotalImageBytes: 12 * 1024 * 1024,
    skipSensitive: true,
    defaultColor: "yellow"
  };

  // Passing the defaults object to get() means missing keys come back filled
  // in, so callers never have to handle undefined.
  MG.settingsGet = async () => {
    try { return { ...MG.SETTINGS_DEFAULTS, ...(await chrome.storage.sync.get(MG.SETTINGS_DEFAULTS)) }; }
    catch { return { ...MG.SETTINGS_DEFAULTS }; }
  };
  MG.settingsSet = (patch) => chrome.storage.sync.set(patch);

  MG.isEnabledFor = (url, s) => {
    if (!s || !s.enabled) return false;
    // A non-web URL (chrome://, file://, the Web Store) parses to a hostname
    // too -- "chrome://extensions" yields "extensions" -- so check the scheme
    // rather than trusting a non-empty host.
    if (!MG.isCapturable(url)) return false;
    const h = MG.domainOf(url);
    if (!h) return false;
    // Match the host and any parent domain, so turning off "reddit.com" also
    // covers "old.reddit.com".
    return !(s.disabledSites || []).some((d) => h === d || h.endsWith("." + d));
  };

  MG.isCapturable = (url) =>
    /^https?:\/\//i.test(url || "") &&
    !/^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com)/i.test(url);
})();

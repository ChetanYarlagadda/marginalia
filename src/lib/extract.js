// ---------------------------------------------------------------------------
// extract.js -- Readability-lite plus a strict sanitiser.
//
// Why write this instead of pulling in @mozilla/readability: no build step, no
// vendored 2000-line dependency, and the scoring heuristic is worth
// understanding. Swap in the real Readability later if you hit sites this
// misses -- the interface is the same shape.
//
// The heuristic, in order of precision:
//   1. Trust explicit semantics: <article>, [itemprop=articleBody], <main>.
//   2. Otherwise score every block: text length wins, LINK DENSITY loses.
//      Link density is the whole trick -- a nav sidebar has plenty of text but
//      nearly all of it sits inside <a>, while a real paragraph has almost none.
//   3. Climb to the parent if the parent scores comparably (handles the common
//      case where the winner is one paragraph inside the real article body).
//
// Then sanitise with an ALLOW-LIST. Never a block-list: block-lists are how
// XSS gets in. What we store must already be safe.
// ---------------------------------------------------------------------------
self.MG = self.MG || {};

(() => {
  const STRIP = "script,style,noscript,iframe,object,embed,svg,canvas,form,input,button,select,textarea,nav,aside,footer,header,dialog,template,link,meta";
  const NOISE = /(^|[\s_-])(ad|ads|advert|promo|banner|popup|modal|newsletter|subscribe|paywall|share|social|comment|comments|disqus|related|recommend|sidebar|nav|menu|breadcrumb|pagination|cookie|consent|gdpr|masthead|byline-links|tags|toolbar|footer|header|skip-link)([\s_-]|$)/i;

  const ALLOWED_TAGS = new Set(["P","BR","HR","H1","H2","H3","H4","H5","H6","UL","OL","LI","DL","DT","DD","BLOCKQUOTE","PRE","CODE","KBD","SAMP","VAR","EM","STRONG","I","B","U","S","SMALL","SUP","SUB","MARK","A","IMG","FIGURE","FIGCAPTION","PICTURE","SOURCE","TABLE","THEAD","TBODY","TFOOT","TR","TH","TD","CAPTION","COLGROUP","COL","SPAN","DIV","SECTION","ARTICLE","TIME","ABBR","CITE","Q","DEL","INS"]);
  const ALLOWED_ATTRS = {
    "*": new Set(["dir", "lang", "title"]),
    A: new Set(["href"]),
    IMG: new Set(["src", "alt", "width", "height"]),
    SOURCE: new Set(["srcset", "type", "media"]),
    TH: new Set(["colspan", "rowspan", "scope"]),
    TD: new Set(["colspan", "rowspan"]),
    COL: new Set(["span"]),
    TIME: new Set(["datetime"]),
    ABBR: new Set(["title"]),
    Q: new Set(["cite"]),
    BLOCKQUOTE: new Set(["cite"])
  };

  const linkDensity = (el) => {
    const total = (el.textContent || "").trim().length;
    if (!total) return 1;
    let linked = 0;
    el.querySelectorAll("a").forEach((a) => (linked += (a.textContent || "").length));
    return linked / total;
  };

  const looksLikeNoise = (el) => {
    const s = `${el.className || ""} ${el.id || ""}`;
    return typeof s === "string" && NOISE.test(s);
  };

  function scoreTree(root) {
    const scores = new Map();
    const bump = (el, n) => { if (el) scores.set(el, (scores.get(el) || 0) + n); };

    root.querySelectorAll("p,pre,blockquote,li,h2,h3,td").forEach((el) => {
      const text = (el.textContent || "").trim();
      if (text.length < 25) return;
      // sqrt keeps one giant paragraph from dominating the whole document
      let s = 1 + Math.sqrt(text.length) + Math.min(text.split(/[,،;:]/).length, 5);
      if (looksLikeNoise(el)) s *= 0.2;
      bump(el.parentElement, s);
      bump(el.parentElement?.parentElement, s / 2);
      bump(el.parentElement?.parentElement?.parentElement, s / 4);
    });

    let best = null, bestScore = 0;
    for (const [el, raw] of scores) {
      if (!el || el === root) continue;
      const s = raw * (1 - linkDensity(el)); // <-- the decisive term
      if (s > bestScore) { bestScore = s; best = el; }
    }
    if (!best) return null;

    // Climb: prefer a parent that scores at least 85% as well, since it likely
    // holds the full body rather than one section of it.
    let node = best;
    for (let p = best.parentElement; p && p !== root; p = p.parentElement) {
      const ps = (scores.get(p) || 0) * (1 - linkDensity(p));
      if (ps >= bestScore * 0.85) { node = p; bestScore = Math.max(bestScore, ps); }
    }
    return node;
  }

  function pickCandidate(doc) {
    const explicit = [
      "article [itemprop='articleBody']", "[itemprop='articleBody']",
      "article.post-content", "article .entry-content",
      "main article", "article", "[role='article']", "main", "#content", ".post", ".entry-content"
    ];
    for (const sel of explicit) {
      const el = doc.querySelector(sel);
      if (el && (el.textContent || "").trim().length > 400 && linkDensity(el) < 0.45) return el;
    }
    return scoreTree(doc.body) || doc.body;
  }

  function absolutise(el, baseUrl) {
    const abs = (v) => { try { return new URL(v, baseUrl).toString(); } catch { return null; } };
    el.querySelectorAll("a[href]").forEach((a) => {
      const u = abs(a.getAttribute("href"));
      if (!u || !/^(https?:|mailto:)/i.test(u)) a.removeAttribute("href");
      else a.setAttribute("href", u);
    });
    el.querySelectorAll("img").forEach((img) => {
      // Lazy-loaded images keep the real URL in data-src / srcset, not src.
      const raw = img.getAttribute("src") || img.getAttribute("data-src") ||
                  img.getAttribute("data-lazy-src") || img.getAttribute("data-original") ||
                  (img.getAttribute("srcset") || "").split(",").pop()?.trim().split(/\s+/)[0];
      const u = raw ? abs(raw) : null;
      if (!u || !/^https?:/i.test(u)) img.remove();
      else { img.setAttribute("src", u); img.removeAttribute("srcset"); img.removeAttribute("loading"); }
    });
  }

  function sanitize(el) {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT);
    const doomed = [];
    let n;
    while ((n = walker.nextNode())) {
      if (!ALLOWED_TAGS.has(n.tagName)) { doomed.push(n); continue; }
      for (const attr of [...n.attributes]) {
        const name = attr.name.toLowerCase();
        const ok =
          ALLOWED_ATTRS["*"].has(name) ||
          (ALLOWED_ATTRS[n.tagName] && ALLOWED_ATTRS[n.tagName].has(name));
        // on* handlers and javascript: URLs are what an allow-list exists for.
        if (!ok || name.startsWith("on")) n.removeAttribute(attr.name);
        else if (/^\s*javascript:/i.test(attr.value)) n.removeAttribute(attr.name);
      }
      if (n.tagName === "A" && n.getAttribute("href")) {
        n.setAttribute("target", "_blank");
        n.setAttribute("rel", "noopener noreferrer nofollow");
      }
    }
    // Unwrap rather than delete, so text inside a disallowed <section> survives.
    for (const d of doomed.reverse()) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|IFRAME|OBJECT|EMBED|SVG|CANVAS|FORM|INPUT|BUTTON|SELECT|TEXTAREA|LINK|META)$/.test(d.tagName)) d.remove();
      else d.replaceWith(...d.childNodes);
    }
    return el;
  }

  function tidy(el) {
    el.querySelectorAll(STRIP).forEach((n) => n.remove());
    el.querySelectorAll("[aria-hidden='true'],[hidden]").forEach((n) => n.remove());
    // Noise-named blocks. A length cut-off alone is not enough: a "related
    // stories" or social-share list inside the article can be 600+ chars of
    // real text. What gives it away is that nearly all of that text is inside
    // <a>. So: drop it if it's short OR if it's mostly links.
    const total = (el.textContent || "").trim().length || 1;
    el.querySelectorAll("div,span,section,p,li,ul,ol,aside,nav,header,footer,figure").forEach((n) => {
      if (!el.contains(n) || !looksLikeNoise(n)) return;   // detached clone: contains(), not isConnected
      const len = (n.textContent || "").trim().length;
      if (len / total > 0.6) return;              // never eat the article itself
      if (len < 400 || linkDensity(n) > 0.5) n.remove();
    });
    // Link-farm blocks that aren't named suspiciously: a list where almost
    // every character sits inside an anchor is navigation, whatever it's called.
    el.querySelectorAll("ul,ol,nav").forEach((n) => {
      if (!el.contains(n)) return;
      const len = (n.textContent || "").trim().length;
      if (len / total > 0.6) return;
      if (n.querySelectorAll("a").length >= 4 && linkDensity(n) > 0.8) n.remove();
    });
    // Drop tracking pixels and spacer gifs.
    el.querySelectorAll("img").forEach((img) => {
      const w = +img.getAttribute("width"), h = +img.getAttribute("height");
      if ((w && w <= 2) || (h && h <= 2)) img.remove();
    });
    // Collapse empties, repeatedly (removing one can empty its parent).
    for (let pass = 0; pass < 3; pass++) {
      el.querySelectorAll("p,div,span,li,section,figure").forEach((n) => {
        if (!n.querySelector("img,table,pre,iframe") && !(n.textContent || "").trim()) n.remove();
      });
    }
    return el;
  }

  function meta(doc, names) {
    for (const n of names) {
      const el = doc.querySelector(`meta[property='${n}'],meta[name='${n}']`);
      const v = el && el.getAttribute("content");
      if (v && v.trim()) return v.trim();
    }
    return "";
  }

  MG.extract = {
    sanitize,

    article(doc = document) {
      // baseURI can be "about:blank" (never-navigated documents), which makes
      // every relative image URL unresolvable and silently drops the images.
      let baseUrl = doc.baseURI;
      if (!baseUrl || /^about:/i.test(baseUrl)) baseUrl = location.href;
      if (/^about:/i.test(baseUrl)) baseUrl = "https://invalid.local/";
      const candidate = pickCandidate(doc);
      const clone = candidate.cloneNode(true);

      absolutise(clone, baseUrl);   // before sanitising: needs the base URL
      tidy(clone);
      sanitize(clone);

      const text = (clone.textContent || "").replace(/\s+/g, " ").trim();
      const words = MG.wordCount(text);

      // If extraction produced almost nothing, the page is probably an app
      // shell or a paywall. Fall back to the body so the user still gets
      // *something* -- a bad save beats a silent failure.
      let html = clone.innerHTML;
      let quality = "good";
      if (words < 120) {
        const body = sanitize(tidy(absolutiseClone(doc, baseUrl)));
        const btext = (body.textContent || "").replace(/\s+/g, " ").trim();
        if (MG.wordCount(btext) > words * 1.5) {
          html = body.innerHTML;
          quality = "fallback-body";
          return finish(doc, baseUrl, html, btext);
        }
        quality = "thin";
      }
      return { ...finish(doc, baseUrl, html, text), quality };

      function absolutiseClone(d, base) {
        const c = d.body.cloneNode(true);
        absolutise(c, base);
        return c;
      }
    }
  };

  const absUrl = (v, base) => { try { return v ? new URL(v, base).toString() : ""; } catch { return ""; } };

  function finish(doc, baseUrl, html, text) {
    const title =
      meta(doc, ["og:title", "twitter:title"]) ||
      (doc.querySelector("h1") && doc.querySelector("h1").textContent.trim()) ||
      doc.title || baseUrl;
    const words = MG.wordCount(text);
    return {
      title: title.slice(0, 300),
      byline: meta(doc, ["author", "article:author", "og:article:author"]).slice(0, 120),
      siteName: meta(doc, ["og:site_name"]) || MG.domainOf(baseUrl),
      publishedAt: meta(doc, ["article:published_time", "og:article:published_time", "date"]),
      excerpt: (meta(doc, ["og:description", "description", "twitter:description"]) || text.slice(0, 280)).slice(0, 400),
      leadImage: absUrl(meta(doc, ["og:image", "twitter:image"]), baseUrl),
      lang: doc.documentElement.getAttribute("lang") || "",
      html,
      text,
      wordCount: words,
      readMinutes: MG.readMinutes(words)
    };
  }
})();

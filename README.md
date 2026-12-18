<!-- header:start -->
<div align="center">

<img src=".github/assets/banner.png" alt="Highlights that survive a site redesign A Chrome and Edge extension that saves articles and highlights offline, with no account or server." width="100%">

<br>

![platform: Chrome MV3](https://img.shields.io/badge/platform-Chrome_MV3-1b1b1f?style=flat-square)
![storage: IndexedDB](https://img.shields.io/badge/storage-IndexedDB-1b1b1f?style=flat-square)
![render: CSS Highlight API](https://img.shields.io/badge/render-CSS_Highlight_API-1b1b1f?style=flat-square)
![tests: Playwright](https://img.shields.io/badge/tests-Playwright-1b1b1f?style=flat-square)
[![license: MIT](https://img.shields.io/badge/license-MIT-1b1b1f?style=flat-square)](LICENSE)

**[Use](#use)** · **[How it works](#how-it-works)** · **[Known limits](#known-limits)** · **[Roadmap](#roadmap)**

</div>
<!-- header:end -->

## What this is

Marginalia is a browser extension for saving web articles and highlighting text in them, like a marker pen for the web. Everything is stored on your own computer and can be read back offline. No account is needed and nothing is sent anywhere.

Highlights are stored as **text positions plus surrounding context**, not as page elements, so they are found again after a site changes its layout. Saved pages open in a **sandboxed frame** that cannot reach the archive.

A local-first web clipper and highlighter for Chrome/Edge. Save any article,
highlight text with the mouse, read it all back offline. Nothing leaves the
machine — no account, no server, no telemetry.

## Install (development)

1. `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → select this folder
3. Reload any tab you had open before installing (content scripts only inject
   into pages loaded after install — though the extension will also inject on
   demand if you use the popup)

## Use

| Action | How |
|---|---|
| Save the current page | Toolbar icon → **Save page**, or `Ctrl+Shift+S` |
| Highlight | Select text → pick a colour from the floating bar, or `Alt+H` |
| Add a note | Select text → **Note**, or click an existing highlight |
| Open the library | `Ctrl+Shift+L`, or right-click → Open Marginalia library |
| Search everything | In the library, press `/` |
| Export | Library → **Export** (JSON), or per-page **Markdown** |

The toolbar badge shows `✓` when the current page is archived, or the number of
highlights on it. It goes blank when Marginalia is off.

## Turning it off

Three levels, all in the popup:

| Switch | Effect |
|---|---|
| **Master toggle** | Dormant on every page: no selection toolbar, no highlights painted, and even an explicit Save is refused |
| **Off on \<site\>** | Same, but only for that hostname and its subdomains (`reddit.com` covers `old.reddit.com`) |
| **Selection toolbar → Only with Alt+H** | Stays fully active, but the floating bar no longer appears every time you select text |

Settings live in `chrome.storage.sync`, and both the content script and the
service worker watch it — so flipping a switch takes effect in every open tab
immediately, with no page reload. Nothing is deleted when you switch off: the
archive is untouched and highlights reappear when you switch back on.

Defaults are in `MG.SETTINGS_DEFAULTS` (`src/lib/util.js`).

## How it works

```
content.js ──messages──► background.js ──► IndexedDB
   │                        (service worker, owns the DB)
   │
   ├── extract.js      Readability-style article extraction + allow-list sanitiser
   ├── anchor.js       Range ⇄ text selectors (the part that makes highlights durable)
   └── highlighter.js  CSS Custom Highlight API rendering (zero DOM mutation)

library.html ──► IndexedDB directly (it runs in the extension origin)
   └── sandboxed iframe ──► frame.js (reuses anchor.js + highlighter.js)
```

Three design decisions worth knowing:

1. **Highlights are stored as text coordinates, not DOM elements.** Each one
   keeps the exact quote plus 48 characters of surrounding context plus
   character offsets (the W3C Web Annotation model). On revisit we try offsets,
   then the quote-with-context, then a whitespace-insensitive fuzzy match.
   That is why a highlight survives a site redesign — and why the same record
   re-anchors correctly in the reader view, whose DOM is completely different.

2. **The content script never touches IndexedDB.** A content script shares the
   *page's* storage origin, so writing there would put your archive in
   `nytimes.com`'s database. All persistence is routed through the service
   worker.

3. **Saved HTML renders in a sandboxed iframe** with `allow-scripts` but not
   `allow-same-origin`. Even if the sanitiser has a bug, the untrusted document
   sits in an opaque origin with no access to `chrome.*` or the archive.

## Known limits

- Highlights inside iframes and shadow DOM are not anchored (skipped, not broken)
- Sites that hotlink-protect images won't cache offline; the remote URL is kept
- Banking / mail / health domains are refused by default (`MG.SENSITIVE` in `src/lib/util.js`)
- JSON export excludes cached image Blobs — they fall back to remote URLs on import
- PDFs are not supported yet

## Roadmap

- Local semantic search: `transformers.js` MiniLM embeddings in a worker, vectors in IndexedDB
- Auto-tagging and auto-summary of saved pages
- PDF capture via pdf.js with the same annotation model
- Change detection: re-fetch and diff against the saved snapshot
- Optional mirror to a real folder on disk via the File System Access API

---

<div align="center">
<sub>Built by <a href="https://chetansaiyarlagadda.com">Chetan Sai Yarlagadda</a> · <a href="https://github.com/ChetanYarlagadda">more projects</a></sub>
</div>

# Tests

These run the real modules inside real Chromium via Playwright — no jsdom, so
`Range`, `TreeWalker`, `CSS.highlights` and `caretPositionFromPoint` behave
exactly as they do in the extension.

## Setup (once)

```bash
npm i -D playwright
npx playwright install chromium
```

## Run

```bash
node tests/anchoring.test.mjs     # 11 checks: describe/resolve, DOM mutation, rendering
node tests/extraction.test.mjs    # 12 checks: article extraction + sanitiser
node tests/settings.test.mjs      # 11 checks: on/off logic (no browser needed)
```

Both read the modules straight out of `src/lib/`, so edit a module and re-run.
If you moved the files, fix the `fs.readFileSync` paths at the top of each test.

## What anchoring.test.mjs proves

| Check | Why it matters |
|---|---|
| index skips script/style | offsets must ignore non-visible text, identically at describe and resolve time |
| position hit on unchanged DOM | the fast path works |
| content inserted above | offsets shift → quote selector must recover it |
| nav + sidebar removed | large structural change → still recovers |
| repeated text disambiguated | three identical sentences; context picks the right one |
| whitespace reflow | the most common real-world change (frameworks re-render text nodes) |
| deleted text returns null | **no false positives** — a wrong match is worse than an orphan |
| renders via Highlight API | offsets → live Range → painted, zero DOM mutation |

## What extraction.test.mjs proves

A synthetic page carrying every kind of chrome (14-link masthead, 20-link
sidebar, cookie bar, sponsor banner, social share row, newsletter box,
comments, 24-link footer, tracking pixel). Asserts the article prose, pull
quote, code block and figure survive, and that all of the chrome does not —
plus relative image URLs become absolute and no script/handler survives
sanitising.


## What settings.test.mjs proves

Pure functions with a `chrome.storage` stub, so it runs in plain node. The two
checks that matter most:

- **`notreddit.com` stays enabled when `reddit.com` is disabled.** A naive
  `host.endsWith(domain)` would disable it — the check has to be
  `host === d || host.endsWith("." + d)`.
- **`isEnabledFor(url, undefined)` returns false.** A missing settings object
  must never read as "on".

It also confirms `settingsGet()` falls back to defaults if `chrome.storage`
throws, so a storage failure can't leave the content script crashed.

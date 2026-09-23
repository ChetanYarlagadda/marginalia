// Extraction-quality test on a realistic page: heavy nav, sidebar, related
// links, newsletter box, comments -- i.e. everything link-density is meant
// to reject. Synthetic so the expected answer is knowable exactly.
import { chromium } from 'playwright';
import fs from 'fs';

// Resolve src/lib relative to this test file, so it runs from anywhere.
import path from 'path';
import { fileURLToPath } from 'url';
const L = (f) => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', f);
const src = ['util.js','anchor.js','highlighter.js','extract.js'].map(f => fs.readFileSync(L(f),'utf8'));

const para = (i) => `<p>Paragraph ${i}. ` + 'The scoring heuristic rewards long runs of prose and punishes text that lives inside anchor tags, which is how a sidebar full of headlines loses to a single real paragraph. '.repeat(3) + `</p>`;
const body = Array.from({length: 12}, (_, i) => para(i+1)).join('\n');
const linkList = (n, cls) => `<ul class="${cls}">` + Array.from({length:n},(_,i)=>`<li><a href="/p${i}">Some fairly long related headline number ${i} that adds real text length</a></li>`).join('') + `</ul>`;

const PAGE = `<!doctype html><html><head><title>Real World Page | Big News Site</title>
<meta property="og:title" content="How Link Density Beats Word Count">
<meta property="og:description" content="Why the naive word count is wrong.">
<meta name="author" content="A Writer">
<meta property="og:site_name" content="Big News Site">
<meta property="og:image" content="/hero.jpg">
<meta property="article:published_time" content="2026-09-01T10:00:00Z">
</head><body>
<header class="masthead">${linkList(14,'topnav')}</header>
<div class="cookie-consent">We use cookies. <a href="/privacy">Privacy policy</a> <button>Accept</button></div>
<div class="ad-banner"><a href="/sponsor">Sponsored: buy this thing now</a></div>
<div class="layout">
  <main>
    <article class="post">
      <h1>How Link Density Beats Word Count</h1>
      <div class="byline-links"><a href="/author">A Writer</a> · <a href="/topic">Technology</a></div>
      <figure><img src="/hero.jpg" width="1200" height="600" alt="Hero"><figcaption>A caption.</figcaption></figure>
      ${body}
      <blockquote>A pull quote that belongs to the article.</blockquote>
      <pre><code>const x = 1;</code></pre>
      <div class="share">${linkList(6,'social')}</div>
      <div class="newsletter"><h3>Subscribe to our newsletter</h3><input type="email"><button>Sign up</button></div>
    </article>
    <section class="comments"><h3>Comments</h3>
      <div class="comment"><p>First! This comment should not be in the extracted article body at all.</p></div>
      <div class="comment"><p>Another comment with a reasonable amount of text that could confuse a naive extractor.</p></div>
    </section>
  </main>
  <aside class="sidebar">
    <h3>Most read</h3>${linkList(20,'related')}
    <div class="promo"><a href="/subscribe">Subscribe today</a></div>
  </aside>
</div>
<footer class="site-footer">${linkList(24,'footerlinks')}<img src="/pixel.gif" width="1" height="1"></footer>
<script>window.analytics = 'tracking'</script>
</body></html>`;

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const page = await browser.newPage();
await page.route('https://news.example.com/**', (route) =>
  route.fulfill({ status: 200, contentType: 'text/html', body: PAGE }));
await page.goto('https://news.example.com/article/1');
for (const s of src) await page.addScriptTag({ content: s });

const r = await page.evaluate(() => {
  const a = MG.extract.article(document);
  const naive = MG.wordCount(document.body.innerText);
  const kept = (s) => a.text.includes(s);
  return {
    naive, article: a.wordCount, quality: a.quality, title: a.title, byline: a.byline,
    site: a.siteName, published: a.publishedAt, lead: a.leadImage,
    keptProse: kept('Paragraph 1.') && kept('Paragraph 12.'),
    keptQuote: kept('A pull quote'),
    keptCode: a.html.includes('<pre>') || a.html.includes('<code>'),
    keptFigure: a.html.includes('<figcaption>'),
    droppedNav: !kept('Some fairly long related headline number 3'),
    droppedComments: !kept('This comment should not be in the extracted'),
    droppedNewsletter: !kept('Subscribe to our newsletter'),
    droppedCookie: !kept('We use cookies'),
    droppedSponsor: !kept('Sponsored: buy this thing'),
    absoluteImg: /src="https:\/\/news\.example\.com\/hero\.jpg"/.test(a.html),
    droppedPixel: !a.html.includes('pixel.gif'),
    noScripts: !/<script|onerror|onclick/i.test(a.html)
  };
});

const checks = Object.entries(r).filter(([k]) => /^(kept|dropped|absolute|no)/.test(k));
console.log(`extracted ${r.article}w   naive innerText ${r.naive}w   (${Math.round(100-100*r.article/r.naive)}% chrome removed)`);
console.log(`title: "${r.title}"  byline: "${r.byline}"  site: "${r.site}"  quality: ${r.quality || 'good'}`);
console.log(`lead image: ${r.lead || '(none)'}\n`);
let fail = 0;
for (const [k, v] of checks) { if (!v) fail++; console.log(`${v ? 'PASS' : 'FAIL'}  ${k}`); }
console.log(`\n${checks.length - fail}/${checks.length} passed`);
await browser.close();
process.exit(fail ? 1 : 0);

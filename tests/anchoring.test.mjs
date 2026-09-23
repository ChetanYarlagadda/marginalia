import { chromium } from 'playwright';
import fs from 'fs';

// Resolve src/lib relative to this test file, so it runs from anywhere.
import path from 'path';
import { fileURLToPath } from 'url';
const L = (f) => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', f);

const util = fs.readFileSync(L('util.js'),'utf8');
const anchor = fs.readFileSync(L('anchor.js'),'utf8');
const highlighter = fs.readFileSync(L('highlighter.js'),'utf8');
const extract = fs.readFileSync(L('extract.js'),'utf8');

const PAGE = `<!doctype html><html><head><title>Test Article — Site</title>
<meta property="og:title" content="The Curious Case of Anchoring">
<meta name="description" content="A test article about text anchoring.">
</head><body>
<nav id="nav"><a href="/a">Home</a> <a href="/b">About</a> <a href="/c">Archive</a> <a href="/d">Contact</a></nav>
<aside class="sidebar"><a href="/x">Related one</a><a href="/y">Related two</a></aside>
<main><article id="art">
  <h1>The Curious Case of Anchoring</h1>
  <p id="p1">Storing a highlight as a DOM element is a mistake because the DOM is not stable.</p>
  <p id="p2">The quote selector keeps the exact text plus surrounding context, which is what makes it durable.</p>
  <p id="p3">Repeated text appears here. Repeated text appears here. Repeated text appears here.</p>
  <p id="p4">Whitespace   can   be    reflowed by a framework without changing the words.</p>
  <script>window.junk = "should never be indexed"</script>
  <style>.x{color:red}</style>
</article></main>
<footer>Footer links <a href="/f">one</a></footer>
</body></html>`;

const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const page = await browser.newPage();
await page.setContent(PAGE);
await page.addScriptTag({ content: util });
await page.addScriptTag({ content: anchor });
await page.addScriptTag({ content: highlighter });
await page.addScriptTag({ content: extract });

const results = await page.evaluate(() => {
  const out = [];
  const T = (name, fn) => { try { const r = fn(); out.push({ name, pass: !!r.pass, info: r.info }); } catch (e) { out.push({ name, pass: false, info: 'threw: ' + e.message }); } };

  const mkRange = (sel, from, to) => {
    const n = document.querySelector(sel).firstChild;
    const r = document.createRange(); r.setStart(n, from); r.setEnd(n, to); return r;
  };

  // ---- 1. script/style text must be excluded from the index
  T('index skips script/style', () => {
    const idx = MG.anchor.index(document.body);
    return { pass: !idx.text.includes('should never be indexed') && !idx.text.includes('color:red'),
             info: idx.text.length + ' chars indexed' };
  });

  // ---- 2. round trip: describe then resolve on an unchanged DOM
  let desc1;
  T('describe -> resolve (unchanged DOM, position hit)', () => {
    const idx = MG.anchor.index(document.body);
    desc1 = MG.anchor.describe(mkRange('#p2', 4, 18), idx);
    const hit = MG.anchor.resolve(desc1, idx);
    return { pass: hit && hit.how === 'position' && idx.text.slice(hit.start, hit.end) === desc1.exact,
             info: `"${desc1.exact}" via ${hit && hit.how}` };
  });

  // ---- 3. content inserted ABOVE the highlight shifts every offset.
  //         Position selector must fail and the quote selector must save it.
  T('survives content inserted above (quote fallback)', () => {
    const p = document.createElement('p');
    p.textContent = 'A newly injected paragraph that did not exist when the highlight was made, padding the offsets considerably.';
    document.querySelector('#art').insertBefore(p, document.querySelector('#p1'));
    const idx = MG.anchor.index(document.body);
    const hit = MG.anchor.resolve(desc1, idx);
    return { pass: hit && idx.text.slice(hit.start, hit.end) === desc1.exact,
             info: `recovered via ${hit && hit.how}` };
  });

  // ---- 4. the whole nav/sidebar being re-rendered
  T('survives nav + sidebar removal', () => {
    document.querySelector('#nav').remove();
    document.querySelector('.sidebar').remove();
    const idx = MG.anchor.index(document.body);
    const hit = MG.anchor.resolve(desc1, idx);
    return { pass: hit && idx.text.slice(hit.start, hit.end) === desc1.exact,
             info: `recovered via ${hit && hit.how}` };
  });

  // ---- 5. ambiguity: three identical sentences. Context must pick the right one.
  T('disambiguates repeated text by context', () => {
    const idx = MG.anchor.index(document.body);
    const node = document.querySelector('#p3').firstChild;
    const full = node.nodeValue;
    const second = full.indexOf('Repeated text', full.indexOf('Repeated text') + 1);
    const r = document.createRange(); r.setStart(node, second); r.setEnd(node, second + 13);
    const d = MG.anchor.describe(r, idx);
    const hit = MG.anchor.resolve(d, idx);
    // must land on the SECOND occurrence, not the first
    return { pass: hit && Math.abs(hit.start - d.start) < 2,
             info: `target ${d.start}, resolved ${hit && hit.start}` };
  });

  // ---- 6. whitespace reflow (the single most common real-world change)
  T('survives whitespace reflow (fuzzy)', () => {
    const idx0 = MG.anchor.index(document.body);
    const d = MG.anchor.describe(mkRange('#p4', 0, 32), idx0);
    const p4 = document.querySelector('#p4');
    p4.textContent = p4.textContent.replace(/\s+/g, ' ');   // framework reflow
    const idx = MG.anchor.index(document.body);
    const hit = MG.anchor.resolve(d, idx);
    return { pass: !!hit, info: `"${d.exact.slice(0,28)}" via ${hit && hit.how}` };
  });

  // ---- 7. genuinely deleted text must return null, not a wrong match
  T('deleted text returns null (no false positive)', () => {
    const idx0 = MG.anchor.index(document.body);
    const d = MG.anchor.describe(mkRange('#p1', 0, 40), idx0);
    document.querySelector('#p1').remove();
    const idx = MG.anchor.index(document.body);
    const hit = MG.anchor.resolve(d, idx);
    return { pass: hit === null, info: hit ? 'FALSE POSITIVE: ' + JSON.stringify(hit) : 'correctly orphaned' };
  });

  // ---- 8. offsets -> live Range -> painted by the Highlight API
  T('renders via CSS Custom Highlight API', () => {
    const idx = MG.anchor.index(document.body);
    const d = MG.anchor.describe(mkRange('#p2', 0, 20), idx);
    const hit = MG.anchor.resolve(d, idx);
    const ranges = MG.highlighter.render(idx, [{ id: 'h1', color: 'yellow', start: hit.start, end: hit.end }]);
    const registered = CSS.highlights.has('mg-yellow');
    return { pass: MG.highlighter.SUPPORTED && registered && ranges.get('h1').toString() === d.exact,
             info: `native=${MG.highlighter.SUPPORTED} registered=${registered}` };
  });

  // ---- 9. extraction must beat the naive innerText count
  T('extraction drops nav/footer chrome', () => {
    const a = MG.extract.article(document);
    const bodyWords = MG.wordCount(document.body.innerText);
    return { pass: a.wordCount > 0 && !a.text.includes('Footer links') && a.title.length > 0,
             info: `article ${a.wordCount}w vs body ${bodyWords}w · title "${a.title}" · quality ${a.quality||'good'}` };
  });

  // ---- 10. sanitiser must strip scripts and handlers
  T('sanitiser strips script + on* handlers', () => {
    const div = document.createElement('div');
    div.innerHTML = `<p onclick="alert(1)">hi</p><script>alert(2)<\/script><img src="x.png" onerror="alert(3)"><a href="javascript:alert(4)">bad</a>`;
    MG.extract.sanitize(div);
    const h = div.innerHTML;
    return { pass: !/onclick|onerror|javascript:|<script/i.test(h), info: h };
  });

  // ---- 11. canonical URL dedup
  T('canonicalUrl collapses tracking params', () => {
    const a = MG.canonicalUrl('https://www.Example.com/post/?utm_source=tw&fbclid=9&id=7#section');
    const b = MG.canonicalUrl('https://example.com/post?id=7');
    return { pass: a === b, info: `${a}  ==  ${b}` };
  });

  return out;
});

let fail = 0;
for (const r of results) {
  if (!r.pass) fail++;
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}\n        ${r.info}`);
}
console.log(`\n${results.length - fail}/${results.length} passed`);
await browser.close();
process.exit(fail ? 1 : 0);

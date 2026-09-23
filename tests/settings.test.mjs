// Settings / on-off logic. Pure functions, so no browser needed -- just a
// chrome.storage stub, which also proves util.js doesn't depend on a real one.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const L = (f) => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'lib', f);

let store = {};
globalThis.self = globalThis;
globalThis.chrome = {
  runtime: { getURL: (p) => 'chrome-extension://fake' + p },
  storage: { sync: {
    get: async (defaults) => Object.fromEntries(Object.entries(defaults).map(([k, v]) => [k, k in store ? store[k] : v])),
    set: async (patch) => Object.assign(store, patch)
  } }
};
eval(fs.readFileSync(L('util.js'), 'utf8'));
const U = globalThis.MG;

const out = [];
const T = (name, fn) => { try { const r = fn(); out.push([name, !!r.pass, r.info]); } catch (e) { out.push([name, false, 'threw: ' + e.message]); } };
const A = async (name, fn) => { try { const r = await fn(); out.push([name, !!r.pass, r.info]); } catch (e) { out.push([name, false, 'threw: ' + e.message]); } };

const ON  = { enabled: true,  disabledSites: [] };
const OFF = { enabled: false, disabledSites: [] };

T('master on -> enabled', () => ({ pass: U.isEnabledFor('https://example.com/a', ON) === true, info: '' }));
T('master off -> disabled everywhere', () => ({ pass: U.isEnabledFor('https://example.com/a', OFF) === false, info: '' }));
T('per-site off blocks that host', () =>
  ({ pass: U.isEnabledFor('https://reddit.com/r/x', { enabled: true, disabledSites: ['reddit.com'] }) === false, info: '' }));
T('per-site off covers subdomains', () =>
  ({ pass: U.isEnabledFor('https://old.reddit.com/r/x', { enabled: true, disabledSites: ['reddit.com'] }) === false, info: 'old.reddit.com blocked by reddit.com' }));
T('per-site off does NOT leak to lookalike hosts', () =>
  ({ pass: U.isEnabledFor('https://notreddit.com/x', { enabled: true, disabledSites: ['reddit.com'] }) === true,
     info: 'notreddit.com must stay enabled (endsWith trap)' }));
T('other sites unaffected', () =>
  ({ pass: U.isEnabledFor('https://example.com/', { enabled: true, disabledSites: ['reddit.com'] }) === true, info: '' }));
T('non-http url -> no host -> disabled', () =>
  ({ pass: U.isEnabledFor('chrome://extensions', ON) === false, info: '' }));
T('missing settings object -> disabled (fail safe)', () =>
  ({ pass: U.isEnabledFor('https://example.com/', undefined) === false, info: 'undefined must not read as "on"' }));

await A('settingsGet fills defaults', async () => {
  store = {};
  const s = await U.settingsGet();
  return { pass: s.enabled === true && s.toolbarMode === 'selection' && Array.isArray(s.disabledSites) && s.defaultColor === 'yellow',
           info: `enabled=${s.enabled} toolbarMode=${s.toolbarMode}` };
});
await A('settingsGet reflects a written value', async () => {
  await U.settingsSet({ enabled: false, disabledSites: ['news.ycombinator.com'] });
  const s = await U.settingsGet();
  return { pass: s.enabled === false && s.disabledSites[0] === 'news.ycombinator.com' && s.toolbarMode === 'selection',
           info: 'unset keys still default' };
});
await A('settingsGet survives storage throwing', async () => {
  const real = chrome.storage.sync.get;
  chrome.storage.sync.get = async () => { throw new Error('storage unavailable'); };
  const s = await U.settingsGet();
  chrome.storage.sync.get = real;
  return { pass: s.enabled === true, info: 'falls back to defaults rather than crashing the content script' };
});

let fail = 0;
for (const [n, p, i] of out) { if (!p) fail++; console.log(`${p ? 'PASS' : 'FAIL'}  ${n}${i ? '\n        ' + i : ''}`); }
console.log(`\n${out.length - fail}/${out.length} passed`);
process.exit(fail ? 1 : 0);

#!/usr/bin/env node
// slice-evidence-cockpit (v1.164.0, C4) — the cockpit shows recorded evidence.
//
// The Roadmap slice index counts evidence files per stop ("1E"); opening a
// stop lists each file with its short hash, the full hash in a title
// attribute, its size and kind. Values come from the projection only: the
// cockpit makes no request and never re-hashes a file. Malformed or hostile
// values render as text without throwing.
//
// happy-dom is absent on a zero-install consumer checkout → SKIP (exit 77).
//
// Exit codes: 0 = OK, 1 = assertion failed, 2 = harness error, 77 = skip.

import { loadHappyDom } from './_cockpit-dom-env.mjs';

const happy = await loadHappyDom();
if (!happy) {
  console.log('  [SKIP] happy-dom not installed (consumer checkout) — cockpit evidence fixture skipped.');
  process.exit(77);
}
const window = new happy.Window({ url: 'http://127.0.0.1:4177/' });
const { document } = window;
document.body.innerHTML = '<div id="app"></div>';
globalThis.window = window;
globalThis.document = document;
globalThis.Node = window.Node;
if (typeof globalThis.location === 'undefined') {
  Object.defineProperty(globalThis, 'location', { value: window.location, configurable: true, writable: true });
}
const requests = [];
globalThis.fetch = (url) => { requests.push(String(url)); return new Promise(() => {}); };

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra && !cond ? ` - ${String(extra).slice(0, 300)}` : ''}`);
  if (cond) passed++; else failed++;
}
const tick = () => new Promise((r) => setTimeout(r, 0));

const HASH = 'ab'.repeat(32);
const HOSTILE = '<img src=x onerror=alert(1)>.png';
const good = { id: 's1', ts: '2027-01-02T10:00:00Z', lane: 'ui', summary: 'login page', actor: 'ses_x', learnings: [], gates: [],
  evidence: [{ path: 'shots/login.png', sha256: HASH, bytes: 48213, kind: 'image' }, { path: HOSTILE, sha256: 'cd'.repeat(32), bytes: 3, kind: 'image' }] };
const plain = { id: 's0', ts: '2027-01-01T10:00:00Z', lane: 'ui', summary: 'old stop', actor: 'ses_x', learnings: [], gates: [] };
const malformed = [
  { id: 'm1', ts: '2026-12-01T00:00:00Z', lane: 'ui', summary: 'string evidence', actor: 'a', evidence: 'nope' },
  { id: 'm2', ts: '2026-12-02T00:00:00Z', lane: 'ui', summary: 'object evidence', actor: 'a', evidence: { path: 'x' } },
  { id: 'm3', ts: '2026-12-03T00:00:00Z', lane: 'ui', summary: 'bad entries', actor: 'a', evidence: [null, 7, { path: 'no-hash.png' }] },
  { id: 'm5', ts: '2026-12-05T00:00:00Z', lane: 'ui', summary: 'hostile kind', actor: 'a',
    evidence: [{ path: 'k.png', sha256: '12'.repeat(32), bytes: { valueOf: null }, kind: { toString: null } }] },
  { id: 'm4', ts: '2026-12-04T00:00:00Z', lane: 'ui', summary: 'hundred', actor: 'a',
    evidence: Array.from({ length: 100 }, (_, i) => ({ path: `f${i}.png`, sha256: 'ef'.repeat(32), bytes: i, kind: 'image' })) },
];

const views = await import('../../template/maddu/cockpit/cockpit-views-inspect.js');
const inspector = await import('../../template/maddu/cockpit/cockpit-inspector.js');

let inspected = [];
let threw = null;
const onRej = (e) => { threw = e; };
process.on('unhandledRejection', onRej);
const ctx = {
  panelFocus(title, aside, body) { const n = document.createElement('div'); n.className = 'panel'; n.appendChild(body); return n; },
  fetchProjection: async () => ({ sliceStops: [plain, good, ...malformed] }),
  openInspector: (entity) => { inspected.push(entity); },
};
const root = views.renderRoadmap(ctx);
document.getElementById('app').appendChild(root);
await tick(); await tick(); await tick();
process.off('unhandledRejection', onRej);

ok('7 rendering stops with malformed evidence does not throw', threw === null, threw && threw.stack);
const rows = [...root.querySelectorAll('.slice-index-row')];
const rowFor = (summary) => rows.find((r) => r.textContent.includes(summary));
ok('7 a stop with two evidence files shows 2E in the slice index', rowFor('login page') && /· 2E/.test(rowFor('login page').textContent), rowFor('login page')?.textContent);
ok('7 a stop without evidence shows no E count', rowFor('old stop') && !/E$/.test(rowFor('old stop').textContent.trim()), rowFor('old stop')?.textContent);
ok('7 malformed evidence shows no E count', ['string evidence', 'object evidence', 'bad entries'].every((s) => rowFor(s) && !/\dE/.test(rowFor(s).textContent)));

rowFor('login page').dispatchEvent(new window.Event('click'));
const ent = inspected.pop();
const evRows = (ent && ent.evidence || []).filter((r) => /recorded hash/.test(r.label));
ok('7 opening the stop lists each file as a recorded hash', evRows.length === 2, JSON.stringify(ent && ent.evidence));
ok('7 each row carries the path, the 12-hex short hash, the size and the kind',
  evRows[0] && evRows[0].value === `shots/login.png · ${HASH.slice(0, 12)} · 48213 B` && /image/.test(evRows[0].label), JSON.stringify(evRows[0]));
ok('7 the full hash rides in the row title', evRows[0] && evRows[0].title === HASH);

inspector.openInspector(ent);
await tick();
const dds = [...document.querySelectorAll('dd')];
const shaDd = dds.find((d) => d.getAttribute('title') === HASH);
ok('7 the inspector renders the full hash as the dd title attribute', !!shaDd && shaDd.textContent.includes(HASH.slice(0, 12)), dds.map((d) => d.outerHTML).join(' ').slice(0, 300));
ok('7 a hostile file name renders as text, not markup', document.querySelectorAll('img').length === 0 && dds.some((d) => d.textContent.includes(HOSTILE)));
inspector.closeInspector();

rowFor('hundred').dispatchEvent(new window.Event('click'));
const big = inspected.pop();
const bigRows = (big && big.evidence || []).filter((r) => /recorded hash/.test(r.label));
ok('7 a stop with 100 entries shows at most 32 and says how many more', bigRows.length === 32 && big.evidence.some((r) => /68 more not shown/.test(String(r.value))), `${bigRows.length}`);
rowFor('bad entries').dispatchEvent(new window.Event('click'));
const bad = inspected.pop();
ok('7 malformed entries are skipped with a count', bad && bad.evidence.filter((r) => /recorded hash/.test(r.label)).length === 0 && bad.evidence.some((r) => /3 more not shown/.test(String(r.value))), JSON.stringify(bad && bad.evidence));

rowFor('hostile kind').dispatchEvent(new window.Event('click'));
const hk = inspected.pop();
ok('7 a non-string kind or size renders as other / ? instead of throwing', hk && hk.evidence.some((r) => r.label === 'recorded hash · other' && /· \? B$/.test(r.value)), JSON.stringify(hk && hk.evidence));
ok('7 rendering and opening evidence made no request', requests.length === 0, requests.join(', '));

console.log('');
console.log(`slice-evidence-cockpit: ${passed} pass - ${failed} fail`);
if (failed > 0) process.exit(1);
console.log('slice-evidence-cockpit OK');
process.exit(0);

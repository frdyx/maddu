#!/usr/bin/env node
// credential-store (S02A) — device-local credentials are crash-safe and
// unambiguous. Every value here is synthetic; the config dir is a temp dir.
//
//   P  provider ids      → validated at the storage boundary (lib, CLI, HTTP)
//   F  read faults       → missing / unreadable / corrupt / invalid schema /
//                          unsafe type / unsafe mode are distinct, never "empty",
//                          and block every mutation with the bytes untouched
//   A  atomic write      → a failure before the commit keeps the prior bytes and
//                          leaves no temp file; an ambiguous commit is settled by
//                          reading the file back
//   C  concurrency       → parallel adds (in-process and across processes) lose
//                          nothing
//   H  no usable key     → all keys rate-limited = a hold (null), never a pick
//   M  masking           → no value in HTTP, events, labels or error text
//   K  compatibility     → an existing store still loads and rotates
//
// Rows tagged [posix] cannot run on Windows; they print NOT RUN, never PASS.

import { mkdtemp, mkdir, writeFile as fsWriteFile, readFile, rm, readdir, stat } from 'node:fs/promises';
// Fixture files are written 0600, as Máddu writes a store; rows that need
// other modes set them explicitly (POSIX refuses a group/other-readable store).
const writeFile = (p, d, o) => fsWriteFile(p, d, { mode: 0o600, ...(typeof o === 'string' ? { encoding: o } : o || {}) });
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticEnv } from './_hermetic-env.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LIB = join(__dirname, '..', '..', 'template', 'maddu', 'runtime', 'lib');
const lib = (f) => import(pathToFileURL(join(LIB, f)).href);

let pass = 0, fail = 0, notRun = 0;
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  [PASS] ${name}`); }
  else { fail++; console.log(`  [FAIL] ${name}${extra ? ' — ' + String(extra).slice(0, 300) : ''}`); }
}
function skip(name, why) { notRun++; console.log(`  [NOT RUN] ${name} — ${why}`); }

const CFG = await mkdtemp(join(tmpdir(), 'maddu-s02a-cfg-'));
process.env.APPDATA = CFG;
process.env.XDG_CONFIG_HOME = CFG;
const AUTH = join(CFG, 'maddu', 'auth');
const WIN = process.platform === 'win32';

const auth = await lib('auth.mjs');
const { routeAuth } = await lib('bridge-routes-capabilities.mjs');
// The write-step seam; absent on the pre-fix code, where those rows just fail.
const setOps = (o) => (typeof auth.__setAuthOpsForTest === 'function' ? auth.__setAuthOpsForTest(o) : () => {});

// Synthetic credentials: shaped like keys, never real.
const V1 = 'sk-synthetic-S02A-aaaaaaaaaaaaaaaaaaaaaaaa1111';
const V2 = 'sk-synthetic-S02A-bbbbbbbbbbbbbbbbbbbbbbbb2222';
const V3 = 'sk-synthetic-S02A-cccccccccccccccccccccccc3333';

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), 'maddu-s02a-'));
  for (const d of ['events', 'state', 'config']) await mkdir(join(root, '.maddu', d), { recursive: true });
  return root;
}
async function events(root) {
  const dir = join(root, '.maddu', 'events'); const out = [];
  for (const n of (await readdir(dir)).sort()) for (const l of (await readFile(join(dir, n), 'utf8')).split('\n').filter(Boolean)) { try { out.push(JSON.parse(l)); } catch {} }
  return out;
}
async function resetAuth() { await rm(AUTH, { recursive: true, force: true }); await mkdir(AUTH, { recursive: true, mode: 0o700 }); } // private, as Máddu creates it (S02A)
const codeOf = async (p) => { try { await p; return 'resolved'; } catch (e) { return e?.code || ('threw:' + e?.message); } };
const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
const bytes = async (f) => { try { return await readFile(f); } catch { return null; } };
const residue = async () => (await readdir(AUTH)).filter((n) => !n.endsWith('.json'));

function fakeRes() {
  const r = { status: 0, body: '', headers: {} };
  r.writeHead = (s, h) => { r.status = s; Object.assign(r.headers, h || {}); return r; };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.end = (b) => { r.body += b ? String(b) : ''; r.done = true; };
  r.write = (b) => { r.body += String(b); return true; };
  return r;
}
async function http(root, method, path) {
  const res = fakeRes();
  const req = { method, headers: {}, on() {}, [Symbol.asyncIterator]: async function* () {} };
  const handled = await routeAuth({ req, res, path, repoRoot: root });
  return { handled, status: res.status, body: res.body };
}

const root = await makeRoot();

// ── P provider ids ──────────────────────────────────────────────────────────
console.log('P provider ids');
await resetAuth();
const BAD = ['../evil', 'a/b', 'a\\b', '..', '.', '', 'x.', 'CON', 'nul', 'com1', 'a\0b', 'a'.repeat(65), ' lead', 'a:b'];
for (const p of BAD) {
  ok(`P1 addKey refuses provider ${JSON.stringify(p)}`, (await codeOf(auth.addKey(root, { provider: p, value: V1 }))) === 'invalid-provider');
}
ok('P1 nothing was written outside the auth dir', (await bytes(join(CFG, 'maddu', 'evil.json'))) === null && (await bytes(join(CFG, 'evil.json'))) === null);
ok('P2 listKeys refuses a traversal id', (await codeOf(auth.listKeys('../evil'))) === 'invalid-provider');
ok('P2 revealValue refuses a traversal id', (await codeOf(auth.revealValue?.('../evil', 'key_x') ?? Promise.reject(Object.assign(new Error('no revealValue'), { code: 'missing' })))) === 'invalid-provider');
for (const p of ['anthropic', 'email-smtp', 'telegram', 'open.ai_2']) {
  ok(`P3 valid provider ${p} accepted`, (await codeOf(auth.addKey(root, { provider: p, value: V1 }))) === 'resolved');
}
{
  const r = await http(root, 'GET', '/bridge/auth/..%2Fevil');
  ok('P4 bridge: encoded traversal in the provider is a 400', r.status === 400, `${r.status} ${r.body}`);
  const r2 = await http(root, 'GET', '/bridge/auth/anthropic');
  ok('P4 bridge: a valid provider still answers 200', r2.status === 200, `${r2.status}`);
}

// ── F read faults ───────────────────────────────────────────────────────────
console.log('F read faults');
await resetAuth();
ok('F0 missing store reads as empty (not a fault)', JSON.stringify(await auth.listKeys('anthropic')) === '[]');
{
  const f = join(AUTH, 'anthropic.json');
  await writeFile(f, `{"schemaVersion":1,"provider":"anthropic","keys":[{"id":"key_a","value":"${V1}"`); // truncated
  const before = await bytes(f);
  const e = await errOf(auth.listKeys('anthropic'));
  ok('F1 corrupt JSON is its own fault', e?.code === 'corrupt', e?.code);
  ok('F1 the fault text holds no credential material', e && !String(e.message).includes(V1) && !String(e.message).includes(V1.slice(-12)), e?.message);
  ok('F1 add refuses a corrupt store', (await codeOf(auth.addKey(root, { provider: 'anthropic', value: V2 }))) === 'corrupt');
  ok('F1 the corrupt bytes are untouched (never overwritten as empty)', Buffer.compare(before, await bytes(f)) === 0);
  ok('F1 remove and rate-limit refuse too', (await codeOf(auth.removeKey(root, 'anthropic', 'key_a'))) === 'corrupt' && (await codeOf(auth.markRateLimited(root, 'anthropic', 'key_a'))) === 'corrupt');
  ok('F1 activeValue refuses (no silent "no key")', (await codeOf(auth.activeValue(root, 'anthropic'))) === 'corrupt');
}
{
  await resetAuth();
  const f = join(AUTH, 'openai.json');
  for (const [label, doc] of [['keys not an array', { schemaVersion: 1, provider: 'openai', keys: 'x' }], ['a key without value', { schemaVersion: 1, provider: 'openai', keys: [{ id: 'key_a' }] }], ['unknown schemaVersion', { schemaVersion: 99, provider: 'openai', keys: [] }], ['not an object', [1, 2]]]) {
    await writeFile(f, JSON.stringify(doc));
    const before = await bytes(f);
    ok(`F2 invalid schema (${label}) is its own fault`, (await codeOf(auth.listKeys('openai'))) === 'invalid-schema');
    ok(`F2 add refuses it (${label}), bytes untouched`, (await codeOf(auth.addKey(root, { provider: 'openai', value: V2 }))) === 'invalid-schema' && Buffer.compare(before, await bytes(f)) === 0);
  }
}
{
  await resetAuth();
  await mkdir(join(AUTH, 'dirprov.json'));
  ok('F3 a non-file at the store path is unsafe-type', (await codeOf(auth.listKeys('dirprov'))) === 'unsafe-type');
  ok('F3 add refuses it', (await codeOf(auth.addKey(root, { provider: 'dirprov', value: V2 }))) === 'unsafe-type');
}
{
  await resetAuth();
  const { symlink } = await import('node:fs/promises');
  await writeFile(join(CFG, 'outside.json'), JSON.stringify({ schemaVersion: 1, provider: 'linked', keys: [] }));
  let linked = true;
  try { await symlink(join(CFG, 'outside.json'), join(AUTH, 'linked.json')); } catch { linked = false; }
  if (linked) {
    ok('F4 a symlinked store file is unsafe-type', (await codeOf(auth.listKeys('linked'))) === 'unsafe-type');
    ok('F4 add refuses it and the link target is untouched', (await codeOf(auth.addKey(root, { provider: 'linked', value: V2 }))) === 'unsafe-type' && !(await readFile(join(CFG, 'outside.json'), 'utf8')).includes('key_'));
  } else skip('F4 symlinked store file', 'this account cannot create symlinks');
}
{
  await resetAuth();
  await writeFile(join(AUTH, 'anthropic.json'), JSON.stringify({ schemaVersion: 1, provider: 'anthropic', keys: [] }));
  const restore = setOps({ readFile: async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); } });
  ok('F5 an unreadable store is its own fault', (await codeOf(auth.listKeys('anthropic'))) === 'unreadable');
  ok('F5 add refuses it', (await codeOf(auth.addKey(root, { provider: 'anthropic', value: V2 }))) === 'unreadable');
  restore();
}
{
  await resetAuth();
  await auth.addKey(root, { provider: 'good', value: V1 });
  await writeFile(join(AUTH, 'broken.json'), '{nope');
  const e = await errOf(auth.listProviders());
  const list = e ? [] : await auth.listProviders();
  ok('F6 listProviders survives one damaged store', !e, e?.message);
  ok('F6 the damaged store is listed with its fault, the good one normally', list.find((p) => p.provider === 'broken')?.fault === 'corrupt' && list.find((p) => p.provider === 'good')?.keyCount === 1, JSON.stringify(list));
  const r = await http(root, 'GET', '/bridge/auth/broken');
  ok('F6 bridge: a damaged store answers 409 with its code, no content', r.status === 409 && /corrupt/.test(r.body) && !r.body.includes('nope'), `${r.status} ${r.body}`);
}
{
  const problem = auth.posixModeProblem;
  ok('F7 mode check: 0600 owned by us is fine', typeof problem === 'function' && problem({ mode: 0o100600, uid: 1000 }, 1000) === null);
  ok('F7 mode check: group/other bits are unsafe-mode', problem?.({ mode: 0o100644, uid: 1000 }, 1000) === 'unsafe-mode');
  ok('F7 mode check: another owner is unsafe-mode', problem?.({ mode: 0o100600, uid: 0 }, 1000) === 'unsafe-mode');
  if (!WIN) {
    await resetAuth();
    const f = join(AUTH, 'wide.json');
    await writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'wide', keys: [] }), { mode: 0o644 });
    const { chmod } = await import('node:fs/promises'); await chmod(f, 0o644);
    ok('F7 [posix] a world-readable store is refused', (await codeOf(auth.listKeys('wide'))) === 'unsafe-mode');
  } else skip('F7 [posix] world-readable store refused', 'POSIX modes do not apply on Windows');
}

// ── A atomic write ──────────────────────────────────────────────────────────
console.log('A atomic write');
for (const step of ['write', 'sync', 'rename']) {
  await resetAuth();
  await auth.addKey(root, { provider: 'anthropic', value: V1 });
  const f = join(AUTH, 'anthropic.json');
  const before = await bytes(f);
  const restore = setOps({ [step]: async () => { throw Object.assign(new Error(`synthetic ${step} failure`), { code: 'EIO' }); } });
  const e = await errOf(auth.addKey(root, { provider: 'anthropic', value: V2 }));
  restore();
  ok(`A1 ${step} failure: the add fails as write-failed`, e?.code === 'write-failed', e?.code);
  ok(`A1 ${step} failure: the prior bytes are kept`, Buffer.compare(before, await bytes(f)) === 0);
  ok(`A1 ${step} failure: no temp file left behind`, (await residue()).length === 0, JSON.stringify(await residue()));
  ok(`A1 ${step} failure: no AUTH_KEY_ADDED for the failed add`, !(await events(root)).some((ev) => ev.type === 'AUTH_KEY_ADDED' && ev.data?.tail === V2.slice(-4)));
}
{
  await resetAuth();
  await auth.addKey(root, { provider: 'anthropic', value: V1 });
  const restore = setOps({ syncDir: async () => { throw Object.assign(new Error('synthetic dir fsync failure'), { code: 'EIO' }); } });
  const e = await errOf(auth.addKey(root, { provider: 'anthropic', value: V2 }));
  restore();
  const keys = await auth.listKeys('anthropic');
  ok('A2 durability unconfirmed after the rename: settled by reading back, the add stands', !e && keys.length === 2, e?.message);
}
{
  await resetAuth();
  await auth.addKey(root, { provider: 'anthropic', value: V1 });
  const { rename } = await import('node:fs/promises');
  const restore = setOps({ rename: async (a, b) => { await rename(a, b); throw Object.assign(new Error('synthetic: renamed, then reported failure'), { code: 'EIO' }); } });
  const e = await errOf(auth.addKey(root, { provider: 'anthropic', value: V2 }));
  restore();
  ok('A3 rename reported failed but happened: the read-back settles it as committed', !e && (await auth.listKeys('anthropic')).length === 2, e?.code);
}
{
  await resetAuth();
  let mode = null;
  const restore = setOps({ onOpenTemp: (m) => { mode = m; } });
  await auth.addKey(root, { provider: 'anthropic', value: V1 });
  restore();
  ok('A4 the temp file is created with mode 0600 from the start', mode === 0o600, String(mode));
  if (!WIN) ok('A4 [posix] the committed file is 0600', ((await stat(join(AUTH, 'anthropic.json'))).mode & 0o777) === 0o600);
  else skip('A4 [posix] committed file mode', 'POSIX modes do not apply on Windows');
}

// ── C concurrency ───────────────────────────────────────────────────────────
console.log('C concurrency');
{
  await resetAuth();
  const vals = Array.from({ length: 20 }, (_, i) => `sk-synthetic-S02A-par-${String(i).padStart(4, '0')}-xxxxxxxxxxxx`);
  const results = await Promise.allSettled(vals.map((v) => auth.addKey(root, { provider: 'par', value: v })));
  const keys = await auth.listKeys('par');
  ok('C1 20 parallel adds in one process: all 20 kept', keys.length === 20 && results.every((r) => r.status === 'fulfilled'), `${keys.length} kept; ${results.filter((r) => r.status === 'rejected').map((r) => r.reason?.code).join(',')}`);
}
{
  await resetAuth();
  const child = (tag) => new Promise((resolve) => {
    const code = `const a = await import(${JSON.stringify(pathToFileURL(join(LIB, 'auth.mjs')).href)});
let bad = 0; await Promise.all(Array.from({ length: 10 }, (_, i) => a.addKey(${JSON.stringify(root)}, { provider: 'xproc', value: 'sk-synthetic-S02A-${tag}-' + String(i).padStart(4, '0') + '-yyyyyyyyyy' }).catch(() => { bad++; })));
process.stdout.write(String(bad));`;
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: hermeticEnv({ APPDATA: CFG, XDG_CONFIG_HOME: CFG }), windowsHide: true });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', (c) => resolve({ c, out }));
  });
  const [a, b] = await Promise.all([child('p1'), child('p2')]);
  const keys = await auth.listKeys('xproc');
  ok('C2 two processes adding 10 each at once: all 20 kept', keys.length === 20 && a.out === '0' && b.out === '0', `${keys.length} kept; failures ${a.out}/${b.out}`);
}
{
  await resetAuth();
  await auth.addKey(root, { provider: 'mix', value: V1 });
  const k1 = (await auth.listKeys('mix'))[0].id;
  await Promise.all([auth.addKey(root, { provider: 'mix', value: V2 }), auth.removeKey(root, 'mix', k1), auth.addKey(root, { provider: 'mix', value: V3 }), auth.activeValue(root, 'mix')]);
  const tails = (await auth.listKeys('mix')).map((k) => k.tail).sort();
  ok('C3 add/remove/activate at once: exactly the expected keys remain', JSON.stringify(tails) === JSON.stringify([V2.slice(-4), V3.slice(-4)].sort()), JSON.stringify(tails));
}

// ── H no usable key ─────────────────────────────────────────────────────────
console.log('H no usable key');
{
  await resetAuth();
  const r2 = await makeRoot();
  const a = await auth.addKey(r2, { provider: 'lim', value: V1 });
  const b = await auth.addKey(r2, { provider: 'lim', value: V2 });
  const soon = new Date(Date.now() + 60_000).toISOString(), later = new Date(Date.now() + 600_000).toISOString();
  await auth.markRateLimited(r2, 'lim', a.id, later);
  await auth.markRateLimited(r2, 'lim', b.id, soon);
  const v = await auth.activeValue(r2, 'lim');
  ok('H1 every key rate-limited: no key is handed out (a hold)', v === null, v ? 'a key was picked' : '');
  ok('H1 no AUTH_KEY_ROTATED onto a rate-limited key', !(await events(r2)).some((e) => e.type === 'AUTH_KEY_ROTATED'));
  const st = await auth.credentialStatus?.('lim');
  ok('H2 credentialStatus says all-rate-limited with the earliest ready time', st?.state === 'all-rate-limited' && st?.nextReadyAt === soon, JSON.stringify(st));
  ok('H2 activeMasked shows no active key when none is usable', (await auth.activeMasked('lim')) === null);
  ok('H3 credentialStatus for an empty provider says no-keys', (await auth.credentialStatus?.('nobody'))?.state === 'no-keys');
}
{
  await resetAuth();
  const r3 = await makeRoot();
  const a = await auth.addKey(r3, { provider: 'rot', value: V1 });
  await auth.addKey(r3, { provider: 'rot', value: V2 });
  ok('H4 first pick is the first ready key', (await auth.activeValue(r3, 'rot')) === V1);
  await auth.markRateLimited(r3, 'rot', a.id, new Date(Date.now() + 600_000).toISOString());
  ok('H4 rotation still moves to the next ready key', (await auth.activeValue(r3, 'rot')) === V2);
  const rot = (await events(r3)).find((e) => e.type === 'AUTH_KEY_ROTATED');
  ok('H4 rotation is recorded with a stable from/to and reason', rot?.data?.from === a.id && rot?.data?.reason === 'rate-limited', JSON.stringify(rot?.data));
}

// ── M masking ───────────────────────────────────────────────────────────────
console.log('M masking');
{
  await resetAuth();
  const r4 = await makeRoot();
  ok('M1 a label holding the value is refused', (await codeOf(auth.addKey(r4, { provider: 'mask', value: V1, label: `mine ${V1}` }))) === 'label-contains-secret');
  await auth.addKey(r4, { provider: 'mask', value: V1, label: 'personal' });
  const r = await http(r4, 'GET', '/bridge/auth/mask');
  ok('M2 bridge GET carries the tail only', r.status === 200 && !r.body.includes(V1) && !r.body.includes(V1.slice(0, -4)) && r.body.includes(V1.slice(-4)), r.body.slice(0, 200));
  const evs = JSON.stringify(await events(r4));
  ok('M3 no event carries the value or more than the tail', !evs.includes(V1) && !evs.includes(V1.slice(-8)));
  const e = await errOf(auth.addKey(r4, { provider: 'mask', value: 'short' }));
  ok('M4 a rejected value is not echoed in the error', e && !String(e.message).includes('short'), e?.message);
}
{
  await resetAuth();
  const r5 = await makeRoot();
  const tg = await import(pathToFileURL(join(LIB, '..', '..', 'plugins', 'comms', 'telegram.mjs')).href);
  const dc = await import(pathToFileURL(join(LIB, '..', '..', 'plugins', 'comms', 'discord.mjs')).href);
  const TG = '123456789:synthetic-S02A-telegram-token-abcdefghij';
  const DC = 'synthetic.S02A.discord-token-abcdefghijklmnopqrstuvwxyz0123';
  await tg.setToken(r5, TG); await dc.setToken(r5, DC);
  const labels = [...(await auth.listKeys('telegram')), ...(await auth.listKeys('discord'))].map((k) => k.label).join(' ');
  ok('M5 comms token labels carry no token material', !labels.includes('123456789') && !labels.includes(DC.slice(0, 8)), labels);
}

// ── K compatibility ─────────────────────────────────────────────────────────
console.log('K compatibility');
{
  await resetAuth();
  const r6 = await makeRoot();
  // The exact shape v1.165.0 writes, including a field a newer writer added.
  await writeFile(join(AUTH, 'legacy.json'), JSON.stringify({ schemaVersion: 1, provider: 'legacy', keys: [
    { id: 'key_0123456789abcdef', label: 'old', tail: V1.slice(-4), addedAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', lastUsedAt: null, rateLimitedUntil: null, value: V1, extra: 'kept' }
  ] }, null, 2) + '\n');
  const keys = await auth.listKeys('legacy');
  ok('K1 an existing store still loads with its masks', keys.length === 1 && keys[0].tail === V1.slice(-4) && keys[0].label === 'old');
  ok('K1 its value is still served to the authorized consumer', (await auth.activeValue(r6, 'legacy')) === V1);
  await auth.addKey(r6, { provider: 'legacy', value: V2 });
  const doc = JSON.parse(await readFile(join(AUTH, 'legacy.json'), 'utf8'));
  ok('K2 a write keeps unknown fields of existing records', doc.keys[0].extra === 'kept' && doc.keys.length === 2);
  ok('K3 revealValue returns the value for a valid provider and key', (await auth.revealValue?.('legacy', 'key_0123456789abcdef')) === V1);
}

// ── R round-1 review findings (Codex on 9b17eed) ────────────────────────────
console.log('R review findings');
{
  // R1: auth/ (and maddu/) must be real directories, not links/junctions.
  const { symlink } = await import('node:fs/promises');
  const elsewhere = join(CFG, 'elsewhere'); await mkdir(elsewhere, { recursive: true });
  await rm(AUTH, { recursive: true, force: true });
  let made = true;
  try { await symlink(elsewhere, AUTH, 'junction'); } catch { made = false; }
  if (made) {
    ok('R1 an auth dir that is a junction/link is unsafe-dir (read)', (await codeOf(auth.listKeys('anthropic'))) === 'unsafe-dir');
    ok('R1 ... and (write), with nothing written through it', (await codeOf(auth.addKey(root, { provider: 'anthropic', value: V1 }))) === 'unsafe-dir' && (await readdir(elsewhere)).length === 0, JSON.stringify(await readdir(elsewhere)));
    ok('R1 ... and listProviders refuses too', (await codeOf(auth.listProviders())) === 'unsafe-dir');
    await rm(AUTH, { force: true, recursive: false }).catch(async () => { const { unlink } = await import('node:fs/promises'); await unlink(AUTH).catch(() => {}); });
  } else skip('R1 junction auth dir', 'cannot create a junction/link here');
  await resetAuth();
}
{
  // R2: a rename that reports failure is judged by reading the file back.
  await resetAuth();
  await auth.addKey(root, { provider: 'anthropic', value: V1 });
  const f = join(AUTH, 'anthropic.json');
  const before = await bytes(f);
  let restore = setOps({ rename: async () => { throw Object.assign(new Error('synthetic'), { code: 'EIO' }); }, readBack: async () => { throw Object.assign(new Error('synthetic read-back failure'), { code: 'EIO' }); } });
  let e = await errOf(auth.addKey(root, { provider: 'anthropic', value: V2 }));
  restore();
  ok('R2 rename failed and the read-back failed: commit-unconfirmed, never "unchanged"', e?.code === 'commit-unconfirmed', e?.code);
  restore = setOps({ rename: async () => { throw Object.assign(new Error('synthetic'), { code: 'EIO' }); } });
  e = await errOf(auth.addKey(root, { provider: 'anthropic', value: V2 }));
  restore();
  ok('R2 rename failed, the file still holds the previous bytes: write-failed', e?.code === 'write-failed' && Buffer.compare(before, await bytes(f)) === 0, e?.code);
  await resetAuth();
  restore = setOps({ rename: async () => { throw Object.assign(new Error('synthetic'), { code: 'EIO' }); } });
  e = await errOf(auth.addKey(root, { provider: 'fresh', value: V2 }));
  restore();
  ok('R2 first write, rename failed, still no file: write-failed and no store', e?.code === 'write-failed' && (await bytes(join(AUTH, 'fresh.json'))) === null, e?.code);
}
{
  // R3: a temp copy that cannot be removed is reported, never swallowed.
  await resetAuth();
  const restore = setOps({ sync: async () => { throw Object.assign(new Error('synthetic'), { code: 'EIO' }); }, unlinkTemp: async () => { throw Object.assign(new Error('synthetic'), { code: 'EBUSY' }); } });
  const e = await errOf(auth.addKey(root, { provider: 'anthropic', value: V1 }));
  restore();
  ok('R3 unremovable temp copy: the error names it and says to delete it', e?.code === 'write-failed' && e?.residue && /delete it/.test(e.message) && !e.message.includes(V1), e?.message);
  for (const n of await residue()) await rm(join(AUTH, n), { force: true });
}
{
  // R4: the store lock never exists without an owner; only a proven-dead
  // same-host holder is taken over.
  const { hostname } = await import('node:os');
  await resetAuth();
  const lock = join(AUTH, '.lk.lock');
  let restore = setOps({ lockWaitMs: 400 });
  await writeFile(lock, JSON.stringify({ ownerId: 'live', pid: process.pid, host: hostname() }));
  ok('R4 a live holder is waited for, then locked (never stolen)', (await codeOf(auth.addKey(root, { provider: 'lk', value: V1 }))) === 'locked' && JSON.parse(await readFile(lock, 'utf8')).ownerId === 'live');
  await writeFile(lock, '');
  ok('R4 an ownerless (empty) lock file is not reclaimed', (await codeOf(auth.addKey(root, { provider: 'lk', value: V1 }))) === 'locked');
  const dead = await new Promise((res) => { const p = spawn(process.execPath, ['-e', '0'], { windowsHide: true }); p.on('close', () => res(p.pid)); });
  await writeFile(lock, JSON.stringify({ ownerId: 'dead', pid: dead, host: hostname() }));
  ok('R4 a same-host holder whose pid is dead is taken over', (await codeOf(auth.addKey(root, { provider: 'lk', value: V1 }))) === 'resolved');
  ok('R4 the lock is released after the change', (await bytes(lock)) === null);
  restore();
  const lockSrc = await readFile(join(LIB, 'auth.mjs'), 'utf8');
  ok('R4 the store lock is published with link() from a temp file holding the owner', /await link\(tmp, lockPath\)/.test(lockSrc) && !/withAppendLock/.test(lockSrc));
}
{
  // R5: metadata is validated and masks come from the value.
  await resetAuth();
  const f = join(AUTH, 'meta.json');
  await writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'meta', keys: [{ id: 'key_m', label: V1, tail: 'WRONG-TAIL', value: V1, rateLimitedUntil: null }] }));
  const keys = await auth.listKeys('meta');
  ok('R5 a stored label holding the value is hidden', keys[0] && !keys[0].label.includes(V1), keys[0]?.label);
  ok('R5 the tail is derived from the value, not the file', keys[0]?.tail === V1.slice(-4), keys[0]?.tail);
  const r = await http(root, 'GET', '/bridge/auth/meta');
  ok('R5 bridge: neither the label nor the wrong tail leaks', !r.body.includes(V1) && !r.body.includes('WRONG-TAIL'), r.body.slice(0, 200));
  await writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'meta', keys: [{ id: 'key_m', value: V1, rateLimitedUntil: 'not a date' }] }));
  ok('R5 an invalid timestamp is invalid-schema (not "ready")', (await codeOf(auth.listKeys('meta'))) === 'invalid-schema');
  await writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'meta', keys: [{ id: 'key_m', value: V1, label: 42 }] }));
  ok('R5 a non-string label is invalid-schema', (await codeOf(auth.listKeys('meta'))) === 'invalid-schema');
}
{
  // R6: a change whose spine event cannot be appended keeps the event in the
  // store and records it on the next change, in order.
  await resetAuth();
  const r7 = await makeRoot();
  await rm(join(r7, '.maddu', 'events'), { recursive: true, force: true });
  await writeFile(join(r7, '.maddu', 'events'), 'not a directory');
  const e = await errOf(auth.addKey(r7, { provider: 'aud', value: V1 }));
  ok('R6 spine append failed: audit-pending, the change stands', e?.code === 'audit-pending' && (await auth.listKeys('aud')).length === 1, e?.code);
  const pend = JSON.parse(await readFile(join(AUTH, 'aud.json'), 'utf8')).pendingAudit || [];
  ok('R6 the event is kept in the store, with no value in it', pend.length === 1 && pend[0].event.type === 'AUTH_KEY_ADDED' && !JSON.stringify(pend).includes(V1));
  await rm(join(r7, '.maddu', 'events'), { force: true });
  await mkdir(join(r7, '.maddu', 'events'));
  await auth.addKey(r7, { provider: 'aud', value: V2 });
  const added = (await events(r7)).filter((x) => x.type === 'AUTH_KEY_ADDED').map((x) => x.data.tail);
  ok('R6 the next change records the pending event first, then its own', JSON.stringify(added) === JSON.stringify([V1.slice(-4), V2.slice(-4)]), JSON.stringify(added));
  ok('R6 pendingAudit is cleared once recorded', JSON.parse(await readFile(join(AUTH, 'aud.json'), 'utf8')).pendingAudit === undefined);
}
{
  // A change with no events (a lastUsedAt refresh) is a single commit.
  await resetAuth();
  await auth.addKey(root, { provider: 'one', value: V1 });
  let commits = 0;
  const { rename } = await import('node:fs/promises');
  const restore = setOps({ rename: async (a, b) => { commits++; return rename(a, b); } });
  const doc = JSON.parse(await readFile(join(AUTH, 'one.json'), 'utf8')); doc.keys[0].lastUsedAt = '2020-01-01T00:00:00.000Z';
  await writeFile(join(AUTH, 'one.json'), JSON.stringify(doc));
  await auth.activeValue(root, 'one');
  restore();
  ok('R7 a stale lastUsedAt refresh is one commit', commits === 1, String(commits));
}

// ── S round-2 review findings (Codex on e3c073e) ────────────────────────────
console.log('S review findings, round 2');
{
  // S1 (F5): a key id is never free text and never holds a value.
  await resetAuth();
  const f = join(AUTH, 'ids.json');
  await writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'ids', keys: [{ id: V1, value: V1 }] }));
  ok('S1 an id that is the key value is invalid-schema', (await codeOf(auth.listKeys('ids'))) === 'invalid-schema');
  await writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'ids', keys: [{ id: 'key a b', value: V1 }] }));
  ok('S1 an id with free text is invalid-schema', (await codeOf(auth.listKeys('ids'))) === 'invalid-schema');
  await writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'ids', keys: [{ id: 'key_0123456789abcdef', value: V1 }] }));
  ok('S1 a generated-style id still loads', (await codeOf(auth.listKeys('ids'))) === 'resolved');
}
{
  // S2 (new 3): queued audit entries are exactly what mutate() writes.
  await resetAuth();
  const f = join(AUTH, 'q.json');
  const entry = (over = {}, evOver = {}) => ({ repoRoot: root, auditId: 'a'.repeat(24), event: { type: 'AUTH_KEY_REMOVED', actor: null, lane: null, data: { provider: 'q', keyId: 'key_1' }, ...evOver }, ...over });
  const put = (p) => writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'q', keys: [{ id: 'key_1', value: V1 }], pendingAudit: [p] }));
  await put(entry());
  ok('S2 a well-formed queued entry loads', (await codeOf(auth.listKeys('q'))) === 'resolved');
  await put(entry({}, { actor: V1 }));
  ok('S2 a queued entry carrying a key value is invalid-schema', (await codeOf(auth.listKeys('q'))) === 'invalid-schema');
  {
    // A value with a quote or backslash must not hide behind JSON escaping.
    const Q = 'sk-synthetic-"quote\\slash-S02A';
    await writeFile(f, JSON.stringify({ schemaVersion: 1, provider: 'q', keys: [{ id: 'key_1', value: Q }], pendingAudit: [entry({}, { actor: Q })] }));
    ok('S2 a queued actor equal to a value with quote/backslash is invalid-schema', (await codeOf(auth.listKeys('q'))) === 'invalid-schema');
  }
  await put(entry({}, { type: 'SLICE_STOP' }));
  ok('S2 a queued entry of another event type is invalid-schema', (await codeOf(auth.listKeys('q'))) === 'invalid-schema');
  await put(entry({ extra: 1 }));
  ok('S2 a queued entry with extra fields is invalid-schema', (await codeOf(auth.listKeys('q'))) === 'invalid-schema');
  await put(entry({}, { data: { nested: { a: 1 } } }));
  ok('S2 a queued entry with nested data is invalid-schema', (await codeOf(auth.listKeys('q'))) === 'invalid-schema');
}
{
  // S3 (new 2): the clearing commit failing is not a write failure, and the
  // recorded event is never appended twice.
  await resetAuth();
  const r3 = await makeRoot();
  const { rename } = await import('node:fs/promises');
  let n = 0;
  const restore = setOps({ rename: async (a, b) => { if (++n === 2) throw Object.assign(new Error('synthetic'), { code: 'EIO' }); return rename(a, b); } });
  const e = await errOf(auth.addKey(r3, { provider: 'dup', value: V1 }));
  restore();
  ok('S3 the clearing commit failed: the add still succeeds', e === null, e?.code);
  ok('S3 ... the entry stays queued', (JSON.parse(await readFile(join(AUTH, 'dup.json'), 'utf8')).pendingAudit || []).length === 1);
  await auth.addKey(r3, { provider: 'dup', value: V2 });
  const added = (await events(r3)).filter((x) => x.type === 'AUTH_KEY_ADDED').map((x) => x.data.tail);
  ok('S3 the next change does not append the recorded event again', JSON.stringify(added) === JSON.stringify([V1.slice(-4), V2.slice(-4)]), JSON.stringify(added));
  ok('S3 ... and the queue is empty afterwards', JSON.parse(await readFile(join(AUTH, 'dup.json'), 'utf8')).pendingAudit === undefined);
  ok('S3 every auth event carries its auditId', (await events(r3)).filter((x) => x.type === 'AUTH_KEY_ADDED').every((x) => /^[0-9a-f]{24}$/.test(x.data.auditId || '')));
}
{
  // S4 (new 1): a dead lock is taken over only under the .steal guard.
  const { hostname } = await import('node:os');
  await resetAuth();
  const lock = join(AUTH, '.st.lock');
  const dead = await new Promise((res) => { const p = spawn(process.execPath, ['-e', '0'], { windowsHide: true }); p.on('close', () => res(p.pid)); });
  await writeFile(lock, JSON.stringify({ ownerId: 'dead', pid: dead, host: hostname() }));
  await writeFile(lock + '.steal', 'x');
  const restore = setOps({ lockWaitMs: 400 });
  ok('S4 while another takeover holds .steal, the dead lock is left alone', (await codeOf(auth.addKey(root, { provider: 'st', value: V1 }))) === 'locked' && JSON.parse(await readFile(lock, 'utf8')).ownerId === 'dead');
  await rm(lock + '.steal', { force: true });
  ok('S4 with the guard free, the dead lock is taken over', (await codeOf(auth.addKey(root, { provider: 'st', value: V1 }))) === 'resolved');
  ok('S4 no .steal or lock is left behind', (await bytes(lock + '.steal')) === null && (await bytes(lock)) === null);
  restore();
}
if (process.platform === 'win32') skip('S5 [posix] maddu/ writable by group/others is unsafe-dir', 'POSIX modes do not apply on Windows');
else {
  const { chmod } = await import('node:fs/promises');
  await resetAuth(); await auth.listProviders();
  await chmod(join(CFG, 'maddu'), 0o777);
  ok('S5 [posix] maddu/ writable by group/others is unsafe-dir', (await codeOf(auth.listProviders())) === 'unsafe-dir');
  await chmod(join(CFG, 'maddu'), 0o700);
}

await rm(CFG, { recursive: true, force: true }).catch(() => {});
await rm(root, { recursive: true, force: true }).catch(() => {});
console.log(`credential-store: ${pass} passed, ${fail} failed${notRun ? `, ${notRun} not run` : ''}`);
process.exit(fail ? 1 : 0);

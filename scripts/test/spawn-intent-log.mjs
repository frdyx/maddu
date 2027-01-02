#!/usr/bin/env node
// spawn-intent-log — S02.4 (rev-7 roadmap): a worker launch is on the spine
// BEFORE it happens, and nothing a worker prints reaches its log unredacted.
//
// WHY (S00 A2, verified at f2145ae):
//   spawnWorker spawned first and appended WORKER_SPAWNED afterwards, so a
//   crash or failed append in between left a live worker the spine never
//   heard of. Worker stdout/stderr went straight to the log file's fd, so a
//   secret a provider CLI printed was persisted raw (spine appends were
//   redacted, logs were not).
//
// WHAT IS ASSERTED (real launches; offline; temp dirs; synthetic env + secrets):
//   I1 normal launch               → WORKER_SPAWN_INTENT precedes WORKER_SPAWNED, same id, args redacted
//   I2 intent cannot be recorded   → no process starts, launch returns an error
//   I3 spawn record fails after launch → the process is stopped, the exit is recorded
//   I4 crash after intent          → projection shows 'unconfirmed', never 'running'
//   L1 secret on stdout and stderr → log holds the marker, not the secret
//   L2 secret split across writes  → redacted
//   L3 private-key block over chunks → body absent, one marker
//   L4 UTF-8 split across chunks   → intact
//   L5 fire-and-forget worker      → log redacted after the caller returns
//   I5 cleanup not confirmed       → unresolved on record (WORKER_KILL_FAILED), never 'exited'
//   I6 sink not ready              → no worker launched
//   L6 caller exits at once        → detached worker's log still written, redacted
//   L7 descendant holds the pipe   → its later output is redacted too
//   S1-S8 splitter/sink unit cases → over-long line, key/value context, key blocks, cap, unwritable log

import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KEEP = new Set(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir', 'COMSPEC', 'ComSpec', 'PATHEXT',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMDRIVE', 'SystemDrive']);
for (const k of Object.keys(process.env)) if (!KEEP.has(k)) delete process.env[k];

const __dirname = dirname(fileURLToPath(import.meta.url));
const LIB = join(__dirname, '..', '..', 'template', 'maddu', 'runtime', 'lib');
const lib = (f) => import(pathToFileURL(join(LIB, f)).href);
const { spawnWorker } = await lib('runtimes.mjs');
const spine = await lib('spine.mjs');
const { project } = await lib('projections.mjs');
let sink = null;
try { sink = await lib('log-sink.mjs'); } catch {}

let failed = 0, passed = 0;
function ok(name, cond, extra = '') {
  if (cond) { console.log(`  [PASS] ${name}${extra ? ` — ${extra}` : ''}`); passed++; }
  else { console.log(`  [FAIL] ${name}${extra ? ` — ${extra}` : ''}`); failed++; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Synthetic secrets (never real): shapes secret-scan knows.
const TOK = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const TOK2 = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
const PEM_BODY = ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', 'S02x4BODYLINEtwoqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ'];

async function makeRoot() {
  const root = await mkdtemp(join(tmpdir(), 'maddu-s024-'));
  for (const d of ['events', 'state', 'config', 'runtimes']) await mkdir(join(root, '.maddu', d), { recursive: true });
  return root;
}
async function runtime(root, script, args = []) {
  await writeFile(join(root, 'w.js'), script);
  await writeFile(join(root, '.maddu', 'runtimes', 'w.json'), JSON.stringify({ schemaVersion: 1, name: 'w', binary: 'node', args: [join(root, 'w.js'), ...args] }) + '\n');
}
async function events(root) {
  const dir = join(root, '.maddu', 'events'); const out = [];
  for (const n of (await readdir(dir)).sort()) for (const l of (await readFile(join(dir, n), 'utf8')).split('\n').filter(Boolean)) { try { out.push(JSON.parse(l)); } catch {} }
  return out;
}
async function logOf(res) { try { return await readFile(res.log, 'utf8'); } catch { return null; } }
async function waitFor(fn, ms = 10000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(100); } return null; }
function alive(pid) {
  if (!pid) return false;
  if (process.platform === 'win32') {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], { encoding: 'utf8', windowsHide: true });
    return new RegExp(`\\b${pid}\\b`).test(r.stdout || '');
  }
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function intentOrderCase() {
  const root = await makeRoot();
  await runtime(root, "process.stdout.write('hi\\n');");
  const res = await spawnWorker(root, 'w', { wait: true, task: 'n', extraArgs: [`--token=${TOK}`], cwd: root });
  const evs = await events(root);
  const iI = evs.findIndex((e) => e.type === 'WORKER_SPAWN_INTENT');
  const iS = evs.findIndex((e) => e.type === 'WORKER_SPAWNED');
  ok('I1 intent is recorded', iI >= 0);
  ok('I1 intent precedes the spawn record', iI >= 0 && iS > iI, `${iI} < ${iS}`);
  ok('I1 same worker id on both', iI >= 0 && iS >= 0 && evs[iI].data?.id === evs[iS].data?.id && evs[iS].data?.id === res.workerId);
  ok('I1 intent args redacted', iI >= 0 && !JSON.stringify(evs[iI]).includes(TOK));
  await rm(root, { recursive: true, force: true });
}

async function intentFailCase() {
  const root = await makeRoot();
  const marker = join(root, 'RAN.txt');
  await runtime(root, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');`);
  const failing = async (r, ev) => { if (ev.type === 'WORKER_SPAWN_INTENT') throw new Error('disk full (synthetic)'); return spine.append(r, ev); };
  let res = null, err = null;
  const sinkMarker = join(root, 'SINK-STARTED.txt');
  const probeSink = join(root, 'probe-sink.mjs');
  await writeFile(probeSink, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sinkMarker)}, 'x');\n`);
  try { res = await spawnWorker(root, 'w', { wait: true, task: 'n', cwd: root, deps: { append: failing, sinkPath: probeSink } }); } catch (e) { err = e; }
  await sleep(1500);
  ok('I2 intent not recorded: no process started', !existsSync(marker));
  ok('I2 intent not recorded: launch reports an error', !!(err || res?.error) && (res ? res.pid == null && res.exitCode === -1 : true), JSON.stringify(res?.error || err?.message || null));
  ok('I2 intent not recorded: the log sink never started either', !existsSync(sinkMarker));
  ok('I2 no spawn record written', !(await events(root)).some((e) => e.type === 'WORKER_SPAWNED'));
  // Control: the same probe sink DOES start when the intent is recorded.
  const ctl = await spawnWorker(root, 'w', { wait: true, task: 'n', cwd: root, deps: { sinkPath: probeSink } });
  ok('I2 control: with the intent recorded the probe sink starts', !!(await waitFor(async () => existsSync(sinkMarker), 5000)), JSON.stringify(ctl?.error || null));
  await rm(root, { recursive: true, force: true });
}

async function spawnedFailCase() {
  const root = await makeRoot();
  const pidFile = join(root, 'pid.txt');
  await runtime(root, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(()=>{}, 120000);`);
  const failing = async (r, ev) => { if (ev.type === 'WORKER_SPAWNED') throw new Error('append failed (synthetic)'); return spine.append(r, ev); };
  let res = null, err = null;
  try { res = await spawnWorker(root, 'w', { task: 'n', cwd: root, deps: { append: failing } }); } catch (e) { err = e; }
  const pid = Number(await waitFor(async () => { try { return await readFile(pidFile, 'utf8'); } catch { return null; } }, 5000)) || res?.pid;
  const gone = await waitFor(async () => !alive(pid), 8000);
  ok('I3 spawn record failed: launch reports an error', !!(err || res?.error), JSON.stringify(res?.error || err?.message || null));
  ok('I3 spawn record failed: the worker process is stopped', !!pid && !!gone, `pid ${pid}`);
  const evs = await events(root);
  const ex = evs.find((e) => e.type === 'WORKER_EXITED');
  ok('I3 spawn record failed: exit recorded with a reason', !!ex && ex.data?.exitCode === -1 && /not recorded|spawn record/i.test(ex.data?.reason || ''), JSON.stringify(ex?.data || null));
  if (pid && alive(pid)) try { process.kill(pid, 'SIGKILL'); } catch {}
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function crashAfterIntentCase() {
  const root = await makeRoot();
  await spine.append(root, { type: 'WORKER_SPAWN_INTENT', actor: null, lane: null, data: { id: 'wrk_20270102000000_abc123', runtime: 'w', command: 'node', args: [], log: 'x.log', sessionId: null } });
  const p = await project(root);
  const w = (p.workers || []).find((x) => x.id === 'wrk_20270102000000_abc123');
  ok('I4 crash after intent: worker is visible', !!w);
  ok('I4 crash after intent: status is unconfirmed, not running', w?.status === 'unconfirmed', w?.status);
  await rm(root, { recursive: true, force: true });
}

async function logCase() {
  const root = await makeRoot();
  const script = [
    "const w=(s)=>process.stdout.write(s); const e=(s)=>process.stderr.write(s);",
    "const wait=(ms)=>new Promise(r=>setTimeout(r,ms));",
    "(async()=>{",
    `  w('plain ${TOK}\\n');`,
    `  e('stderr ${TOK2}\\n');`,
    `  w('split ${TOK.slice(0, 12)}'); await wait(150); w('${TOK.slice(12)} end\\n');`,
    `  w('-----BEGIN PRIVATE KEY-----\\n${PEM_BODY[0]}\\n'); await wait(150); w('${PEM_BODY[1]}\\n-----END PRIVATE KEY-----\\nafter key\\n');`,
    "  const b=Buffer.from('utf8 åäö ✓\\n'); process.stdout.write(b.subarray(0,7)); await wait(150); process.stdout.write(b.subarray(7));",
    "})();",
  ].join('\n');
  await runtime(root, script);
  const res = await spawnWorker(root, 'w', { wait: true, task: 'n', cwd: root });
  // Read at once: wait mode must return only after the sink has flushed.
  const log = (await logOf(res)) || '';
  ok('L0 wait mode: log complete when spawnWorker returns', log.includes('utf8 åäö ✓'), String(log.length));
  ok('L1 stdout secret not in the log', !log.includes(TOK) && /plain \[REDACTED/.test(log), log.split('\n')[0]);
  ok('L1 stderr secret not in the log', !log.includes(TOK2) && /stderr \[REDACTED/.test(log));
  ok('L2 secret split across writes: redacted', !log.includes(TOK.slice(0, 12) + TOK.slice(12)) && !log.includes(TOK.slice(12)) && /split \[REDACTED/.test(log));
  ok('L3 private-key body absent', !log.includes(PEM_BODY[0]) && !log.includes(PEM_BODY[1]) && log.includes('[REDACTED:private-key-block]'));
  ok('L3 text after the key kept', log.includes('after key'));
  ok('L4 UTF-8 split across chunks intact', log.includes('utf8 åäö ✓'));
  await rm(root, { recursive: true, force: true });
}

async function detachedLogCase() {
  const root = await makeRoot();
  await runtime(root, `setTimeout(()=>{ process.stdout.write('late ${TOK}\\n'); }, 800);`);
  const res = await spawnWorker(root, 'w', { task: 'n', cwd: root });
  ok('L5 fire-and-forget: returns before the worker writes', res && !res.error);
  const log = await waitFor(async () => { const l = await logOf(res); return l && l.includes('late') ? l : null; }, 10000);
  ok('L5 fire-and-forget: log written and redacted', !!log && !log.includes(TOK) && /late \[REDACTED/.test(log), (log || '').slice(0, 80));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function cleanupUnconfirmedCase() {
  const root = await makeRoot();
  const pidFile = join(root, 'pid.txt');
  await runtime(root, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(()=>{}, 120000);`);
  const failing = async (r, ev) => { if (ev.type === 'WORKER_SPAWNED') throw new Error('append failed (synthetic)'); return spine.append(r, ev); };
  const res = await spawnWorker(root, 'w', { task: 'n', cwd: root, deps: { append: failing, stopTree: async () => ({ status: 'refused', code: 'synthetic-refusal' }) } });
  const evs = await events(root);
  ok('I5 cleanup not confirmed: result says unresolved', res?.unresolved === true && /NOT confirmed/.test(res?.error || ''), res?.error);
  ok('I5 cleanup not confirmed: no WORKER_EXITED written', !evs.some((e) => e.type === 'WORKER_EXITED'));
  const kf = evs.find((e) => e.type === 'WORKER_KILL_FAILED');
  ok('I5 cleanup not confirmed: WORKER_KILL_FAILED unresolved', kf?.data?.unresolved === true && kf?.data?.code === 'synthetic-refusal', JSON.stringify(kf?.data || null));
  const w = ((await project(root)).workers || []).find((x) => x.id === res.workerId);
  ok('I5 projection: still unconfirmed with unresolved processes', w?.status === 'unconfirmed' && w?.killFailed?.unresolved === true, JSON.stringify({ s: w?.status, k: w?.killFailed }));
  const pid = Number(await readFile(pidFile, 'utf8').catch(() => 0)) || res.pid;
  if (pid && alive(pid)) { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }); else try { process.kill(pid, 'SIGKILL'); } catch {} }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function sinkNotReadyCase() {
  const root = await makeRoot();
  const marker = join(root, 'RAN.txt');
  await runtime(root, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x');`);
  const bad = join(root, 'bad-sink.mjs');
  await writeFile(bad, 'process.exit(3);\n');
  const res = await spawnWorker(root, 'w', { wait: true, task: 'n', cwd: root, deps: { sinkPath: bad } });
  await sleep(1000);
  ok('I6 sink not ready: worker not launched', !existsSync(marker) && res?.pid == null);
  ok('I6 sink not ready: reported', /log sink did not become ready/.test(res?.error || ''), res?.error);
  await rm(root, { recursive: true, force: true });
}

async function callerExitsCase() {
  const root = await makeRoot();
  await runtime(root, `setTimeout(()=>{ process.stdout.write('after caller ${TOK}\\n'); }, 1500);`);
  const launcher = join(root, 'launch.mjs');
  await writeFile(launcher, `const m = await import(${JSON.stringify(pathToFileURL(join(LIB, 'runtimes.mjs')).href)});
const r = await m.spawnWorker(${JSON.stringify(root)}, 'w', { task: 'n', cwd: ${JSON.stringify(root)} });
process.stdout.write(JSON.stringify(r)); process.exit(0);\n`);
  const r = spawnSync(process.execPath, [launcher], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  let res = null; try { res = JSON.parse(r.stdout); } catch {}
  ok('L6 caller exits at once: launch succeeded', !!res && !res.error, (r.stdout || r.stderr || '').slice(0, 120));
  const log = res && await waitFor(async () => { const l = await logOf(res); return l && l.includes('after caller') ? l : null; }, 10000);
  ok('L6 caller exits at once: log still written, redacted', !!log && !log.includes(TOK) && /after caller \[REDACTED/.test(log), (log || '').slice(0, 80));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function descendantCase() {
  const root = await makeRoot();
  await writeFile(join(root, 'gc.js'), `setTimeout(()=>{ process.stdout.write('grandchild ${TOK2}\\n'); }, 1200);\n`);
  await runtime(root, `require('child_process').spawn(process.execPath, [${JSON.stringify(join(root, 'gc.js'))}], { stdio: ['ignore', 'inherit', 'inherit'], detached: true }).unref(); process.stdout.write('parent done\\n');`);
  const res = await spawnWorker(root, 'w', { task: 'n', cwd: root });
  const log = await waitFor(async () => { const l = await logOf(res); return l && l.includes('grandchild') ? l : null; }, 10000);
  ok('L7 descendant holding the pipe: its output redacted', !!log && !log.includes(TOK2) && /grandchild \[REDACTED/.test(log) && log.includes('parent done'), (log || '').slice(0, 120));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

function splitterCases() {
  ok('S0 log-sink module exists', !!sink && typeof sink.createRedactingSplitter === 'function');
  if (!sink) return;
  // lineGuard only matters to the pre-a1ce515+1 cut design (kept so the
  // reviewer's exact input reproduces on the old code); it is ignored now.
  const mkS = () => sink.createRedactingSplitter({ lineMax: 2000, lineGuard: 100 });
  let sp = mkS();
  let out = sp.feed('x'.repeat(1950) + ' password: ') + sp.feed('example-secret-value\nnext line\n') + sp.end();
  ok('S1a line under the limit: key and value redacted together', !out.includes('example-secret-value') && /password: \[REDACTED/.test(out) && out.includes('next line'), out.slice(-60));
  sp = mkS();
  out = sp.feed('x'.repeat(1995) + ' password: ') + sp.feed('example-secret-value\nnext line\n') + sp.end();
  ok('S1 over-long line: discarded whole, value not written', !out.includes('example-secret-value') && !out.includes('xxxx') && out.includes('characters discarded') && out.includes('next line'), out.slice(-120));
  sp = mkS();
  out = sp.feed('y'.repeat(1940) + ' ' + TOK + ' more') + sp.feed(' and more' + 'w'.repeat(100)) + sp.feed('\n') + sp.end();
  ok('S1b over-long line: token not written, not even a prefix', !out.includes(TOK.slice(0, 8)) && out.includes('characters discarded'), out.slice(-80));
  sp = mkS();
  out = sp.feed('x'.repeat(1888) + ' -----BEGIN PRIVATE KEY-----' + 'x'.repeat(200)) + sp.feed('\n' + PEM_BODY[0] + '\n-----END PRIVATE KEY-----\nshown\n') + sp.end();
  ok('S1f key BEGIN at the old cut point: body still suppressed', !out.includes(PEM_BODY[0]) && out.includes('shown'), out.slice(-80));
  sp = mkS();
  out = sp.feed('u'.repeat(1890) + ' https://alice:s3cretPassw0rdXYZ@') + sp.feed('host.example/path' + 'v'.repeat(200) + '\nok\n') + sp.end();
  ok('S1g URL userinfo at the old cut point: password not written', !out.includes('s3cretPassw0rdXYZ') && out.includes('ok'), out.slice(-60));
  sp = mkS();
  out = sp.feed('q'.repeat(2100) + ' -----BEGIN PRIV') + sp.feed('ATE KEY-----\n' + PEM_BODY[1] + '\n-----END PRIVATE KEY-----\nafter\n') + sp.end();
  ok('S1h key BEGIN straddling two chunks in a discarded line: body suppressed', !out.includes(PEM_BODY[1]) && out.includes('after'), out.slice(-60));
  sp = mkS();
  out = sp.feed('x'.repeat(2000) + 'y\nnext\n') + sp.end();
  ok('S1i complete over-long line in one chunk: discarded whole', !out.includes('xxxx') && out.includes('characters discarded') && out.includes('next'), out.slice(0, 80));
  sp = mkS();
  out = sp.feed('p'.repeat(2050) + '-----BEGIN ' + 'A'.repeat(70)) + sp.feed(' PRIVATE KEY-----\n' + PEM_BODY[0] + '\n-----END ' + 'A'.repeat(70) + ' PRIVATE KEY-----\nvisible2\n') + sp.end();
  const S1j = out;
  sp = mkS();
  out = sp.feed('p'.repeat(2050) + '-----BEGIN ' + 'A'.repeat(4080) + ' PRIVATE') + sp.feed(' KEY-----\n' + PEM_BODY[1] + '\n-----END PRIVATE KEY-----\nvisible3\n') + sp.end();
  ok('S1k reviewer input: 4080-char label split across chunks: body suppressed', !out.includes(PEM_BODY[1]) && out.includes('visible3'), out.slice(-60));
  sp = mkS();
  out = sp.feed('r'.repeat(2050) + ' -----BEGIN PRIVATE KEY----- x -----END PRIVATE KEY----- y') + sp.feed(' more\nplain after\n') + sp.end();
  ok('S1l discarded line that opens and closes a block: state closed after it', out.includes('plain after'), out.slice(-40));
  out = S1j;
  ok('S1j long key label straddling chunks in a discarded line: body suppressed', !out.includes(PEM_BODY[0]) && out.includes('visible2'), out.slice(-60));
  sp = mkS();
  out = sp.feed('z'.repeat(2500) + ' -----BEGIN PRIVATE KEY-----') + sp.feed('\n' + PEM_BODY[0] + '\n-----END PRIVATE KEY-----\nvisible\n') + sp.end();
  ok('S1c key BEGIN inside the discarded part: body still suppressed', !out.includes(PEM_BODY[0]) && out.includes('visible'), out.slice(-80));
  sp = sink.createRedactingSplitter();
  out = sp.feed(`-----BEGIN PRIVATE KEY-----\n${PEM_BODY[0]}\n-----END PRIVATE KEY----- then -----BEGIN EC PRIVATE KEY-----\n${PEM_BODY[1]}\n-----END EC PRIVATE KEY-----\ntail\n`) + sp.end();
  ok('S1d second key block starting on the END line: body suppressed', !out.includes(PEM_BODY[0]) && !out.includes(PEM_BODY[1]) && out.includes('tail') && (out.match(/private-key-block/g) || []).length === 2, out);
  sp = sink.createRedactingSplitter();
  out = sp.feed(`pre -----BEGIN PRIVATE KEY-----${PEM_BODY[0]}-----END PRIVATE KEY----- post ${TOK}\n`) + sp.end();
  ok('S1e whole block mid-line: body gone, text around kept and redacted', !out.includes(PEM_BODY[0]) && out.startsWith('pre ') && out.includes(' post ') && !out.includes(TOK), out);
  const sp2 = sink.createRedactingSplitter();
  const o2 = sp2.feed(`-----BEGIN RSA PRIVATE KEY-----\n${PEM_BODY[0]}\n`) + sp2.end();
  ok('S2 unterminated key block dropped to end of stream', !o2.includes(PEM_BODY[0]) && o2.includes('[REDACTED:private-key-block]'));
  const sp3 = sink.createRedactingSplitter();
  const o3 = sp3.feed(`no newline at end ${TOK}`) + sp3.end();
  ok('S3 last line without newline redacted', !o3.includes(TOK) && o3.includes('no newline at end'));
}

async function capCase() {
  if (!sink) return;
  const root = await makeRoot();
  const logPath = join(root, 'cap.log');
  const r = spawnSync(process.execPath, [join(LIB, 'log-sink.mjs'), logPath, '1000'], { input: 'y'.repeat(50) + '\n' + ('z'.repeat(99) + '\n').repeat(200), windowsHide: true });
  const log = await readFile(logPath, 'utf8').catch(() => '');
  ok('S4 cap: sink drains everything and exits 0', r.status === 0, String(r.status));
  ok('S4 cap: log bounded with one marker', log.length < 1200 && (log.match(/log capped/g) || []).length === 1, String(log.length));
  ok('S4 cap: no partial line before the marker', log.split('\n').filter(Boolean).every((l) => /^(y{50}|z{99}|\[maddu: log capped.*)$/.test(l)));
  const dirAsLog = join(root, 'a-dir'); await mkdir(dirAsLog);
  const r2 = spawnSync(process.execPath, [join(LIB, 'log-sink.mjs'), dirAsLog], { input: 'x\n', encoding: 'utf8', windowsHide: true });
  ok('S5 unwritable log: sink never reports ready, exits non-zero', r2.status !== 0 && !String(r2.stdout).includes('ready'), String(r2.status));
  await rm(root, { recursive: true, force: true });
}

console.log(`spawn-intent-log (S02.4) on ${process.platform}`);
await intentOrderCase();
await intentFailCase();
await spawnedFailCase();
await crashAfterIntentCase();
await cleanupUnconfirmedCase();
await sinkNotReadyCase();
await callerExitsCase();
await descendantCase();
await logCase();
await detachedLogCase();
splitterCases();
await capCase();
console.log('');
console.log(`spawn-intent-log: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

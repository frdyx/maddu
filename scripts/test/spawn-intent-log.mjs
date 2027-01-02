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
//   S1-S4 splitter unit cases      → long line flush keeps a token whole; cap; end of stream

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
  try { res = await spawnWorker(root, 'w', { wait: true, task: 'n', cwd: root, deps: { append: failing } }); } catch (e) { err = e; }
  await sleep(1500);
  ok('I2 intent not recorded: no process started', !existsSync(marker));
  ok('I2 intent not recorded: launch reports an error', !!(err || res?.error) && (res ? res.pid == null && res.exitCode === -1 : true), JSON.stringify(res?.error || err?.message || null));
  ok('I2 no spawn record written', !(await events(root)).some((e) => e.type === 'WORKER_SPAWNED'));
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
  const log = await waitFor(async () => { const l = await logOf(res); return l && l.includes('utf8') ? l : null; }, 8000) || (await logOf(res)) || '';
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

function splitterCases() {
  ok('S0 log-sink module exists', !!sink && typeof sink.createRedactingSplitter === 'function');
  if (!sink) return;
  const sp = sink.createRedactingSplitter();
  const filler = 'x'.repeat(sink.LINE_FLUSH - 10);
  let out = sp.feed(filler + ' ' + TOK.slice(0, 20));
  out += sp.feed(TOK.slice(20) + ' tail');
  out += sp.end();
  ok('S1 long line flushed early keeps a token whole', !out.includes(TOK) && !out.includes(TOK.slice(0, 20)) && out.includes('[REDACTED'), out.slice(-60));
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
  await rm(root, { recursive: true, force: true });
}

console.log(`spawn-intent-log (S02.4) on ${process.platform}`);
await intentOrderCase();
await intentFailCase();
await spawnedFailCase();
await crashAfterIntentCase();
await logCase();
await detachedLogCase();
splitterCases();
await capCase();
console.log('');
console.log(`spawn-intent-log: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

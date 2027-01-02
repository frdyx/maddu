#!/usr/bin/env node
// worker-kill — `maddu worker kill` stops the process tree, proves it, and never
// touches a process it cannot identify.
//
// Real processes throughout: a worker is a node script that starts a child,
// which starts a grandchild. An unrelated bystander must survive every case.
//
// Exit codes: 0 = OK, 1 = assertion failed, 2 = harness error.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticEnv } from './_hermetic-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const CLI = join(ROOT, 'bin', 'maddu.mjs');
const lib = (n) => import(pathToFileURL(join(ROOT, 'template', 'maddu', 'runtime', 'lib', n)).href);
const spine = await lib('spine.mjs');
const { project } = await lib('projections.mjs');
const { spawnWorker } = await lib('runtimes.mjs');
const { stopTree, listProcesses } = await lib('process-tree.mjs');
const { killWorker } = await lib('worker-kill.mjs');
const { routeWorkers } = await lib('bridge-routes-work.mjs');

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra ? ` - ${extra}` : ''}`);
  if (cond) passed++; else failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strays = new Set();

const repo = await mkdtemp(join(tmpdir(), 'maddu-worker-kill-'));
await mkdir(join(repo, '.maddu', 'events'), { recursive: true });
await mkdir(join(repo, '.maddu', 'runtimes'), { recursive: true });

// depth 2 → worker, child, grandchild. Each appends its pid to argv[3].
await writeFile(join(repo, 'tree.mjs'), `
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
const depth = Number(process.argv[2]);
appendFileSync(process.argv[3], process.pid + '\\n');
if (depth > 0) spawn(process.execPath, [process.argv[1], String(depth - 1), process.argv[3]], { stdio: 'ignore' });
setTimeout(() => {}, 120000);
`);
await writeFile(join(repo, '.maddu', 'runtimes', 'tree.json'),
  JSON.stringify({ schemaVersion: 1, name: 'tree', binary: 'node', args: ['tree.mjs', '2'] }));

let seq = 0;
async function startTree(opts = {}) {
  const file = `pids-${++seq}`;
  const started = spawnWorker(repo, 'tree', { cwd: repo, extraArgs: [file], ...opts });
  let pids = [];
  for (let i = 0; i < 150 && pids.length < 3; i++) {
    await sleep(100);
    try { pids = (await readFile(join(repo, file), 'utf8')).trim().split('\n').map(Number); } catch {}
  }
  pids.forEach((p) => strays.add(p));
  if (pids.length !== 3) throw new Error(`tree did not start: ${pids}`);
  const ev = (await events('WORKER_SPAWNED')).pop();
  return { started, pids, id: ev.data.id, ev };
}
const events = async (type) => (await spine.readAll(repo)).filter((e) => !type || e.type === type);
const worker = async (id) => (await project(repo)).workers.find((w) => w.id === id);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
// A killed process can linger as a zombie until its new parent reaps it, and
// kill(pid, 0) still succeeds on one: allow that a moment.
async function allGone(pids) {
  for (let i = 0; i < 20 && pids.some(alive); i++) await sleep(100);
  return !pids.some(alive);
}
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: 'utf8', env: hermeticEnv() });
const typesFor = async (id) => (await events()).filter((e) => e.data?.id === id).map((e) => e.type);
const post = async (path) => {
  const cap = {};
  const res = { writeHead(s) { cap.status = s; }, end(b) { cap.body = JSON.parse(b); } };
  const req = { method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from('{}'); } };
  await routeWorkers({ req, res, path, url: new URL(`http://127.0.0.1${path}`), repoRoot: repo });
  return cap;
};

const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });

try {
  // ── the button works: CLI, whole tree, confirmed ──
  {
    const t = await startTree();
    ok('fixture: worker, child and grandchild are running', t.pids.every(alive), t.pids.join(','));
    const r = cli('worker', 'kill', t.id, '--reason', 'test');
    ok('cli: exits 0 and says killed', r.status === 0 && /killed/.test(r.stdout), (r.stdout + r.stderr).trim());
    ok('cli: every process in the tree is gone', await allGone(t.pids), t.pids.filter(alive).join(','));
    ok('spine: request is written before the outcome',
      (await typesFor(t.id)).join() === 'WORKER_SPAWN_INTENT,WORKER_SPAWNED,WORKER_KILL_REQUESTED,WORKER_KILLED', (await typesFor(t.id)).join());
    const k = (await events('WORKER_KILLED')).pop();
    ok('spine: the kill is confirmed and keeps the reason', k.data.confirmed === true && k.data.reason === 'test' && k.data.processes >= 3, JSON.stringify(k.data));
    ok('projection: status is killed', (await worker(t.id)).status === 'killed');

    const again = cli('worker', 'kill', t.id);
    ok('second kill: exit 0, already ended', again.status === 0 && /already ended/.test(again.stdout), (again.stdout + again.stderr).trim());
    ok('second kill: the worker is still recorded as killed', (await worker(t.id)).status === 'killed');
  }

  // ── wait mode: not its own process group on POSIX, and the parent reports an
  //    exit as well ──  through the bridge
  {
    const t = await startTree({ wait: true });
    const r = await post(`/bridge/workers/${t.id}/kill`);
    ok('bridge: 200 and stopped', r.status === 200 && r.body.status === 'stopped', JSON.stringify(r.body));
    ok('bridge: every process in the tree is gone', await allGone(t.pids), t.pids.filter(alive).join(','));
    await t.started;
    ok('wait mode: the parent also recorded an exit', (await typesFor(t.id)).includes('WORKER_EXITED'));
    ok('wait mode: the exit does not overwrite the kill', (await worker(t.id)).status === 'killed');
  }

  // ── never the wrong process ──
  const claim = async (id, data) => spine.append(repo, {
    type: spine.EVENT_TYPES.WORKER_SPAWNED, actor: null, lane: null, data: { id, pid: bystander.pid, ...data },
  });
  const here = { host: hostname(), platform: process.platform, group: true, start: 'boot:1' };
  const now = Date.now();
  for (const [name, code, proc] of [
    ['a self-registered pid', 'not-launched-by-maddu', undefined],
    ['a pid reused after our worker ended', 'different-process', { ...here, launchedFrom: now - 3600e3, launchedTo: now - 3599e3 }],
    ['a worker on another machine', 'other-machine', { ...here, host: 'elsewhere', launchedFrom: now, launchedTo: now }],
  ]) {
    const id = `wrk_${code.replace(/-/g, '_')}`;
    await claim(id, { proc });
    const r = cli('worker', 'kill', id);
    ok(`${name}: refused with exit 3`, r.status === 3 && /not stopped/.test(r.stderr), r.stderr.trim().slice(0, 160));
    ok(`${name}: the process survives`, alive(bystander.pid));
    ok(`${name}: recorded as failed, never as killed`,
      (await events('WORKER_KILL_FAILED')).pop().data.code === code && !(await typesFor(id)).includes('WORKER_KILLED'));
    const w = await worker(id);
    ok(`${name}: stays visible as running, with the failure`, w.status === 'running' && w.killFailed?.code === code);
  }
  ok('bridge: a refusal is 409 and says the process was not stopped',
    await post('/bridge/workers/wrk_different_process/kill').then((r) => r.status === 409 && /^process not stopped/.test(r.body.error)));

  const self = (await listProcesses())?.get(process.pid);
  ok('listing includes this process', !!self);
  {
    const sent = [];
    const proc = { ...here, launchedFrom: self.order, launchedTo: self.order, start: self.key };
    const r = await stopTree(process.pid, proc, { signal: (p) => sent.push(p) });
    ok('a kill from inside the worker is refused, nothing signalled', r.code === 'would-stop-itself' && !sent.length, r.code);
    const blind = await stopTree(process.pid, proc, { list: async () => null, signal: (p) => sent.push(p) });
    ok('no process listing: refused, nothing signalled', blind.status === 'refused' && blind.code === 'cannot-list-processes' && !sent.length);
  }

  // ── a signal that does nothing must not be reported as a kill ──
  {
    const t = await startTree();
    const r = await killWorker(repo, t.id, { stop: (pid, proc) => stopTree(pid, proc, { signal: () => {}, deadlineMs: 300 }) });
    ok('ineffective signal: failed, still-running', r.status === 'failed' && r.code === 'still-running', JSON.stringify(r));
    ok('ineffective signal: no WORKER_KILLED', !(await typesFor(t.id)).includes('WORKER_KILLED'));
    ok('ineffective signal: worker list shows the failure', /kill failed/.test(cli('worker', 'list').stdout));

    // Dismissal hides it; a later heartbeat brings the warning back.
    ok('dismiss: exit 0, says not stopped', /process not stopped/.test(cli('worker', 'dismiss', t.id).stdout));
    ok('dismiss: the tree is still running', t.pids.every(alive));
    ok('heartbeat after a dismissal is accepted', cli('worker', 'heartbeat', t.id).status === 0);
    ok('heartbeat after a dismissal is shown', /still sending heartbeats/.test(cli('worker', 'show', t.id).stdout));
    ok('a dismissed worker can still be killed', cli('worker', 'kill', t.id).status === 0 && await allGone(t.pids));
    ok('and is then recorded as killed', (await worker(t.id)).status === 'killed');
  }

  // ── a record from before 1.24.0 proved nothing about the process ──
  {
    await claim('wrk_old', {});
    await spine.append(repo, { type: 'WORKER_KILLED', actor: null, lane: null, data: { id: 'wrk_old', reason: null } });
    ok('old WORKER_KILLED reads as dismissed', (await worker('wrk_old')).status === 'dismissed');
  }

  // ── what a failed kill leaves behind stays visible ──
  {
    const survivor = async () => ({ status: 'failed', code: 'still-running', detail: 'Still running: 4242.', remaining: [4242] });
    const put = (type, id, data = {}) => spine.append(repo, { type, actor: null, lane: null, data: { id, ...data } });
    await claim('wrk_partial', {});
    await killWorker(repo, 'wrk_partial', { stop: survivor });
    await killWorker(repo, 'wrk_partial', { stop: async () => ({ status: 'refused', code: 'cannot-list-processes', detail: 'x' }) });
    ok('a refused retry does not replace the failure', (await worker('wrk_partial')).killFailed?.code === 'still-running');
    await put('WORKER_EXITED', 'wrk_partial', { exitCode: 1 });
    let w = await worker('wrk_partial');
    ok('main process exits after a partial kill: the failure stays', w.status === 'exited' && w.killFailed?.code === 'still-running', JSON.stringify(w.killFailed));
    await killWorker(repo, 'wrk_partial', { stop: async () => ({ status: 'ended' }) });
    w = await worker('wrk_partial');
    ok('a second kill that finds no main process keeps it too', w.killFailed?.code === 'still-running', JSON.stringify(w.killFailed));

    await claim('wrk_refused', {});
    await killWorker(repo, 'wrk_refused', { stop: async () => ({ status: 'refused', code: 'different-process', detail: 'x' }) });
    await put('WORKER_EXITED', 'wrk_refused', { exitCode: 0 });
    ok('an exit does settle a plain refusal', !(await worker('wrk_refused')).killFailed);

    await claim('wrk_late', {});
    await put('WORKER_DISMISSED', 'wrk_late', { reason: null, processGone: false });
    await put('WORKER_EXITED', 'wrk_late', { exitCode: 0 });
    ok('cli: a heartbeat after dismissal and exit is accepted', cli('worker', 'heartbeat', 'wrk_late').status === 0);
    ok('bridge: and so is one there', (await post('/bridge/workers/wrk_late/heartbeat')).status === 200);
    ok('and it is shown', !!(await worker('wrk_late')).lateHeartbeatAt);
    await claim('wrk_plain_exit', {});
    await put('WORKER_EXITED', 'wrk_plain_exit', { exitCode: 0 });
    ok('a heartbeat after an ordinary exit is still refused', cli('worker', 'heartbeat', 'wrk_plain_exit').status === 3);
  }

  // ── the cockpit says when a kill was not recorded ──
  {
    const src = await readFile(join(ROOT, 'template', 'maddu', 'cockpit', 'cockpit-command-bar.js'), 'latin1');
    const from = src.indexOf("case 'kill': {");
    const body = src.slice(src.indexOf('{', from) + 1, src.indexOf("case 'dismiss'", from)).trimEnd().slice(0, -1);
    const toast = async (reply) => {
      const out = [];
      await new (Object.getPrototypeOf(async () => {}).constructor)('cmd', 'sess', 'postJson', 'showToast', body)(
        { rest: 'wrk_1' }, null, async () => reply, (...a) => out.push(a));
      return out[0];
    };
    ok('cockpit: a recorded kill is ok', (await toast({ status: 'stopped' })).join() === 'killed wrk_1,ok');
    const [text, tone] = await toast({ status: 'stopped', unrecorded: true });
    ok('cockpit: an unrecorded kill is a warning that says so', tone === 'warn' && /killed wrk_1/.test(text) && /not.*recorded/.test(text), `${tone}: ${text}`);
  }

  // ── tree membership and signalling, on synthetic listings ──
  if (process.platform === 'win32' || process.platform === 'linux') {
    const win = process.platform === 'win32';
    const e = (pid, ppid, order, pgid = 9) => [pid, { pid, ppid, pgid, key: `k${pid}.${order}`, order }];
    const proc = { host: hostname(), platform: process.platform, group: false, launchedFrom: 1000, launchedTo: 1000, start: 'k100.1000' };
    // The synthetic pids may exist for real on this machine: never ask the OS.
    const gone = () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); };
    const denied = () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
    const later = () => Date.now() + 60000; // certainly after any signal we sent
    // `list(n, table)` may replace the nth listing (from 1); undefined keeps it.
    const simulate = async (table, { onKill = () => {}, onStop = () => {}, list = () => undefined, group = false, probe = gone } = {}) => {
      const killed = [];
      let n = 0;
      const r = await stopTree(100, { ...proc, group }, {
        list: async () => { const l = list(++n, table); return l === undefined ? new Map(table) : l; },
        signal: (p, s) => {
          if (s === 'SIGSTOP') return onStop(p, table);
          killed.push(p); table.delete(p); onKill(p, table);
        },
        probe,
        deadlineMs: 1200,
      });
      return { r, killed, sum: `${r.status}/${r.code || '-'} killed ${killed.join()}` };
    };
    const a = await simulate(new Map([e(100, 1, 1000), e(101, 100, 2000), e(102, 101, 3000), e(103, 100, 500), e(104, 1, 2000)]));
    ok('tree: descendants only; not an older process with a stale parent pid, not a stranger',
      a.r.status === 'stopped' && a.killed.sort().join() === '100,101,102', a.sum);
    // Windows cannot freeze, so there a child can still appear at the kill itself.
    const appear = (p, t) => { if (p === 100) t.set(...e(105, 100, 4000)); };
    const b = await simulate(new Map([e(100, 1, 1000)]), win ? { onKill: appear } : { onStop: appear });
    ok('tree: a child that appears during the kill is stopped too', b.r.status === 'stopped' && b.killed.join() === '100,105', b.sum);
    const c = await simulate(new Map([e(100, 1, 1000)]), { onKill: (p, t) => { if (p === 100) { t.set(...e(100, 1, later())); t.set(...e(106, 100, later() + 500)); } } });
    ok('tree: a pid reused during the kill is left alone, and so are its children', c.r.status === 'stopped' && c.killed.join() === '100', c.sum);
    const d = await simulate(new Map([e(100, 1, 1000)]), { onKill: (p, t) => { if (p === 100) t.set(...e(105, 100, later())); } });
    ok('tree: a process whose parent pid was ours but may have been reused is not signalled, and the kill is not confirmed',
      d.r.status === 'failed' && d.r.code === 'cannot-confirm' && d.killed.join() === '100' && d.r.remaining?.join() === '105', d.sum);

    {
      // Uncertain in one listing, unreadable in every later one.
      let seen = 0;
      const u = await simulate(new Map([e(100, 1, 1000)]), {
        onKill: (p, t) => { if (p === 100) t.set(...e(105, 100, later())); },
        list: (n, t) => (t.has(105) && ++seen > 1 ? new Map([...t, [105, { pid: 105, key: null }]]) : undefined),
      });
      ok('tree: an uncertain process that becomes unreadable still blocks confirmation',
        u.r.code === 'cannot-confirm' && u.killed.join() === '100' && u.r.remaining?.join() === '105', u.sum);
    }
    if (!win) {
      let seen = 0;
      const o = await simulate(new Map([e(100, 1, 1000)]), {
        onKill: (p, t) => { if (p === 100) t.set(...e(105, 100, later())); },
        list: (n, t) => { if (t.has(105) && ++seen > 1) t.set(105, { ...t.get(105), ppid: 1 }); return undefined; },
      });
      ok('tree: so does one that is reparented', o.r.code === 'cannot-confirm' && o.killed.join() === '100', o.sum);
      const h0 = await simulate(new Map([e(1, 0, 1)]), { probe: denied });
      ok('worker hidden from the listing: refused, not "already ended"', h0.r.status === 'refused' && !h0.killed.length, h0.sum);
      const h1 = await simulate(new Map([e(100, 1, 1000)]), { probe: denied });
      ok('worker hidden during the kill: not confirmed', h1.r.code === 'cannot-confirm', h1.sum);
      const g = await simulate(new Map([e(100, 1, 1000, 100), e(107, 1, 2000, 100)]), { group: true });
      ok('group: a reparented member of the worker\'s group is stopped', g.r.status === 'stopped' && g.killed.sort().join() === '100,107', g.sum);
      const h = await simulate(new Map([e(100, 1, 1000, 100)]), { group: true, onKill: (p, t) => { if (p === 100) { t.set(...e(100, 1, later(), 100)); t.set(...e(108, 1, later(), 100)); } } });
      ok('group: a group id reused by strangers is left alone', h.r.status === 'stopped' && h.killed.join() === '100', h.sum);
      const i = await simulate(new Map([e(100, 1, 1000, 100)]), { group: true, onKill: (p, t) => { if (p === 100) t.set(...e(109, 1, later(), 100)); } });
      ok('group: a newcomer after every known member is gone is not signalled, and the kill is not confirmed',
        i.r.code === 'cannot-confirm' && i.killed.join() === '100', i.sum);
      const f = await simulate(new Map([e(100, 1, 1000)]), { list: (n) => (n === 2 ? null : undefined) });
      ok('listing fails after the freeze: killed only after a fresh look', f.r.status === 'stopped' && f.killed.join() === '100', f.sum);
      const only = await simulate(new Map([e(100, 1, 1000)]), { list: (n) => (n >= 2 ? null : undefined) });
      ok('listing never returns after the freeze: no kill signal, not confirmed', only.r.code === 'cannot-confirm' && !only.killed.length, only.sum);
    }

    // The first kill signal does nothing here, so the pid is still listed when
    // the listing starts to fail; by then it could belong to anyone.
    {
      const table = new Map([e(100, 1, 1000)]);
      let n = 0, sent = 0;
      const failFrom = win ? 2 : 3;
      const r = await stopTree(100, proc, {
        list: async () => (++n >= failFrom ? null : new Map(table)),
        signal: (p, s) => { if (s === 'SIGKILL') sent++; }, probe: gone, deadlineMs: 800,
      });
      ok('no second signal without a fresh listing', sent === 1 && r.code === 'cannot-confirm', `${sent} signals, ${r.code}`);
    }

    const unreadable = (t) => new Map([...t, [100, { pid: 100, key: null }]]);
    const u0 = await simulate(new Map([e(100, 1, 1000)]), { list: (n, t) => unreadable(t) });
    ok('worker unreadable from the start: refused, not "already ended"', u0.r.status === 'refused' && !u0.killed.length, u0.sum);
    const u1 = await simulate(new Map([e(100, 1, 1000)]), { list: (n, t) => (n >= 2 ? unreadable(t) : undefined) });
    ok('worker unreadable during the kill: not confirmed', u1.r.status === 'failed' && u1.r.code === 'cannot-confirm', u1.sum);
  }

  // ── /proc: gone is not the same as unreadable ──
  if (process.platform === 'linux') {
    const real = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8');
    const failing = (code) => listProcesses((pid) => {
      if (pid === bystander.pid) throw Object.assign(new Error(code), { code });
      return real(pid);
    });
    ok('listing: a process that vanished is absent', !(await failing('ENOENT')).has(bystander.pid) && !(await failing('ESRCH')).has(bystander.pid));
    ok('listing: a process that could not be read is present without an identity', (await failing('EACCES')).get(bystander.pid)?.key === null);
    ok('listing: so is one whose entry does not parse',
      (await listProcesses((pid) => (pid === bystander.pid ? '' : real(pid)))).get(bystander.pid)?.key === null);
  }

  ok('the bystander survived everything', alive(bystander.pid));
} catch (err) {
  console.error(err);
  failed++;
} finally {
  bystander.kill();
  for (const p of strays) { try { process.kill(p, 'SIGKILL'); } catch {} }
  await sleep(200);
  await rm(repo, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

console.log(`worker-kill: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

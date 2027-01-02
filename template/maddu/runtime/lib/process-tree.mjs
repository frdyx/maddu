// process-tree.mjs — identify a process we launched, and stop it with its
// descendants. Used by worker-kill.mjs.
//
// THE HAZARD IS KILLING THE WRONG PROCESS. A pid on the spine may be days old,
// from before a reboot, from another machine (synced spines), or reused. So:
//   - captureProc() records, at launch, enough to recognise the process later;
//   - stopTree() signals nothing until the live process matches that record;
//   - every descendant is tracked by (pid, start time), never by pid alone.
//
// IDENTITY. Linux: boot id + start ticks, read at launch, compared exactly.
// Elsewhere: the OS creation time must fall inside the wall-clock window in
// which we called spawn(). That costs nothing at launch (asking Windows for a
// start time takes most of a second), and a process that reused the pid was
// necessarily created after ours ended, so it falls outside the window.
//
// LIMITS. This is a stop button, not containment: a descendant that detached
// itself before the kill (double fork, reparented) is not found. There is also a
// short gap between listing processes and signalling them.

import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

const LIST_TIMEOUT_MS = 15000;
const DEFAULT_DEADLINE_MS = 15000;
const POLL_MS = 100;
// Allowed distance from the launch window: clock granularity on Windows; `ps`
// reports whole seconds on macOS/BSD.
const SLOP_MS = process.platform === 'win32' ? 100 : 1100;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(file, args, env) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: LIST_TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env },
      (err, stdout) => resolve(err ? null : stdout));
  });
}

// ── listing: Map<pid, { pid, ppid, pgid, key, order }>, or null if unavailable
//   key   — start identity, compared for equality
//   order — start as a number, compared only within one listing source
// key null: the process exists but could not be read. That is not "gone".

let bootId;
function linuxBootId() {
  if (bootId === undefined) {
    try { bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { bootId = null; }
  }
  return bootId;
}

const readStat = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8');

function linuxEntry(pid, read = readStat) {
  let stat;
  try { stat = read(pid); } catch (e) {
    return e.code === 'ENOENT' || e.code === 'ESRCH' ? null : { pid, key: null };
  }
  // `comm` may contain spaces and parentheses; fields resume after the last ')'.
  const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = f[19];
  if (!linuxBootId() || !/^\d+$/.test(ticks || '')) return { pid, key: null };
  if (f[0] === 'Z' || f[0] === 'X') return null; // dead, waiting to be reaped
  return { pid, ppid: Number(f[1]), pgid: Number(f[2]), key: `${linuxBootId()}:${ticks}`, order: Number(ticks) };
}

export async function listProcesses(read) {
  const out = new Map();
  if (process.platform === 'linux') {
    let names;
    try { names = readdirSync('/proc'); } catch { return null; }
    for (const n of names) {
      if (!/^\d+$/.test(n)) continue;
      const e = linuxEntry(Number(n), read);
      if (e) out.set(e.pid, e);
    }
  } else if (process.platform === 'win32') {
    const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const script = '$ErrorActionPreference="Stop"; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | '
      + 'ForEach-Object { $t = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; "$($_.ProcessId) $($_.ParentProcessId) $t" }';
    const text = await run(exe, ['-NoProfile', '-NonInteractive', '-Command', script]);
    for (const m of (text || '').matchAll(/^(\d+) (\d+) (\d+)\s*$/gm)) {
      if (m[3] === '0') { out.set(Number(m[1]), { pid: Number(m[1]), key: null }); continue; }
      // FILETIME: 100 ns units since 1601.
      const order = Number(BigInt(m[3]) / 10000n) - 11644473600000;
      out.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), pgid: null, key: m[3], order });
    }
  } else {
    const text = await run('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='], { ...process.env, LC_ALL: 'C', TZ: 'UTC' });
    for (const m of (text || '').matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/gm)) {
      const order = Date.parse(`${m[5]} UTC`);
      if (m[4].startsWith('Z')) continue;
      if (!Number.isFinite(order)) { out.set(Number(m[1]), { pid: Number(m[1]), key: null }); continue; }
      out.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), key: m[5], order });
    }
  }
  // A listing without ourselves in it cannot prove that anything is gone.
  return out.get(process.pid)?.key ? out : null;
}

// ── identity ─────────────────────────────────────────────────────────────────

// Call synchronously after spawn(). `from`/`to` are Date.now() on either side of
// the spawn call; `group` says the child leads its own POSIX process group.
export function captureProc(pid, { from, to, group }) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const proc = { host: hostname(), platform: process.platform, launchedFrom: from, launchedTo: to, group: !!group };
  if (process.platform === 'linux') proc.start = linuxEntry(pid)?.key || null;
  return proc;
}

function sameProcess(proc, entry) {
  if (process.platform === 'linux') return typeof proc.start === 'string' && proc.start === entry.key;
  return Number.isFinite(proc.launchedFrom) && Number.isFinite(proc.launchedTo)
    && entry.order >= proc.launchedFrom - SLOP_MS && entry.order <= proc.launchedTo + SLOP_MS;
}

// ── stop ─────────────────────────────────────────────────────────────────────

// Kinship is judged against the listing in hand, and a bare number proves
// nothing once its owner is gone: pids and group ids are reused.
//   ours   — its parent or its group is held by a verified member
//   unsure — it carries a number we knew, but the owner is gone; never signalled,
//            and while it exists the kill is not confirmed
function kinship(e, members, list, groupId, groupHeld) {
  let unsure = false;
  if (groupId != null && e.pgid === groupId) {
    if (groupHeld) return 'ours';
    // The group id was the worker's pid. If someone else has that pid now, the
    // old group had emptied and this is a new one.
    const leader = list.get(groupId);
    if (!leader || leader.key === null) unsure = true;
  }
  const parentNow = list.get(e.ppid);
  for (const m of members.values()) {
    if (m.pid !== e.ppid || e.order < m.order) continue;
    if (parentNow?.key === m.key) return 'ours';
    if (process.platform === 'win32') {
      // Windows keeps a dead parent's pid in ppid. The pid was still our
      // member's when we signalled it, so a child from before that is ours.
      if (e.order <= m.heldUntil) return 'ours';
      if (parentNow?.key && e.order >= parentNow.order) continue;
      unsure = true;
    } else if (!parentNow || parentNow.key === null) {
      unsure = true; // its parent went away while we were listing
    }
  }
  return unsure ? 'unsure' : 'no';
}

// /proc mounted with hidepid=2 omits other users' processes entirely, so on Linux
// a pid missing from the listing may still exist. Signal 0 tells: EPERM means it
// does. (Success is a zombie, which the listing leaves out on purpose.)
function addHidden(list, pids, probe) {
  if (process.platform !== 'linux') return;
  for (const pid of pids) {
    if (list.has(pid)) continue;
    try { probe(pid); } catch (e) { if (e.code === 'EPERM') list.set(pid, { pid, key: null }); }
  }
}

const idOf = (e) => `${e.pid}/${e.key}`;

// Add every descendant of a known member; return those we are unsure of, as
// Map<pid, key>.
function expand(members, list, groupId) {
  const groupHeld = groupId != null && [...list.values()].some((e) => e.pgid === groupId && members.has(idOf(e)));
  for (;;) {
    const unsure = new Map();
    let grew = false;
    for (const e of list.values()) {
      if (e.key === null || members.has(idOf(e))) continue;
      const k = kinship(e, members, list, groupId, groupHeld);
      if (k === 'ours') { members.set(idOf(e), { ...e }); grew = true; }
      else if (k === 'unsure') unsure.set(e.pid, e.key);
    }
    if (!grew) return unsure;
  }
}

// Returns { status, code?, detail?, stopped?, remaining? }:
//   stopped — the process and every descendant we found are confirmed gone
//   ended   — it was already gone; nothing was signalled
//   refused — nothing was signalled, and `code` says why
//   failed  — signals were sent but the result is not confirmed
export async function stopTree(pid, proc, opts = {}) {
  const list = opts.list || listProcesses;
  const signal = opts.signal || ((p, s) => process.kill(p, s));
  const probe = opts.probe || ((p) => process.kill(p, 0));
  const deadline = Date.now() + (opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const refuse = (code, detail) => ({ status: 'refused', code, detail });

  if (!proc || !Number.isInteger(pid) || pid <= 0) {
    return refuse('not-launched-by-maddu', 'Máddu has no launch record for this process, so it cannot tell whether the pid is still the same process.');
  }
  if (proc.host !== hostname() || proc.platform !== process.platform) {
    return refuse('other-machine', `This worker was started on ${proc.host} (${proc.platform}).`);
  }
  let now = await list();
  if (!now) return refuse('cannot-list-processes', 'The running processes could not be listed, so nothing was signalled.');
  addHidden(now, [pid], probe);

  const groupId = proc.group && process.platform !== 'win32' ? pid : null;
  const root = now.get(pid);
  if (!root) {
    const left = groupId == null ? [] : [...now.values()].filter((e) => e.pgid === groupId).map((e) => e.pid);
    if (left.length) return refuse('main-process-gone', `The main process has ended, but its process group still has: ${left.join(', ')}.`);
    return { status: 'ended' };
  }
  if (root.key === null) {
    return refuse('cannot-list-processes', 'That process could not be read, so nothing was signalled.');
  }
  if (!sameProcess(proc, root)) {
    return refuse('different-process', 'That pid now belongs to a different process. The worker has probably ended.');
  }

  const members = new Map([[idOf(root), { ...root }]]);
  let unsure = expand(members, now, groupId);
  if ([...members.values()].some((m) => m.pid === process.pid)) {
    return refuse('would-stop-itself', 'This command is running inside that worker. Run it from another terminal.');
  }

  const alive = () => [...members.values()].filter((m) => now.get(m.pid)?.key === m.key);
  const unreadable = () => [...members.values()].filter((m) => now.get(m.pid)?.key === null).map((m) => m.pid);
  const send = (targets, sig) => {
    for (const m of targets) {
      const at = Date.now();
      try { signal(m.pid, sig); m.heldUntil = at; } catch { /* gone, or not permitted: the next listing decides */ }
    }
  };
  // Signals go only to processes verified in the latest listing. After a failed
  // listing there is none, so nothing is sent until one succeeds.
  let fresh = true;
  const look = async () => {
    const next = await list();
    fresh = !!next;
    if (!fresh) return;
    now = next;
    addHidden(now, [...[...members.values()].map((m) => m.pid), ...unsure.keys()], probe);
    const doubted = unsure;
    unsure = expand(members, now, groupId);
    // A doubt ends when the process is gone or proves to be ours, not when it
    // becomes unreadable or changes parent.
    for (const [p, key] of doubted) {
      const e = now.get(p);
      if (e && (e.key === null || e.key === key) && !members.has(idOf({ pid: p, key }))) unsure.set(p, key);
    }
  };

  // Freeze first where the OS allows it, so nothing can fork between the
  // listing and the kill.
  if (process.platform !== 'win32') {
    for (let before = 0, i = 0; fresh && i < 5 && members.size !== before; i++) {
      before = members.size;
      send(alive(), 'SIGSTOP');
      await look();
    }
  }

  for (;;) {
    if (fresh) send(alive(), 'SIGKILL');
    await sleep(POLL_MS);
    await look();
    const open = fresh ? [...new Set([...unreadable(), ...unsure.keys()])] : [];
    if (fresh && !alive().length && !open.length) return { status: 'stopped', stopped: members.size };
    if (Date.now() < deadline) continue;

    const running = fresh ? alive().map((m) => m.pid) : [];
    if (running.length) {
      return { status: 'failed', code: 'still-running', detail: `Still running: ${running.join(', ')}.`, remaining: [...running, ...open] };
    }
    if (open.length) {
      return { status: 'failed', code: 'cannot-confirm', detail: `These may belong to the worker, but that could not be verified, so they were left alone: ${open.join(', ')}.`, remaining: open };
    }
    return {
      status: 'failed', code: 'cannot-confirm',
      detail: 'The running processes could not be listed, so it is not known whether the worker has ended.'
        + (process.platform === 'win32' ? '' : ' It may be paused.'),
    };
  }
}

// ── bounded stop for a timed-out child (S02.1/S02.2) ─────────────────────────
// Used by the reviewer and declared-command timeouts. Retries ONLY when nothing
// was signalled (listing refused, or stopTree threw): a 'failed' result means
// signals already went out, and a second call would see the root gone and
// report 'ended', erasing the unresolved outcome. Returns the stopTree result
// plus `attempts` and `coverage:'parent-links'`: 'stopped' means every
// descendant found by following parent links (and the group, where one was
// recorded) is gone; a process reparented away before the stop is outside it.
export async function stopTreeBounded(pid, proc, { stop = stopTree, retries = 3, retryMs = 500 } = {}) {
  let r = { status: 'failed', detail: 'not attempted' };
  let attempts = 0;
  while (attempts < retries) {
    if (attempts) await new Promise((res) => setTimeout(res, retryMs));
    attempts++;
    try { r = await stop(pid, proc); } catch (e) { r = { status: 'failed', detail: e.message, thrown: true }; }
    const retryable = r.thrown === true || (r.status === 'refused' && r.code === 'cannot-list-processes');
    if (!retryable) break;
  }
  const { thrown, ...rest } = r;
  return { ...rest, attempts, coverage: 'parent-links', ...(rest.detail ? { detail: String(rest.detail).slice(0, 300) } : {}) };
}

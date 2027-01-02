// `maddu worker <subcommand>` — list / register / heartbeat / exit / kill / dismiss / show.
//
// Workers are subprocess agents (claude exec / codex exec / future runtimes)
// that register with the bridge and ping every <15 s to remain "running".
// A worker silent for more than STUCK_THRESHOLD_MS (15 s) appears as "stuck"
// at read time — no event needed.
//
// Usage:
//   maddu worker list
//   maddu worker register --session <sid> [--lane <id>] --command "claude exec ..." [--pid N]
//   maddu worker heartbeat <id> [--focus "..."] [--session <sid>]
//   maddu worker exit <id> [--code N]
//   maddu worker kill <id> [--reason "…"] [--by <sid>]      stops the process
//   maddu worker dismiss <id> [--reason "…"] [--by <sid>]   record only
//   maddu worker show <id>

import { parseFlags, requireFlag } from './_args.mjs';
import { loadSpineLib, resolveRepoRoot, explicitSessionFlag } from './_spine.mjs';
import { loadSecretScan } from './_tools.mjs';
import { loadLibOptional } from './_libroot.mjs';

const ANSI = { dim: '\x1b[2m', bold: '\x1b[1m', reset: '\x1b[0m', warn: '\x1b[33m', pass: '\x1b[32m', fail: '\x1b[31m', info: '\x1b[36m', accent: '\x1b[35m' };

function colorFor(status) {
  return {
    running: ANSI.pass,
    stuck: ANSI.warn,
    exited: ANSI.dim,
    killed: ANSI.fail,
    dismissed: ANSI.warn
  }[status] || '';
}

function fmtAge(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

function fmt(iso) { return iso ? iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '—'; }

// Referential guard (v1.124.0). The WORKER_HEARTBEAT / _EXITED / _KILLED
// folds all no-op on an unknown id, so `worker exit wrk_typo` used to report
// success and exit 0 having changed nothing. Check the referent before
// appending — same lookup as `worker show`.
//
// `requireLive`: the WORKER_HEARTBEAT fold applies only while the worker is
// still running, so existence alone is not enough for a heartbeat — beating a
// worker that already exited is silently discarded too. A killed or dismissed
// worker is different: a beat from it is a sign of life the operator must see,
// so it is recorded (projection: lateHeartbeatAt), even if an exit was recorded
// after the kill or dismissal (clearedAt). Note
// `stuck` is a READ-TIME annotation over a nominally-running worker
// (projections.mjs), so it must stay heartbeat-able.
const BEATABLE = new Set(['running', 'stuck', 'killed', 'dismissed']);
const beatable = (w) => BEATABLE.has(w.status) || !!w.clearedAt;

async function assertWorkerRef(projections, repoRoot, id, { requireLive = false } = {}) {
  const proj = await projections.project(repoRoot);
  const w = proj.workers.find((x) => x.id === id);
  if (!w) {
    console.error(`worker ${id} not found`);
    process.exit(3);
  }
  if (requireLive && !beatable(w)) {
    console.error(`worker ${id} is ${w.status} — a heartbeat would not be recorded`);
    process.exit(3);
  }
  return w;
}

// What the operator must not miss about a worker's kill history.
function warnings(w) {
  const out = [];
  if (w.killFailed) out.push(`kill failed at ${fmt(w.killFailed.at)}: ${w.killFailed.detail || w.killFailed.code}`);
  else if (w.killRequestedAt && (w.status === 'running' || w.status === 'stuck')) out.push(`kill requested at ${fmt(w.killRequestedAt)}, no result recorded`);
  if (w.lateHeartbeatAt) out.push(`still sending heartbeats after being ${w.status === 'killed' ? 'killed' : 'dismissed'} (last: ${fmt(w.lateHeartbeatAt)})`);
  return out;
}

export default async function worker(argv) {
  const sub = argv[0];
  const rest = argv.slice(1);
  const { paths, spine, projections } = await loadSpineLib();
  const repoRoot = await resolveRepoRoot(paths);

  if (!sub) {
    console.error('Usage: maddu worker <list|register|heartbeat|exit|kill|dismiss|show> [flags]');
    process.exit(2);
  }

  if (sub === 'list') {
    const proj = await projections.project(repoRoot);
    const ws = proj.workers;
    console.log(`${ANSI.bold}WORKERS  (${ws.length})${ANSI.reset}`);
    if (ws.length === 0) { console.log('  (none registered)'); return; }
    const order = ['stuck', 'running', 'unconfirmed', 'dismissed', 'exited', 'killed'];
    const byStatus = new Map(order.map((s) => [s, []]));
    for (const w of ws) (byStatus.get(w.status) || (byStatus.set(w.status, []), byStatus.get(w.status))).push(w);
    for (const status of order) {
      const list = byStatus.get(status);
      if (!list || list.length === 0) continue;
      console.log(`\n  ${colorFor(status)}${status.toUpperCase().padEnd(8)}${ANSI.reset}  (${list.length})${status === 'dismissed' ? `  ${ANSI.dim}not stopped by Máddu${ANSI.reset}` : ''}`);
      for (const w of list) {
        const cmd = (w.command || '—').slice(0, 50);
        console.log(`    ${w.id}  ${ANSI.dim}pid:${w.pid || '—'}${ANSI.reset}  ${cmd}`);
        const meta = [];
        if (w.lane) meta.push(`lane:${w.lane}`);
        if (w.sessionId) meta.push(`session:${w.sessionId.slice(-12)}`);
        if (w.ageMs != null) meta.push(`age:${fmtAge(w.ageMs)}`);
        if (meta.length) console.log(`      ${ANSI.dim}${meta.join('  ·  ')}${ANSI.reset}`);
        for (const n of warnings(w)) console.log(`      ${ANSI.warn}${n}${ANSI.reset}`);
      }
    }
    return;
  }

  if (sub === 'register') {
    const { flags } = parseFlags(rest);
    // CP1b: an owned-but-malformed --session throws InvalidExplicitId (never a
    // raw/boolean actor). Resolved once — used as both the event actor and the
    // persisted data.sessionId.
    const workerSid = await explicitSessionFlag(flags);
    const id = flags.id || spine.genWorkerId();
    // Scrub caller-supplied command/args before persisting (no-op on clean
    // text) so a secret-shaped value never reaches the append-only spine.
    const { redactSpawn } = await loadSecretScan();
    const spawnRec = redactSpawn({
      command: flags.command || null,
      args: flags.args ? String(flags.args).split(',') : [],
    });
    await spine.append(repoRoot, {
      type: spine.EVENT_TYPES.WORKER_SPAWNED,
      actor: workerSid,
      lane: flags.lane || null,
      data: {
        id,
        command: spawnRec.command,
        args: spawnRec.args,
        pid: flags.pid ? parseInt(flags.pid, 10) : null,
        sessionId: workerSid
      }
    });
    console.log(id);
    if (process.stdout.isTTY) console.log(`  registered  ${spawnRec.command || ''}`);
    return;
  }

  if (sub === 'heartbeat') {
    const id = rest[0];
    if (!id) { console.error('usage: maddu worker heartbeat <id>'); process.exit(2); }
    const { flags } = parseFlags(rest.slice(1));
    await assertWorkerRef(projections, repoRoot, id, { requireLive: true });
    // NOTE: no post-append confirmation here, deliberately — unlike addPhase.
    // A timestamp is not a receipt identity: a second heartbeat for the same
    // worker landing before our re-projection would make US report failure
    // though ours applied, and millisecond collisions can read as success when
    // an exit won the race. A false refusal is worse than the loss it detects.
    // The asymmetry with addPhase is real: a lost phase-add permanently
    // discards operator intent, whereas a heartbeat lost to a genuine exit
    // race leaves a stale liveness timestamp on a worker that is correctly
    // terminal — nothing to recover. The pre-check above catches every
    // non-racing case, which is the reachable one.
    await spine.append(repoRoot, {
      type: spine.EVENT_TYPES.WORKER_HEARTBEAT,
      actor: await explicitSessionFlag(flags),
      lane: null,
      data: { id, focus: flags.focus || null }
    });
    if (process.stdout.isTTY) console.log(`heartbeat  ${id}`);
    return;
  }

  if (sub === 'exit') {
    const id = rest[0];
    if (!id) { console.error('usage: maddu worker exit <id>'); process.exit(2); }
    const { flags } = parseFlags(rest.slice(1));
    await assertWorkerRef(projections, repoRoot, id);
    await spine.append(repoRoot, {
      type: spine.EVENT_TYPES.WORKER_EXITED,
      actor: await explicitSessionFlag(flags),
      lane: null,
      data: { id, exitCode: flags.code !== undefined ? parseInt(flags.code, 10) : 0 }
    });
    console.log(`${ANSI.dim}exited${ANSI.reset}  ${id}`);
    return;
  }

  // `kill` stops the process and says "killed" only once it is seen to be gone;
  // `dismiss` only changes the record. Exit codes for kill: 0 stopped or already
  // ended, 1 not confirmed, 3 refused (nothing was signalled).
  if (sub === 'kill' || sub === 'dismiss') {
    const id = rest[0];
    if (!id) { console.error(`usage: maddu worker ${sub} <id>`); process.exit(2); }
    const { flags } = parseFlags(rest.slice(1));
    const who = { by: flags.by || null, reason: flags.reason || null };
    const before = await assertWorkerRef(projections, repoRoot, id);
    const lib = await loadLibOptional('worker-kill.mjs');
    if (!lib?.killWorker) {
      console.error(`This repo's Máddu runtime is too old for \`worker ${sub}\`. Nothing was stopped. Run \`maddu upgrade\`.`);
      process.exit(3);
    }

    if (sub === 'dismiss') {
      const d = await lib.dismissWorker(repoRoot, id, who);
      console.log(`${ANSI.warn}dismissed (process not stopped)${ANSI.reset}  ${id}`);
      if (d.pid) console.log(`  Recorded pid: ${d.pid}. Process ids get reused, so check what it is before you stop it.`);
      return;
    }

    const r = await lib.killWorker(repoRoot, id, who);
    if (r.unrecorded) console.error(`${ANSI.warn}warning${ANSI.reset}  the event log could not be written, so this kill is not fully recorded.`);
    if (r.status === 'stopped') {
      console.log(`${ANSI.fail}killed${ANSI.reset}  ${id}  (pid ${r.pid}; ${r.stopped} process${r.stopped === 1 ? '' : 'es'} stopped)`);
      return;
    }
    if (r.status === 'ended') {
      console.log(`${ANSI.dim}already ended${ANSI.reset}  ${id}  (no process with pid ${r.pid})`);
      if (before.killFailed?.unresolved) console.log(`  ${ANSI.warn}An earlier kill may have left processes behind: ${before.killFailed.detail || before.killFailed.code}${ANSI.reset}`);
      return;
    }
    if (r.status === 'refused') {
      console.error(`${ANSI.fail}not stopped${ANSI.reset}  ${id}\n  ${r.detail}`);
      if (r.pid) console.error(`  Recorded pid: ${r.pid}. Check what it is before you stop it yourself.`);
      console.error(`  To clear it from the list only: maddu worker dismiss ${id}`);
      process.exit(3);
    }
    console.error(`${ANSI.fail}KILL NOT CONFIRMED${ANSI.reset}  ${id}  (pid ${r.pid})\n  ${r.detail}`);
    process.exit(1);
  }

  if (sub === 'show') {
    const id = rest[0];
    if (!id) { console.error('usage: maddu worker show <id>'); process.exit(2); }
    const proj = await projections.project(repoRoot);
    const w = proj.workers.find((x) => x.id === id);
    if (!w) { console.error(`worker ${id} not found`); process.exit(3); }
    console.log(`${ANSI.bold}${id}${ANSI.reset}  ${colorFor(w.status)}${w.status}${ANSI.reset}`);
    console.log(`  command:        ${w.command || '—'}`);
    if (w.args && w.args.length) console.log(`  args:           ${w.args.join(' ')}`);
    console.log(`  pid:            ${w.pid || '—'}`);
    console.log(`  session:        ${w.sessionId || '—'}`);
    console.log(`  lane:           ${w.lane || '—'}`);
    console.log(`  started:        ${fmt(w.startedAt)}`);
    console.log(`  last heartbeat: ${fmt(w.lastHeartbeat)}  ${ANSI.dim}(age: ${fmtAge(w.ageMs || 0)})${ANSI.reset}`);
    if (w.focus)    console.log(`  focus:          ${w.focus}`);
    if (w.status === 'killed') console.log(`  killed:         ${fmt(w.exitedAt)}`);
    else if (w.status === 'dismissed') console.log(`  dismissed:      ${fmt(w.exitedAt)}  (${w.processGone ? 'process had already ended' : 'process not stopped by Máddu'})`);
    else if (w.exitedAt) console.log(`  exited:         ${fmt(w.exitedAt)}  code: ${w.exitCode}`);
    if (w.killedBy) console.log(`  ${w.status} by:`.padEnd(18) + w.killedBy);
    for (const n of warnings(w)) console.log(`  ${ANSI.warn}${n}${ANSI.reset}`);
    return;
  }

  console.error(`maddu worker: unknown subcommand "${sub}"`);
  process.exit(2);
}

// worker-kill.mjs — the one implementation behind `maddu worker kill|dismiss`
// and POST /bridge/workers/<id>/{kill,dismiss}.
//
// kill    stops the process tree, confirms it is gone, then records that.
// dismiss clears the worker from the running/stuck counts. Record only.
//
// Order on the spine: WORKER_KILL_REQUESTED before any signal, then exactly one
// outcome — WORKER_KILLED {confirmed:true}, WORKER_KILL_FAILED, or
// WORKER_DISMISSED {processGone:true} when it had already ended. A request with
// no outcome means the kill itself was interrupted.

import { append, EVENT_TYPES } from './spine.mjs';
import { project } from './projections.mjs';
import { stopTree } from './process-tree.mjs';

async function findWorker(repoRoot, id) {
  return (await project(repoRoot)).workers.find((w) => w.id === id) || null;
}

// → { status: 'not-found' | 'stopped' | 'ended' | 'refused' | 'failed', pid,
//     code?, detail?, stopped?, unrecorded? }
export async function killWorker(repoRoot, id, { by = null, reason = null, stop = stopTree } = {}) {
  const w = await findWorker(repoRoot, id);
  if (!w) return { status: 'not-found' };

  // A spine that cannot be written must not leave a runaway worker running:
  // carry on, and report that the record is missing.
  let unrecorded = false;
  const record = async (type, data) => {
    try { await append(repoRoot, { type, actor: by, lane: null, data: { id, ...data } }); }
    catch { unrecorded = true; }
  };

  await record(EVENT_TYPES.WORKER_KILL_REQUESTED, { pid: w.pid, reason });
  let r;
  try { r = await stop(w.pid, w.proc); }
  catch (e) { r = { status: 'failed', code: 'error', detail: String(e?.message || e) }; }

  if (r.status === 'stopped') {
    await record(EVENT_TYPES.WORKER_KILLED, { reason, confirmed: true, processes: r.stopped });
  } else if (r.status === 'ended') {
    // Always written, so a request never lacks an outcome. The projection keeps
    // an ending it already knows about.
    await record(EVENT_TYPES.WORKER_DISMISSED, { reason, processGone: true });
  } else {
    // unresolved: other processes may remain, so the main one ending later does
    // not settle this failure.
    const unresolved = r.status === 'failed' || r.code === 'main-process-gone';
    await record(EVENT_TYPES.WORKER_KILL_FAILED, { code: r.code, detail: r.detail || null, unresolved });
  }
  return { ...r, pid: w.pid, unrecorded };
}

export async function dismissWorker(repoRoot, id, { by = null, reason = null } = {}) {
  const w = await findWorker(repoRoot, id);
  if (!w) return { status: 'not-found' };
  await append(repoRoot, {
    type: EVENT_TYPES.WORKER_DISMISSED, actor: by, lane: null,
    data: { id, reason, processGone: false },
  });
  return { status: 'dismissed', pid: w.pid };
}

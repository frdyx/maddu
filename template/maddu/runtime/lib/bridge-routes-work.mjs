// bridge-routes-work.mjs — the work-execution route groups.
//
// Extracted from server.js's handleBridge if-chain (v1.33.0), batched because
// each is the same clean lib-backed shape:
//   routeWorkers — /bridge/workers/*   (Phase B5, spawn/heartbeat/exit/kill/dismiss)
//   routeSkills  — /bridge/skills/*    (Phase B4, SKILL.md recipes)
//   routeTasks   — /bridge/tasks/*     (Phase B3, kanban tasks)
//   routeMailbox — /bridge/mailbox/*   (Phase B2, cross-lane bus)
//   routeMemory  — /bridge/memory/*    (Phase A3, hindsight facts)
// Each reads only the request (req, res, path, url) + the resolved repoRoot,
// so they lift cleanly into runtime-libs.
//
// Dispatch contract (see bridge-routes-registries.mjs): route<Group>(rctx)
// sends the response and returns `true` when it owns the path, else `false`
// so handleBridge falls through. `reply()` is the sendJson-then-return-true
// shim that preserves the original `return sendJson(...)` flow verbatim.

import { append, EVENT_TYPES, genWorkerId, genTaskId, readAll } from './spine.mjs';
import { killWorker, dismissWorker } from './worker-kill.mjs';
import { witnessNoop } from './mutation-witness.mjs';
import { project } from './projections.mjs';
import { redactSpawn } from './secret-scan.mjs';
import { listSkills, readSkill, saveSkill, deleteSkill, applySkill, draftFromSliceStop } from './skills.mjs';
import { readMailbox, send as mailboxSend, markRead as mailboxMarkRead, counts as mailboxCounts } from './mailbox.mjs';
import { searchMemory, rebuildMemory, extractEvent } from './hindsight.mjs';
import { sendJson, readBody } from './http-util.mjs';
import { readBodySessionId } from './bridge-body-id.mjs';

const reply = (res, code, body) => { sendJson(res, code, body); return true; };

// ── workers / heartbeat (Phase B5) ────────────────────────────────────
export async function routeWorkers({ req, res, path, repoRoot }) {
  if (path === '/bridge/workers' && req.method === 'GET') {
    const proj = await project(repoRoot);
    return reply(res, 200, { workers: proj.workers });
  }
  if (path === '/bridge/workers' && req.method === 'POST') {
    const body = (await readBody(req)) || {};
    const sidr = readBodySessionId(body, { required: false });
    if (!sidr.ok) return reply(res, sidr.status, { error: sidr.error });
    const id = body.id || genWorkerId();
    // Scrub caller-supplied command/args before persisting (no-op on clean
    // text). The bridge accepts these from any loopback client, so a
    // secret-shaped value here must not reach the append-only spine raw.
    const spawnRec = redactSpawn({ command: body.command || null, args: body.args || [] });
    const ev = await append(repoRoot, {
      type: EVENT_TYPES.WORKER_SPAWNED,
      actor: sidr.sessionId,
      lane: body.lane || null,
      data: {
        id,
        command: spawnRec.command,
        args: spawnRec.args,
        pid: body.pid || null,
        sessionId: sidr.sessionId
      }
    });
    return reply(res, 200, { ok: true, workerId: id, event: ev });
  }
  if (path.startsWith('/bridge/workers/')) {
    const rest = path.slice('/bridge/workers/'.length);
    if (rest.endsWith('/heartbeat') && req.method === 'POST') {
      const id = rest.slice(0, -'/heartbeat'.length);
      const body = (await readBody(req)) || {};
      const sidr = readBodySessionId(body, { required: false });
      if (!sidr.ok) return reply(res, sidr.status, { error: sidr.error });
      // Referential guard (v1.124.0) — the bridge is a public appender for the
      // same events as the CLI verbs, so it needs the same check: an unknown
      // id folds to nothing and used to return 200 over a discarded write.
      // A heartbeat additionally only folds while the worker is live (`stuck`
      // is a read-time annotation over running, so it stays beatable).
      {
        const w = (await project(repoRoot)).workers.find((x) => x.id === id);
        if (!w) return reply(res, 404, { error: 'worker not found', id });
        // A worker we killed or dismissed (clearedAt) still gets one, even if an
        // exit was recorded since: a process that proves it is alive
        // after we stopped counting it must not be silenced.
        if (w.status === 'exited' && !w.clearedAt) {
          return reply(res, 409, { error: 'worker is not live', id, status: w.status });
        }
      }
      // No post-append confirmation, deliberately — see commands/worker.mjs:
      // a timestamp is not a receipt identity, and a concurrent heartbeat for
      // the same worker would make this one falsely 409 though it applied.
      // High-frequency callers would also pay a second O(history) replay.
      await append(repoRoot, {
        type: EVENT_TYPES.WORKER_HEARTBEAT,
        actor: sidr.sessionId,
        lane: null,
        data: { id, focus: body.focus || null }
      });
      return reply(res, 200, { ok: true });
    }
    if (rest.endsWith('/exit') && req.method === 'POST') {
      const id = rest.slice(0, -'/exit'.length);
      const body = (await readBody(req)) || {};
      const sidr = readBodySessionId(body, { required: false });
      if (!sidr.ok) return reply(res, sidr.status, { error: sidr.error });
      if (!(await project(repoRoot)).workers.find((x) => x.id === id)) {
        return reply(res, 404, { error: 'worker not found', id });
      }
      await append(repoRoot, {
        type: EVENT_TYPES.WORKER_EXITED,
        actor: sidr.sessionId,
        lane: null,
        data: { id, exitCode: body.exitCode ?? 0 }
      });
      return reply(res, 200, { ok: true });
    }
    if (rest.endsWith('/kill') && req.method === 'POST') {
      const id = rest.slice(0, -'/kill'.length);
      const body = (await readBody(req)) || {};
      const r = await killWorker(repoRoot, id, { by: body.by || null, reason: body.reason || null });
      if (r.status === 'not-found') return reply(res, 404, { error: 'worker not found', id });
      if (r.status === 'stopped' || r.status === 'ended') return reply(res, 200, { ok: true, id, ...r });
      const lead = r.status === 'refused' ? 'process not stopped' : 'process may still be running';
      return reply(res, r.status === 'refused' ? 409 : 500, { error: `${lead}: ${r.detail}${r.unrecorded ? ' The event log could not be written, so this is not recorded.' : ''}`, id, ...r });
    }
    if (rest.endsWith('/dismiss') && req.method === 'POST') {
      const id = rest.slice(0, -'/dismiss'.length);
      const body = (await readBody(req)) || {};
      const r = await dismissWorker(repoRoot, id, { by: body.by || null, reason: body.reason || null });
      if (r.status === 'not-found') return reply(res, 404, { error: 'worker not found', id });
      return reply(res, 200, { ok: true, id, ...r });
    }
    if (req.method === 'GET' && !rest.includes('/')) {
      const proj = await project(repoRoot);
      const w = proj.workers.find((x) => x.id === rest);
      if (!w) return reply(res, 404, { error: 'worker not found', id: rest });
      return reply(res, 200, w);
    }
  }
  return false;
}

// ── skills (Phase B4) ─────────────────────────────────────────────────
export async function routeSkills({ req, res, path, repoRoot }) {
  if (path === '/bridge/skills' && req.method === 'GET') {
    const all = await listSkills(repoRoot);
    return reply(res, 200, { skills: all });
  }
  if (path === '/bridge/skills' && req.method === 'POST') {
    const body = (await readBody(req)) || {};
    if (!body.title) return reply(res, 400, { error: 'title required' });
    const saved = await saveSkill(repoRoot, body);
    return reply(res, 200, { ok: true, skill: saved });
  }
  if (path === '/bridge/skills/from-slice' && req.method === 'POST') {
    const body = (await readBody(req)) || {};
    if (!body.eventId) return reply(res, 400, { error: 'eventId required' });
    const all = await readAll(repoRoot);
    const ev = all.find((e) => e.id === body.eventId);
    if (!ev) return reply(res, 404, { error: 'event not found' });
    if (ev.type !== 'SLICE_STOP') return reply(res, 400, { error: 'event is not a SLICE_STOP' });
    const draft = draftFromSliceStop(ev);
    const saved = await saveSkill(repoRoot, {
      ...draft,
      title: body.title || draft.title,
      when: body.when || draft.when,
      tags: body.tags || draft.tags,
      by: body.by || null
    });
    return reply(res, 200, { ok: true, skill: saved });
  }
  if (path.startsWith('/bridge/skills/')) {
    const rest = path.slice('/bridge/skills/'.length);
    if (rest.endsWith('/apply') && req.method === 'POST') {
      const id = rest.slice(0, -'/apply'.length);
      const body = (await readBody(req)) || {};
      const sidr = readBodySessionId(body, { required: false });
      if (!sidr.ok) return reply(res, sidr.status, { error: sidr.error });
      try {
        const s = await applySkill(repoRoot, id, body.by || null, sidr.sessionId);
        return reply(res, 200, { ok: true, applied: { id, title: s.title } });
      } catch (err) { return reply(res, 404, { error: err.message }); }
    }
    if (req.method === 'GET' && !rest.includes('/')) {
      const s = await readSkill(repoRoot, rest);
      if (!s) return reply(res, 404, { error: 'skill not found', id: rest });
      return reply(res, 200, s);
    }
    if (req.method === 'POST' && !rest.includes('/')) {
      const body = (await readBody(req)) || {};
      const saved = await saveSkill(repoRoot, { ...body, id: rest });
      return reply(res, 200, { ok: true, skill: saved });
    }
    if (req.method === 'DELETE' && !rest.includes('/')) {
      const body = (await readBody(req)) || {};
      await deleteSkill(repoRoot, rest, body.by || null);
      return reply(res, 200, { ok: true });
    }
  }
  return false;
}

// ── tasks (Phase B3) ──────────────────────────────────────────────────
export async function routeTasks({ req, res, path, repoRoot }) {
  if (path === '/bridge/tasks' && req.method === 'GET') {
    const proj = await project(repoRoot);
    return reply(res, 200, { tasks: proj.tasks });
  }
  if (path === '/bridge/tasks' && req.method === 'POST') {
    const body = (await readBody(req)) || {};
    if (!body.title) return reply(res, 400, { error: 'title required' });
    const id = body.id || genTaskId();
    const ev = await append(repoRoot, {
      type: EVENT_TYPES.TASK_CREATED,
      actor: body.createdBy || null,
      lane: body.lane || null,
      data: {
        id,
        title: body.title,
        description: body.description || '',
        status: body.status || 'todo',
        owner: body.owner || null,
        blockedBy: body.blockedBy || [],
        tags: body.tags || [],
        metadata: body.metadata || {}
      }
    });
    return reply(res, 200, { ok: true, taskId: id, event: ev });
  }
  // /bridge/tasks/<id>/update | /bridge/tasks/<id>/complete | GET /bridge/tasks/<id>
  if (path.startsWith('/bridge/tasks/')) {
    const rest = path.slice('/bridge/tasks/'.length);
    if (rest.endsWith('/complete') && req.method === 'POST') {
      const id = rest.slice(0, -'/complete'.length);
      const body = (await readBody(req)) || {};
      // Referential guard (v1.124.0): TASK_COMPLETED folds to nothing on an
      // unknown id, so this route used to 200 over a discarded write.
      if (!(await project(repoRoot)).tasks.find((x) => x.id === id)) {
        return reply(res, 404, { error: 'task not found', id });
      }
      const ev = await append(repoRoot, {
        type: EVENT_TYPES.TASK_COMPLETED,
        actor: body.by || null,
        lane: null,
        data: { id }
      });
      return reply(res, 200, { ok: true, event: ev });
    }
    if (rest.endsWith('/update') && req.method === 'POST') {
      const id = rest.slice(0, -'/update'.length);
      const body = (await readBody(req)) || {};
      if (!(await project(repoRoot)).tasks.find((x) => x.id === id)) {
        return reply(res, 404, { error: 'task not found', id });
      }
      const ev = await append(repoRoot, {
        type: EVENT_TYPES.TASK_UPDATED,
        actor: body.by || null,
        lane: body.lane !== undefined ? body.lane : null,
        // `id` LAST: spreading body after it let a caller-supplied `body.id`
        // override the URL id the guard above validated — so
        // POST /bridge/tasks/tsk_real/update {"id":"tsk_other"} passed the
        // check on tsk_real and then mutated a DIFFERENT task (or appended a
        // discarded event for a nonexistent one). The path is authoritative.
        data: { ...body, id, by: undefined }
      });
      return reply(res, 200, { ok: true, event: ev });
    }
    if (req.method === 'GET' && !rest.includes('/')) {
      const proj = await project(repoRoot);
      const t = proj.tasks.find((x) => x.id === rest);
      if (!t) return reply(res, 404, { error: 'task not found', id: rest });
      return reply(res, 200, t);
    }
  }
  return false;
}

// ── mailbox (Phase B2) ────────────────────────────────────────────────
export async function routeMailbox({ req, res, path, repoRoot }) {
  if (path === '/bridge/mailbox-counts' && req.method === 'GET') {
    const c = await mailboxCounts(repoRoot);
    return reply(res, 200, { counts: c, total: Object.values(c).reduce((s, v) => s + v.unread, 0) });
  }
  if (path.startsWith('/bridge/mailbox/') && req.method === 'GET') {
    const rest = decodeURIComponent(path.slice('/bridge/mailbox/'.length));
    if (rest && !rest.includes('/')) {
      const msgs = await readMailbox(repoRoot, rest);
      return reply(res, 200, { lane: rest, messages: msgs });
    }
  }
  if (path.startsWith('/bridge/mailbox/') && req.method === 'POST') {
    const rest = decodeURIComponent(path.slice('/bridge/mailbox/'.length));
    // /bridge/mailbox/<lane>/read  vs  /bridge/mailbox/<lane>
    if (rest.endsWith('/read')) {
      const lane = rest.slice(0, -'/read'.length);
      const body = (await readBody(req)) || {};
      if (!body.messageId) return reply(res, 400, { error: 'messageId required' });
      const r = await mailboxMarkRead(repoRoot, lane, body.messageId, body.by || null);
      return reply(res, 200, r);
    }
    if (rest && !rest.includes('/')) {
      const body = (await readBody(req)) || {};
      if (!body.subject) return reply(res, 400, { error: 'subject required' });
      try {
        const msg = await mailboxSend(repoRoot, rest, {
          from: body.from || null,
          type: body.type || 'note',
          subject: body.subject,
          summary: body.summary || '',
          body: body.body || ''
        });
        return reply(res, 200, { ok: true, message: msg });
      } catch (err) {
        return reply(res, 400, { error: err.message });
      }
    }
  }
  return false;
}

// ── memory / hindsight (Phase A3) ─────────────────────────────────────
export async function routeMemory({ req, res, path, url, repoRoot }) {
  if (path === '/bridge/memory' && req.method === 'GET') {
    const limit = parseInt(url.searchParams.get('limit') || '50', 10) || 50;
    const kind = url.searchParams.get('kind') || null;
    const facts = await searchMemory(repoRoot, '', { kind, limit });
    return reply(res, 200, { facts, count: facts.length });
  }
  if (path === '/bridge/memory/search' && req.method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const kind = url.searchParams.get('kind') || null;
    const limit = parseInt(url.searchParams.get('limit') || '50', 10) || 50;
    const facts = await searchMemory(repoRoot, q, { kind, limit });
    return reply(res, 200, { query: q, kind, facts, count: facts.length });
  }
  if (path === '/bridge/memory/extract' && req.method === 'POST') {
    // S1 declared no-op (Codex diff r2 F3): extraction writes .maddu/memory/
    // (hindsight state DERIVED from spine slice-stops) — same rationale as
    // the CLI's `memory extract`.
    witnessNoop('derived-state-write:memory-facts');
    const body = (await readBody(req)) || {};
    if (body.rebuild) {
      const n = await rebuildMemory(repoRoot);
      return reply(res, 200, { ok: true, rebuilt: true, facts: n });
    }
    // Otherwise: re-extract incrementally (dedupe via deterministic ids).
    const events = await readAll(repoRoot);
    let added = 0;
    for (const ev of events) {
      if (ev.type === 'SLICE_STOP') added += await extractEvent(repoRoot, ev);
    }
    return reply(res, 200, { ok: true, added });
  }
  return false;
}

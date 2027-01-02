// Success-condition evaluation — the goal's measurable ✓/○/? state (v1.97.0).
//
// Extracted verbatim from commands/orient.mjs so BOTH the CLI briefing and the
// bridge builders share one evaluator. The split matters for a hard safety
// invariant: running an operator-declared verify command spawns a subprocess,
// and the bridge must NEVER spawn on an HTTP GET (server.js). So:
//
//   - the CLI path (orient, orient --digest) calls evalSuccess with
//     runVerify=true, which spawns, then writes the result to a state cache;
//   - bridge builders call readSuccessCache (no spawn, no shell) to render the
//     same ✓/○/? the operator last saw on the CLI.
//
// The cache is a rebuildable state file (.maddu/state/success-eval.json), never
// a spine event — it holds no authority, only the last evaluated snapshot.

import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveCommandEnvSync, defaultCommandEnv } from './worker-env.mjs';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { pathsFor } from './paths.mjs';

export const VERIFY_TIMEOUT_MS = 120000;
const SCHEMA_VERSION = 1;

// Evaluate ONE success condition. runVerify is a caller-supplied boolean so a
// bridge caller can pass false (→ state:'skipped', no spawn). Moved verbatim
// from orient.mjs — keep the exact state semantics (met/pending/unverifiable/
// skipped) so the CLI render and the cache never disagree.
export function evalCondition(cond, repoRoot, runVerify) {
  if (!cond.verify) return { ...cond, state: 'unverifiable' };
  if (!runVerify) return { ...cond, state: 'skipped' };
  try {
    // S02.2: contained command env (`@goal-verify` pseudo-lane, Máddu identity
    // and location removed), never the raw parent env. Known gap, held: this
    // sync path's timeout still stops only the shell, not its descendants.
    let env;
    try { env = resolveCommandEnvSync(repoRoot, process.env, '@goal-verify').env; } catch { env = defaultCommandEnv(process.env); }
    const r = spawnSync(cond.verify, { shell: true, cwd: repoRoot, env, timeout: VERIFY_TIMEOUT_MS, stdio: 'ignore' });
    if (r.error || r.status == null) return { ...cond, state: 'pending', note: r.error ? r.error.message : 'no exit code' };
    return { ...cond, state: r.status === 0 ? 'met' : 'pending', exitCode: r.status };
  } catch (e) {
    return { ...cond, state: 'pending', note: e.message };
  }
}

// PR-2 W1 — the SECOND entry point into the same state vocabulary: one
// `observeAcceptance` result mapped onto the exact met/pending semantics
// `evalCondition` produces from a spawnSync result. Two producers, one
// vocabulary, so the CLI render, the cache and the success receipt cannot
// disagree about what "met" means depending on which path evaluated it.
//
// It takes the WHOLE observation result, not its `ran` half, because the
// no-run outcomes are exactly the ones a caller must not mistake for a verdict:
// a lock-busy refusal carries no `ran` at all, and reading `res.ran.exit` off
// it would throw inside orient. A result that is not `ok` is PENDING WITH A
// NOTE and deliberately carries NO `exitCode` — an exit code on a run that
// never happened is a fact about nothing, and `evalCondition`'s own no-exit
// branch (`r.error || r.status == null`) sets the same note-without-code shape.
//
// The three run outcomes map by `outcome_class` and nothing else:
//   process-pass → met     (exitCode 0 — the class IS "exited zero")
//   process-fail → pending (+ the real exit code)
//   infra-fail   → pending (+ a note; a timeout, signal or spawn error is not
//                           evidence about the condition, only about the run)
export function evalConditionFromResult(cond, res) {
  const r = res && typeof res === 'object' ? res : {};
  if (r.ok !== true) {
    const reason = (typeof r.reason === 'string' && r.reason.trim()) ? r.reason : 'unknown';
    return { ...cond, state: 'pending', note: `acceptance observation did not run (${reason})` };
  }
  const ran = r.ran && typeof r.ran === 'object' ? r.ran : {};
  if (ran.outcome_class === 'process-pass') return { ...cond, state: 'met', exitCode: 0 };
  if (ran.outcome_class === 'process-fail') return { ...cond, state: 'pending', exitCode: ran.exit };
  const note = ran.spawn_error ? 'command could not be spawned'
    : ran.timed_out ? 'command timed out'
      : ran.signal ? `command died on signal ${ran.signal}`
        : 'no exit code';
  return { ...cond, state: 'pending', note };
}

// The AGGREGATE formulas, extracted so the legacy spawn path and the acceptance
// path compute progress from one function rather than two copies that drift.
//
// `allMet` is POSITIVE: every verifiable row reported 'met'. It used to be
// "nothing is pending", which is also true of a run that checked nothing, so
// `orient --no-verify` (every row 'skipped') printed "all N verifiable success
// condition(s) met". A state this function does not know can't satisfy it
// either. `skippedCount` lets a readout say "not checked" instead of "0 met".
//
// `verifiable` counts rows whose state is not 'unverifiable' rather than rows
// carrying a `verify` string. On everything either producer emits those are the
// same set — `evalCondition` returns 'unverifiable' exactly when `!cond.verify`
// and every other state implies a command — so `evalSuccess` is unaffected. The
// state is the better key because this function's other three formulas already
// read state, and a row is what it REPORTS, not what it was declared as.
export function summarizeEvaluated(evaluated) {
  const rows = Array.isArray(evaluated) ? evaluated : [];
  const metCount = rows.filter((c) => c.state === 'met').length;
  const verifiable = rows.filter((c) => c.state !== 'unverifiable').length;
  const pendingCount = rows.filter((c) => c.state === 'pending').length;
  const skippedCount = rows.filter((c) => c.state === 'skipped').length;
  const allMet = verifiable > 0 && metCount === verifiable;
  return { evaluated: rows, metCount, verifiable, pendingCount, skippedCount, allMet };
}

// Evaluate a goal's full success set → the same derivation orient computes.
// runVerify=false returns every verifiable condition as 'skipped' without
// spawning, and `allMet` is then false: nothing was checked.
export function evalSuccess(goal, repoRoot, runVerify) {
  const success = Array.isArray(goal?.success) ? goal.success : [];
  return summarizeEvaluated(success.map((c) => evalCondition(c, repoRoot, runVerify)));
}

function cachePath(repoRoot) {
  return join(pathsFor(repoRoot).statePrjDir, 'success-eval.json');
}

// Persist the last CLI evaluation so the bridge can render real ✓/○/? without
// spawning. `ts` is stamped by the caller (deterministic-friendly). The goal's
// objective + setAt travel with the snapshot so a consumer can tell whether the
// cache still corresponds to the CURRENT goal (a stale cache for a since-changed
// goal is worse than none). Atomic write (temp + rename).
export async function writeSuccessCache(repoRoot, { goal, result, ts }) {
  const dir = pathsFor(repoRoot).statePrjDir;
  await mkdir(dir, { recursive: true });
  const dst = cachePath(repoRoot);
  const tmp = dst + '.tmp';
  const record = {
    _v: SCHEMA_VERSION,
    ts: ts || null,
    objective: goal?.objective || null,
    setAt: goal?.setAt || null,
    metCount: result.metCount,
    verifiable: result.verifiable,
    pendingCount: result.pendingCount,
    allMet: result.allMet,
    // Store only the fields a readout needs — text + state (+ the command so a
    // reader can show what was checked). Drop note/exitCode: transient and can
    // carry subprocess error strings we don't need in a cache.
    conditions: (result.evaluated || []).map((c) => ({
      text: c.text || null, verify: c.verify || null, state: c.state,
    })),
  };
  await writeFile(tmp, JSON.stringify(record, null, 2) + '\n');
  await rename(tmp, dst);
  return record;
}

// Read the last evaluated snapshot, or null if none (no spawn, no shell). The
// bridge's success ✓/○/? comes from here. Callers should treat a null/absent
// cache as "not evaluated yet", not "all pending".
export async function readSuccessCache(repoRoot) {
  try {
    let raw = await readFile(cachePath(repoRoot), 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
    return null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// audit P3 — verification, not actor-witness.
//
// The `.maddu/state/success-eval.json` cache is hand-writable, so a readout that
// renders `allMet` straight from it lets anyone forge "goal met". The authority
// is now the tamper-detecting spine: `orient` appends a VERIFICATION_RAN receipt
// from the in-process eval result, and readouts derive "met" from the LATEST
// success-eval receipt — time-bounded (TTL + future-skew), goal-corroborated
// (objective/setAt must match the current spine goal), and integrity-gated.
// ─────────────────────────────────────────────────────────────────────────────

const SUCCESS_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000; // orient re-evals each fresh session
const FUTURE_SKEW_MS = 5 * 60 * 1000;

// Shared staleness classifier — returns null (fresh) or a reason string. Rejects
// missing/invalid ts, a MATERIALLY-FUTURE ts (beyond a small clock skew), and a
// ts older than the TTL. Used by the success assessor AND the recency gates [R5].
export function isStaleTs(ts, nowMs, { ttlMs, skewMs = FUTURE_SKEW_MS } = {}) {
  const t = ts ? Date.parse(ts) : NaN;
  if (!Number.isFinite(t)) return 'no-ts';
  if (nowMs != null && (t - nowMs) > skewMs) return 'future-ts';
  if (nowMs != null && ttlMs != null && (nowMs - t) > ttlMs) return 'expired';
  return null;
}

// Latest success-eval VERIFICATION_RAN receipt from an event list (or null).
export function latestSuccessReceipt(events) {
  const list = Array.isArray(events) ? events : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (e && e.type === 'VERIFICATION_RAN' && e.data && e.data.kind === 'success-eval') return e;
  }
  return null;
}

// True iff a success-eval VERIFICATION_STARTED occurs AFTER `receipt` in the spine
// and is not referenced by any success-eval RAN — i.e. a later eval was opened but
// never completed (crash / append-failure). "After" is by LIST POSITION (append
// order), not timestamp, so a STARTED sharing the receipt's millisecond still
// counts. The prior receipt's "met" is then stale.
function hasNewerSuccessDangling(events, receipt) {
  const list = Array.isArray(events) ? events : [];
  if (!receipt) return false;
  const receiptIdx = list.indexOf(receipt);
  const referenced = new Set();
  for (const e of list) {
    if (e && e.type === 'VERIFICATION_RAN' && e.data && e.data.kind === 'success-eval' && e.data.startedId) referenced.add(e.data.startedId);
  }
  for (let i = (receiptIdx >= 0 ? receiptIdx + 1 : 0); i < list.length; i++) {
    const e = list[i];
    if (e && e.type === 'VERIFICATION_STARTED' && e.data && e.data.kind === 'success-eval' && !referenced.has(e.id)) return true;
  }
  return false;
}

// Latest spine-integrity gate verdict (GATE_RAN) from an event list (or null).
export function latestIntegrityVerdict(events) {
  const list = Array.isArray(events) ? events : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (e && e.type === 'GATE_RAN' && e.data && e.data.gateId === 'spine-integrity') return e;
  }
  return null;
}

// GET-side integrity resolution (T1/T2) — the bridge never spawns and never
// re-hashes. Three states from what's cheaply observable on a read:
//   'unknown' — a strict-parse error (a malformed line after the last verdict),
//               no verdict, OR the verdict PREDATES the receipt (didn't cover it).
//   'broken'  — the last spine-integrity verdict FAILED.
//   'ok'      — a passing verdict that is at-or-after the receipt.
// The GET is deliberately NON-authoritative: it reports honest timestamps; the
// recency/success GATES (gate context) do the live verified read.
// `covers` is a caller-supplied boolean: does the integrity verdict cover the
// success receipt? The caller computes it by SPINE POSITION (verdict at-or-after
// the receipt), not timestamp, so a same-millisecond verdict appended BEFORE the
// receipt does not falsely count as covering it.
export function resolveGetIntegrity({ parseErrors, integrityVerdict, covers } = {}) {
  if (parseErrors == null || parseErrors > 0) return 'unknown';
  if (!integrityVerdict) return 'unknown';
  const vd = integrityVerdict.data || {};
  // Only an explicit FAIL is 'broken'. A 'warn' verdict (e.g. a pre-cutover
  // legacy fork) is NOT broken — it must not stale a fresh success receipt.
  const failed = vd.status != null ? vd.status === 'fail' : vd.ok === false;
  if (failed) return 'broken';
  // A capped integrity scan didn't cover the whole chain → can't assert 'ok'.
  if (vd.capped === true || (vd.evidence && vd.evidence.capped === true)) return 'unknown';
  if (!covers) return 'unknown'; // verdict does not cover the receipt (predates it)
  return 'ok';
}

// Does `integrityVerdict` cover `receipt` by SPINE POSITION (at-or-after it)?
// Position, not ts, so a same-ms verdict appended before the receipt returns false.
export function integrityCoversReceipt(events, integrityVerdict, receipt) {
  if (!integrityVerdict || !receipt) return false;
  const list = Array.isArray(events) ? events : [];
  return list.indexOf(integrityVerdict) >= list.indexOf(receipt);
}

// Pure staleness assessment of a success receipt against the current goal.
export function assessSuccess(receipt, { goal, nowMs, ttlMs = SUCCESS_RECEIPT_TTL_MS, integrity = 'ok' } = {}) {
  const reasons = [];
  if (!receipt) reasons.push('absent');
  const d = (receipt && receipt.data) || {};
  const tsReason = receipt ? isStaleTs(receipt.ts, nowMs, { ttlMs }) : null;
  if (tsReason) reasons.push(tsReason);
  const goalMatch = !!(receipt && goal &&
    (d.objective ?? null) === (goal.objective ?? null) &&
    (d.setAt ?? null) === (goal.setAt ?? null));
  // A receipt with no CURRENT goal (the goal was cleared) is stale — an old
  // "met" must not render against a goal that no longer exists.
  if (receipt && !goal) reasons.push('goal-changed');
  else if (receipt && goal && !goalMatch) reasons.push('goal-changed');
  // integrity 'broken' (the chain FAILED a live verify, or the last verdict
  // failed) forces STALE — the record can't be trusted. integrity 'unknown' (no
  // integrity verdict has run SINCE this receipt) does NOT force stale: the count
  // still renders but is LABELLED unverified (Codex: "unknown → label unverified,
  // never render as verified"). A forged receipt breaks the hash chain, so the
  // next spine-integrity verdict flips it to 'broken' → stale.
  if (integrity === 'broken') reasons.push('integrity-broken');
  const ageMs = receipt && nowMs != null && Number.isFinite(Date.parse(receipt.ts || ''))
    ? nowMs - Date.parse(receipt.ts) : null;
  return {
    present: !!receipt, stale: reasons.length > 0, staleReasons: reasons,
    goalMatch, integrity, unverified: integrity !== 'ok', ageMs,
  };
}

// The render object every readout uses. When STALE, `allMet` is forced null and
// the counts move under `lastKnown` so no consumer can infer completion via
// `metCount === total` [F2]. When fresh + goal-matched + integrity ok, it renders
// the receipt's ✓/○/? as authoritative.
export function resolveSuccessView(events, { goal, nowMs, ttlMs = SUCCESS_RECEIPT_TTL_MS, integrity = 'ok' } = {}) {
  const receipt = latestSuccessReceipt(events);
  const a = assessSuccess(receipt, { goal, nowMs, ttlMs, integrity });
  // A newer, unpaired success-eval STARTED means a later eval didn't complete →
  // the prior receipt's "met" is stale (an eval-in-progress supersedes it).
  if (receipt && hasNewerSuccessDangling(events, receipt) && !a.staleReasons.includes('eval-incomplete')) {
    a.stale = true;
    a.staleReasons = [...a.staleReasons, 'eval-incomplete'];
  }
  const d = (receipt && receipt.data) || {};
  const conditions = Array.isArray(d.conditions) ? d.conditions : [];
  const total = conditions.length || (Array.isArray(goal?.success) ? goal.success.length : null);
  const base = {
    objective: (goal && goal.objective) ?? d.objective ?? null,
    evaluatedAt: receipt ? receipt.ts : null,
    stale: a.stale,
    staleReasons: a.staleReasons,
    integrity,
    // true when integrity !== 'ok' (unknown OR broken) — the count, if shown, is
    // not confirmed by an integrity verdict at/after the receipt.
    unverified: a.unverified,
    total,
  };
  if (a.stale) {
    return {
      ...base,
      allMet: null, metCount: null, verifiable: null,
      lastKnown: receipt ? {
        allMet: d.allMet ?? null, metCount: d.metCount ?? null,
        verifiable: d.verifiable ?? null, conditions,
      } : null,
    };
  }
  return {
    ...base,
    // Assert allMet:true ONLY when integrity is fully 'ok'. Under 'unknown' (no
    // post-receipt integrity verdict) the count still renders (labelled
    // unverified) but the strongest claim — "all conditions met" — is withheld,
    // so a readout never prints "goal conditions all met" from an unverified receipt.
    allMet: integrity === 'ok' ? (d.allMet ?? null) : null,
    metCount: d.metCount ?? null,
    verifiable: d.verifiable ?? null,
    conditions,
    lastKnown: null,
  };
}

// audit P3 — the success-eval receipt is a STARTED→RAN pair split across the
// evaluation so a crash DURING evalSuccess leaves a dangling STARTED (which
// stales the prior receipt), not a silently-authoritative old "met". orient
// calls recordSuccessEvalStart BEFORE evalSuccess and recordSuccessEvalFinish
// AFTER. Both best-effort: a spine failure never breaks orient.

// Open the eval: append VERIFICATION_STARTED, return its id (or null).
export async function recordSuccessEvalStart(repoRoot, spineLib, { actor = null, lane = null } = {}) {
  const spine = spineLib && spineLib.spine ? spineLib.spine : spineLib;
  if (!spine || !spine.append) return null;
  const T = spine.EVENT_TYPES || {};
  try {
    const started = await spine.append(repoRoot, {
      type: T.VERIFICATION_STARTED || 'VERIFICATION_STARTED', actor, lane,
      data: { kind: 'success-eval', profile: null },
    });
    return (started && started.id) || null;
  } catch { return null; }
}

// Identity of the goal's DECLARED condition plan, for the receipt's direct
// fields. Source is `goal.success` in declaration order — NOT `result.evaluated`
// — so the digest describes what the operator declared, independent of what any
// particular evaluation observed.
//
// Degrades to {} when the digest lib is unavailable (older install) rather than
// emitting a partial identity: an absent field is honest, a wrong digest is not.
// Loaded LAZILY, not as a static import. `maddu upgrade` applies updates to
// EXISTING files before adding NEW ones (commands/upgrade.mjs), so there is a
// window where this file is the new version and acceptance-digest.mjs does not
// exist yet. A static import would make orient, status and the bridge fail to
// load their module graph during that window; a lazy load degrades to omitting
// identity, which is what the fallback below actually promises.
let _digestMod;
async function loadDigest() {
  if (_digestMod === undefined) {
    try { _digestMod = await import('./acceptance-digest.mjs'); }
    catch { _digestMod = null; }
  }
  return _digestMod;
}

async function conditionPlanFields(goal) {
  const mod = await loadDigest();
  if (!mod?.conditionPlanFingerprint) return {};
  const success = Array.isArray(goal?.success) ? goal.success : [];
  try {
    return {
      conditionPlanDigest: mod.conditionPlanFingerprint(success),
      conditionCount: success.length,
    };
  } catch { return {}; }
}

// Close the eval: append the VERIFICATION_RAN receipt referencing `startedId`.
export async function recordSuccessEvalFinish(repoRoot, spineLib, { startedId, goal, result, actor = null, lane = null }) {
  const spine = spineLib && spineLib.spine ? spineLib.spine : spineLib;
  if (!spine || !spine.append || !startedId) return;
  const T = spine.EVENT_TYPES || {};
  try {
    await spine.append(repoRoot, {
      type: T.VERIFICATION_RAN || 'VERIFICATION_RAN', actor, lane,
      data: {
        kind: 'success-eval', startedId, profile: null,
        complete: true, result: 'pass',
        allMet: result.allMet, metCount: result.metCount,
        verifiable: result.verifiable, pendingCount: result.pendingCount,
        objective: (goal && goal.objective) ?? null, setAt: (goal && goal.setAt) ?? null,
        // `conditions` keeps its EXACT existing shape. resolveSuccessView returns
        // these rows verbatim and buildProjectCockpit/buildHandoff serialize them
        // onto /bridge/project-cockpit and /bridge/handoff, so adding row fields
        // would widen two public responses — and rewriting rows would strip
        // legitimate existing extensions. Identity rides the DIRECT fields below
        // instead, where the contract can actually hold it (contractShape only
        // records direct data fields; array items are unconstrained).
        conditions: (result.evaluated || []).map((c) => ({ text: c.text || null, state: c.state })),
        ...(await conditionPlanFields(goal)),
      },
    });
  } catch { /* a dangling STARTED remains → the readout stales the prior receipt */ }
}

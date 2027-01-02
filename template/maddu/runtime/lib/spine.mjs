// Append-only NDJSON event spine.
//
// Layout: <repoRoot>/.maddu/events/000000000001.ndjson, 000000000002.ndjson, …
// Roll segments when the current one exceeds ROLL_BYTES.
//
// Every event has shape:
//   { v: 1, id: 'evt_<ts><rand>', ts: ISO-8601, type: TYPE, actor: id|null, lane: id|null, data: {…} }
//
// IDs are timestamp + 6 hex chars. Monotonic enough for human reading;
// total ordering comes from segment file index + line number.

import { mkdir, readFile, readdir, stat, writeFile, appendFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathsFor } from './paths.mjs';
import { DEFAULT_LANE_CATALOG } from './defaults.mjs';
// Sync-mode (#12c) partitioned append + the canonical line hash live in the
// stdlib-only core so the worker token-wrapper can share them. hashLine is
// re-exported below so verify.mjs / usage.mjs (which import it from here) are
// unaffected.
import { hashLine, readActiveReplicaId, resolveWriteReplica, appendPartitioned, appendFlatChained, readAllPartitioned, resolveIdentityForAppend, writeIdentityCache, publishWsAnchorOnce, appendWsResolutionOnce } from './spine-append-core.mjs';
import { redactDataPayload } from './secret-scan.mjs';
// Mutation-witness credit (buzz-steals S1): every SUCCESSFUL logical append
// credits the active witness context exactly once — counted here (not in the
// core primitives) so the retry loop below can't double-count, and so the
// worker token-wrapper's child-process appends (ALS-invisible by design)
// stay out of the parent's ledger. Import direction is spine → witness only.
import { witnessSpineAppend } from './mutation-witness.mjs';
export { hashLine };

const ROLL_BYTES = 10 * 1024 * 1024;

export const EVENT_TYPES = {
  FRAMEWORK_INSTALLED:  'FRAMEWORK_INSTALLED',
  FRAMEWORK_UPGRADED:   'FRAMEWORK_UPGRADED',
  FRAMEWORK_BOOTED:     'FRAMEWORK_BOOTED',
  DOCTOR_REPORT:        'DOCTOR_REPORT',
  AUDIT_REPORT:         'AUDIT_REPORT',
  SESSION_REGISTERED:   'SESSION_REGISTERED',
  SESSION_HEARTBEAT:    'SESSION_HEARTBEAT',
  SESSION_CLOSED:       'SESSION_CLOSED',
  LANE_CLAIMED:         'LANE_CLAIMED',
  LANE_RELEASED:        'LANE_RELEASED',
  LANE_ADDED:           'LANE_ADDED',
  LANE_REMOVED:         'LANE_REMOVED',
  LANE_DEFAULTS_SET:    'LANE_DEFAULTS_SET',
  LANE_POLICY_SET:      'LANE_POLICY_SET',
  SLICE_STOP:           'SLICE_STOP',
  INBOX_MESSAGE:        'INBOX_MESSAGE',
  APPROVAL_REQUESTED:   'APPROVAL_REQUESTED',
  APPROVAL_DECIDED:     'APPROVAL_DECIDED',
  APPROVAL_POLICY_SET:  'APPROVAL_POLICY_SET',
  MAILBOX_SENT:         'MAILBOX_SENT',
  MAILBOX_READ:         'MAILBOX_READ',
  TASK_CREATED:         'TASK_CREATED',
  TASK_UPDATED:         'TASK_UPDATED',
  TASK_COMPLETED:       'TASK_COMPLETED',
  SKILL_CREATED:        'SKILL_CREATED',
  SKILL_UPDATED:        'SKILL_UPDATED',
  SKILL_DELETED:        'SKILL_DELETED',
  SKILL_APPLIED:        'SKILL_APPLIED',
  WORKER_SPAWNED:       'WORKER_SPAWNED',
  WORKER_HEARTBEAT:     'WORKER_HEARTBEAT',
  WORKER_EXITED:        'WORKER_EXITED',
  WORKER_SPAWN_INTENT:  'WORKER_SPAWN_INTENT',
  WORKER_KILL_REQUESTED: 'WORKER_KILL_REQUESTED',
  WORKER_KILLED:        'WORKER_KILLED',
  WORKER_KILL_FAILED:   'WORKER_KILL_FAILED',
  WORKER_DISMISSED:     'WORKER_DISMISSED',
  RUNTIME_REGISTERED:   'RUNTIME_REGISTERED',
  RUNTIME_DETECTED:     'RUNTIME_DETECTED',
  RUNTIME_REMOVED:      'RUNTIME_REMOVED',
  MCP_REGISTERED:       'MCP_REGISTERED',
  MCP_ENABLED:          'MCP_ENABLED',
  MCP_DISABLED:         'MCP_DISABLED',
  MCP_TESTED:           'MCP_TESTED',
  MCP_REMOVED:          'MCP_REMOVED',
  SCHEDULE_CREATED:     'SCHEDULE_CREATED',
  SCHEDULE_UPDATED:     'SCHEDULE_UPDATED',
  SCHEDULE_REMOVED:     'SCHEDULE_REMOVED',
  SCHEDULE_FIRED:       'SCHEDULE_FIRED',
  CHECKPOINT_CREATED:   'CHECKPOINT_CREATED',
  CHECKPOINT_REMOVED:   'CHECKPOINT_REMOVED',
  CHECKPOINT_WORKTREE_CREATED: 'CHECKPOINT_WORKTREE_CREATED',
  CHECKPOINT_ROLLBACK_REQUESTED: 'CHECKPOINT_ROLLBACK_REQUESTED',
  AUTH_KEY_ADDED:        'AUTH_KEY_ADDED',
  AUTH_KEY_REMOVED:      'AUTH_KEY_REMOVED',
  AUTH_KEY_ROTATED:      'AUTH_KEY_ROTATED',
  AUTH_KEY_RATE_LIMITED: 'AUTH_KEY_RATE_LIMITED',
  IMPORT_ACCEPTED:       'IMPORT_ACCEPTED',
  IMPORT_REJECTED:       'IMPORT_REJECTED',
  PROPOSAL_CREATED:      'PROPOSAL_CREATED',
  PROPOSAL_DECIDED:      'PROPOSAL_DECIDED',
  BOSS_MESSAGE:          'BOSS_MESSAGE',
  TELEGRAM_ENABLED:          'TELEGRAM_ENABLED',
  TELEGRAM_DISABLED:         'TELEGRAM_DISABLED',
  TELEGRAM_ALLOWLIST_SET:    'TELEGRAM_ALLOWLIST_SET',
  TELEGRAM_INBOUND:          'TELEGRAM_INBOUND',
  TELEGRAM_OUTBOUND:         'TELEGRAM_OUTBOUND',
  TELEGRAM_OUTBOUND_FAILED:  'TELEGRAM_OUTBOUND_FAILED',
  TELEGRAM_DROPPED:          'TELEGRAM_DROPPED',
  DISCORD_ENABLED:           'DISCORD_ENABLED',
  DISCORD_DISABLED:          'DISCORD_DISABLED',
  DISCORD_ALLOWLIST_SET:     'DISCORD_ALLOWLIST_SET',
  DISCORD_OUTBOUND:          'DISCORD_OUTBOUND',
  DISCORD_OUTBOUND_FAILED:   'DISCORD_OUTBOUND_FAILED',
  EMAIL_ENABLED:             'EMAIL_ENABLED',
  EMAIL_DISABLED:            'EMAIL_DISABLED',
  EMAIL_CONFIG_SET:          'EMAIL_CONFIG_SET',
  EMAIL_ALLOWLIST_SET:       'EMAIL_ALLOWLIST_SET',
  EMAIL_SENT:                'EMAIL_SENT',
  EMAIL_OUTBOUND_FAILED:     'EMAIL_OUTBOUND_FAILED',
  // Governance layer (reserved; emitted in Phases 1–5)
  FOLLOWUP_OPENED:           'FOLLOWUP_OPENED',
  GATE_RAN:                  'GATE_RAN',
  GOAL_DECLARED:             'GOAL_DECLARED',
  // A declared goal was marked done (or abandoned). Closes the goal lifecycle so
  // a finished goal stops lingering as "the current goal". data: { note, outcome }
  GOAL_COMPLETED:            'GOAL_COMPLETED',
  PENDING_ACTION_DRAINED:    'PENDING_ACTION_DRAINED',
  PENDING_ACTION_ENQUEUED:   'PENDING_ACTION_ENQUEUED',
  PHASE_DECLARED:            'PHASE_DECLARED',
  // Per-phase strictness (v1.91.0) — explicit phase exit; while a phase with
  // a `tier` is active, the effective governance mode escalates to it.
  PHASE_CLEARED:             'PHASE_CLEARED',
  SLICE_FUNCTIONAL_APPROVED: 'SLICE_FUNCTIONAL_APPROVED',
  SLICE_REVIEWED:            'SLICE_REVIEWED',
  SLICE_SCOPE_DECLARED:      'SLICE_SCOPE_DECLARED',
  SLICE_SCOPE_EXPANDED:      'SLICE_SCOPE_EXPANDED',
  SOURCE_HASH_RECOMPUTED:    'SOURCE_HASH_RECOMPUTED',
  TRIGGER_FIRED:             'TRIGGER_FIRED',
  // Agent-native bootstrap (v0.17; emitted in Phases 1–5)
  // SESSION_REGISTERED.data also gains an OPTIONAL `parentSessionId` field
  // for tree provenance — events without it remain valid (forward-compat).
  AGENT_FILE_SYNCED:         'AGENT_FILE_SYNCED',
  SESSION_AUTO_CLOSED:       'SESSION_AUTO_CLOSED',
  SESSION_AUTO_REGISTERED:   'SESSION_AUTO_REGISTERED',
  SESSION_STALE_DETECTED:    'SESSION_STALE_DETECTED',
  // Pre-compaction governance checkpoint (v1.89.0) — written by the PreCompact
  // hook just before Claude Code compacts its context, recording what the
  // durable record held at that moment (last slice-stop, handoff currency).
  COMPACTION_CHECKPOINT:     'COMPACTION_CHECKPOINT',
  // Vendor-memory interop (v1.90.0) — one per fact imported from a vendor
  // tool's own memory store (import-only; carries the full fact for rebuild).
  VENDOR_MEMORY_IMPORTED:    'VENDOR_MEMORY_IMPORTED',
  // No-learning-curve UX shell (v0.18; emitted in Phases 1–5)
  SLASH_COMMANDS_SYNCED:     'SLASH_COMMANDS_SYNCED',
  // Architectural backbone (v0.18 Phase 4) — teams, pipelines, advisors, token ledger.
  TEAM_OPENED:               'TEAM_OPENED',
  TEAM_LANE_ALLOCATED:       'TEAM_LANE_ALLOCATED',
  TEAM_MEMBER_JOINED:        'TEAM_MEMBER_JOINED',
  TEAM_MEMBER_LEFT:          'TEAM_MEMBER_LEFT',
  TEAM_CLOSED:               'TEAM_CLOSED',
  PIPELINE_STARTED:          'PIPELINE_STARTED',
  PIPELINE_STAGE_ENTERED:    'PIPELINE_STAGE_ENTERED',
  PIPELINE_STAGE_EXITED:     'PIPELINE_STAGE_EXITED',
  PIPELINE_COMPLETED:        'PIPELINE_COMPLETED',
  PIPELINE_HALTED:           'PIPELINE_HALTED',
  ADVISOR_INVOKED:           'ADVISOR_INVOKED',
  ADVISOR_ARTIFACT_WRITTEN:  'ADVISOR_ARTIFACT_WRITTEN',
  TOKEN_USAGE_REPORTED:      'TOKEN_USAGE_REPORTED',
  // v0.19 Phase 3 — skill auto-injection. Emitted when `maddu brief
  // --for-agent` (or the agent-context bridge endpoint) appends one or
  // more skill bodies to the orientation digest based on trigger/tag
  // matches. data: { sessionId, triggers, tags, skillIds, totalBytes }.
  SKILL_INJECTED:            'SKILL_INJECTED',
  // A matching skill was NOT injected because its provenance is untrusted
  // (imported without `maddu skill trust`, or no provenance). Closes the
  // load-time half of the imported-skill threat (docs/34 scenario 5): the
  // refusal is witnessed on the spine, not a silent drop.
  // data: { sessionId, reason, refused: [{ id, provenance }] }
  SKILL_INJECTION_REFUSED:   'SKILL_INJECTION_REFUSED',
  // v1.1.0 Phase 1 — default framework tools (git/test/format/lint/install)
  // emit one event per invocation. TOOL_INVOKED at start, TOOL_COMPLETED on
  // exit, TOOL_REFUSED when allowlist or dangerous-form check blocks before
  // spawn. data shape:
  //   TOOL_INVOKED:   { tool, argv, lane, sessionId, mode }
  //   TOOL_COMPLETED: { tool, argv, lane, sessionId, exitCode, durationMs }
  //   TOOL_REFUSED:   { tool, argv, lane, sessionId, reason, detail }
  TOOL_INVOKED:              'TOOL_INVOKED',
  TOOL_COMPLETED:            'TOOL_COMPLETED',
  TOOL_REFUSED:              'TOOL_REFUSED',
  // v1.1.0 Phase 3 — workspace governance tier transitions.
  // data: { from, to, by: sessionId|null, reason }
  GOVERNANCE_MODE_CHANGED:   'GOVERNANCE_MODE_CHANGED',
  // audit P2 — a governance behavior OVERRIDE key was changed (or cleared). The
  // discipline off-switch (`set-override discipline-enforcement off`) rides this
  // so disabling enforcement is always on the record; recorded WRITE-AHEAD (before
  // the config write) so a failed append aborts the change rather than disabling
  // silently. A cleared override is `to:null`. data: { key, from, to, by, reason }
  GOVERNANCE_OVERRIDE_CHANGED: 'GOVERNANCE_OVERRIDE_CHANGED',
  // v1.1.0 Phase 5 — plan persistence + revision.
  // PLAN_CREATED:        { planId, title, phases: [{name, intent}], goal }
  // PLAN_PHASE_ADDED:    { planId, name, intent, at }
  // PLAN_PHASE_COMPLETED:{ planId, name, summary }
  // PLAN_PHASE_BLOCKED:  { planId, name, reason }
  // PLAN_REVISED:        { planId, by, diff: { added, removed, modified } }
  // PLAN_COMPLETED:      { planId }
  // PLAN_CANCELLED:      { planId, reason }
  PLAN_CREATED:              'PLAN_CREATED',
  PLAN_PHASE_ADDED:          'PLAN_PHASE_ADDED',
  PLAN_PHASE_COMPLETED:      'PLAN_PHASE_COMPLETED',
  PLAN_PHASE_BLOCKED:        'PLAN_PHASE_BLOCKED',
  PLAN_REVISED:              'PLAN_REVISED',
  PLAN_COMPLETED:            'PLAN_COMPLETED',
  PLAN_CANCELLED:            'PLAN_CANCELLED',
  // v1.1.0 Phase 6 — loops (ralph + plan-loop).
  // data: { loopId, kind: 'ralph'|'plan-loop', goal, iter?, maxIter?, cooldownMs?, reason? }
  LOOP_STARTED:              'LOOP_STARTED',
  LOOP_ITERATION_STARTED:    'LOOP_ITERATION_STARTED',
  LOOP_ITERATION_COMPLETED:  'LOOP_ITERATION_COMPLETED',
  LOOP_HALTED:               'LOOP_HALTED',
  LOOP_COMPLETED:            'LOOP_COMPLETED',
  // v1.1.0 Phase 7 — coordinator primitive (runtime-agnostic).
  // data: { coordinatorId, planId, phase?, iter?, runtime?, reason? }
  COORDINATOR_STARTED:        'COORDINATOR_STARTED',
  COORDINATOR_PHASE_STARTED:  'COORDINATOR_PHASE_STARTED',
  COORDINATOR_PHASE_COMPLETED:'COORDINATOR_PHASE_COMPLETED',
  COORDINATOR_HALTED:         'COORDINATOR_HALTED',
  COORDINATOR_COMPLETED:      'COORDINATOR_COMPLETED',
  // v1.1.0 Phase 8 — lane force-claim discipline + skill candidates.
  // LANE_CLAIM_FORCED: { lane, priorSessionId, by, focus, reason }
  // SKILL_CANDIDATE_*: { hash, tags, examples, decided?, reason? }
  LANE_CLAIM_FORCED:          'LANE_CLAIM_FORCED',
  SKILL_CANDIDATE_DETECTED:   'SKILL_CANDIDATE_DETECTED',
  SKILL_CANDIDATE_APPROVED:   'SKILL_CANDIDATE_APPROVED',
  SKILL_CANDIDATE_REJECTED:   'SKILL_CANDIDATE_REJECTED',
  // v1.2.0 Phase 1 — supply-chain trust audit + pinning. Append-only.
  //   TRUST_AUDIT_RAN:        { audited:N, freshDays, warns, fails, cacheHit }
  //   TRUST_PIN_ADDED:        { name, version, sha256? }
  //   TRUST_PIN_REMOVED:      { name }
  //   TRUST_VIOLATION_DETECTED: { kind, pkg, expected?, actual?, detail }
  TRUST_AUDIT_RAN:            'TRUST_AUDIT_RAN',
  TRUST_PIN_ADDED:            'TRUST_PIN_ADDED',
  TRUST_PIN_REMOVED:          'TRUST_PIN_REMOVED',
  TRUST_VIOLATION_DETECTED:   'TRUST_VIOLATION_DETECTED',
  // v1.2.0 Phase 2 — MCP provenance + worker env allowlist.
  //   MCP_PROVENANCE_VERIFIED: { template, sha256 }
  //   MCP_PROVENANCE_MISMATCH: { template, expected, actual, detail }
  //   MCP_APPROVAL_GRANTED:    { name, by }
  //   WORKER_ENV_FILTERED:     { workerId, lane, allowed:N, denied:[KEYS_ONLY], deniedSecretCount }
  MCP_PROVENANCE_VERIFIED:    'MCP_PROVENANCE_VERIFIED',
  MCP_PROVENANCE_MISMATCH:    'MCP_PROVENANCE_MISMATCH',
  MCP_APPROVAL_GRANTED:       'MCP_APPROVAL_GRANTED',
  WORKER_ENV_FILTERED:        'WORKER_ENV_FILTERED',
  // v1.2.0 Phase 3 — secret detection in tool argv.
  //   SECRET_DETECTED_IN_ARGV: { tool, pattern_type, argv_index, override? }
  //   override is set to 'operator-allowed-secret' when the operator
  //   passed `--allow-secret` to bypass the refusal. The raw matched
  //   value is NEVER stored in the event payload — only pattern_type
  //   + argv_index.
  SECRET_DETECTED_IN_ARGV:    'SECRET_DETECTED_IN_ARGV',
  // v1.2.0 Phase 4 — skill provenance enforcement.
  //   SKILL_IMPORTED:           { source, sha256, trusted, dest }
  //   SKILL_TRUSTED:            { id }
  SKILL_IMPORTED:             'SKILL_IMPORTED',
  SKILL_TRUSTED:              'SKILL_TRUSTED',
  // v1.6.0 — curated cross-session handoff. The operator/agent's "▶ RESUME HERE"
  // narrative (next slice, blockers, queue, decisions-pending). Latest wins.
  //   HANDOFF_SET: { body, by }
  HANDOFF_SET:                'HANDOFF_SET',
  // v1.9.0 — failure-learning (`maddu learn`). Mine Claude Code session
  // transcripts for failed tool calls paired with the later success that
  // resolved them, judge the pairs in a spawned worker (provider SDK lives in
  // the subprocess, never in core), and write typed corrections to two
  // destinations. The parent process is the ONLY spine writer.
  //   LEARN_MINED:              { mined, paired, candidates, slug, since }
  //   LEARN_DIGEST_WRITTEN:     { digestPath, candidates }  (no-provider fallback)
  //   LEARN_JUDGED:             { candidateId, category, verdict, destination, workerId }
  //   LEARN_CORRECTION_WRITTEN: { correctionId, category, destination:'agent-file'|'memory', target }
  LEARN_MINED:                'LEARN_MINED',
  LEARN_DIGEST_WRITTEN:       'LEARN_DIGEST_WRITTEN',
  LEARN_JUDGED:               'LEARN_JUDGED',
  LEARN_CORRECTION_WRITTEN:   'LEARN_CORRECTION_WRITTEN',
  // v1.9.0 — memory supersession chains. When a fact changes, a new fact
  // carries `supersedes:<priorFactId>` and this event records the link so the
  // chain survives a `rebuildMemory` replay (events are the source of truth).
  //   MEMORY_FACT_SUPERSEDED: { factId, supersedes, kind, reason }
  MEMORY_FACT_SUPERSEDED:     'MEMORY_FACT_SUPERSEDED',
  // v1.115.0 (memory-recall track) — fact trust states. Every extracted fact
  // starts implicitly `asserted` (no event). Operator approval flips it
  // injectable; revocation excludes it from recall. Trust lives on the spine
  // so it survives a rebuildMemory replay and is never inferred from the
  // fact's kind, actor, or hash-chain membership.
  //   MEMORY_FACT_APPROVED: { factId, kind, reason }
  //   MEMORY_FACT_REVOKED:  { factId, kind, reason }
  MEMORY_FACT_APPROVED:       'MEMORY_FACT_APPROVED',
  MEMORY_FACT_REVOKED:        'MEMORY_FACT_REVOKED',
  // v1.115.0 (memory-recall track) — bounded recall injection witnesses,
  // mirroring SKILL_INJECTED / SKILL_INJECTION_REFUSED. One MEMORY_INJECTED
  // per `brief --for-agent` call that feeds ≥1 approved fact; one
  // MEMORY_INJECTION_REFUSED when ≥1 context-relevant fact was withheld for
  // trust reasons (witnessed, never silently dropped). The critical
  // `memory-injection-bounded` gate re-verifies every MEMORY_INJECTED row.
  //   MEMORY_INJECTED:          { sessionId, factIds, totalBytes, query, lane }
  //   MEMORY_INJECTION_REFUSED: { sessionId, reason, refused }
  MEMORY_INJECTED:            'MEMORY_INJECTED',
  MEMORY_INJECTION_REFUSED:   'MEMORY_INJECTION_REFUSED',
  // v1.9.0 — reversible briefings (retrieve-on-demand / CCR). A curated
  // orient/handoff briefing persists its full original so dropped detail stays
  // retrievable via `maddu learn retrieve <briefingId>`.
  //   BRIEFING_CURATED: { briefingId, kind:'orient'|'handoff', originalRef, dropped }
  BRIEFING_CURATED:           'BRIEFING_CURATED',
  // v1.13.0 (A3) — bridge loopback origin enforcement. The bridge serves the
  // cockpit over 127.0.0.1; a malicious web page can reach it via DNS
  // rebinding (resolving its own hostname to loopback) and drive endpoints
  // that mutate the spine. The bridge rejects any request whose Host/Origin
  // hostname is not loopback with 403, and records the rejection here (rate-
  // limited per offending origin to avoid spine flooding). data:
  //   { reason:'host'|'origin', host, origin, path, method }
  BRIDGE_ORIGIN_REJECTED:     'BRIDGE_ORIGIN_REJECTED',
  // v1.98.0 (audit P0b) — a bridge request selected a workspace other than the
  // active one (via the X-Maddu-Workspace header, incl. the `_all` fan-out).
  // Cross-repo access is authorized by the capability token but always recorded
  // (rate-limited per workspace+path) so one repo reaching into another's spine
  // is on the record. data: { workspace, active, method, path }
  BRIDGE_CROSS_WORKSPACE:     'BRIDGE_CROSS_WORKSPACE',
  // audit P1 — chain-local tamper-detection cutover anchor. Seeded into a
  // freshly-minted sync partition (spine sync init) so the verifier holds that
  // partition to the post-cutover strict rules even without a migrated FRAMEWORK
  // marker. data: { version }
  SPINE_CUTOVER:              'SPINE_CUTOVER',
  WS_IDENTITY_ANCHORED:       'WS_IDENTITY_ANCHORED',
  WS_IDENTITY_RESOLVED:       'WS_IDENTITY_RESOLVED',
  // audit P2 — self-discipline honesty. A mutating tool was let through WITHOUT a
  // discipline check (enforcement off, a self-disable attempt, or the enforcement
  // hook uninstalled), so a bypass always leaves a witness. Emitted best-effort at
  // the hook-handler seam (discipline.mjs stays spine-less). data:
  //   { reason, tool, sessionId, enforcement, blocked? }
  DISCIPLINE_SKIPPED:         'DISCIPLINE_SKIPPED',
  DISCIPLINE_DENIED:          'DISCIPLINE_DENIED',
  MUTATION_UNWITNESSED:       'MUTATION_UNWITNESSED',
  // audit P2 — the discipline enforcement path threw and fell open. Recording the
  // failure keeps a silent fail-open from hiding a persistent enforcement bug.
  // data: { reason, tool, sessionId }
  ENFORCEMENT_ERROR:          'ENFORCEMENT_ERROR',
  // audit P3 — verification is not actor-witness. A verification run (a goal
  // success-eval, a project/self test, or a heavy suite) is OPENED here, BEFORE
  // it runs, so a crash/append-failure leaves a dangling attempt with no receipt
  // (the recency gates read that as non-green rather than trusting a stale pass).
  // Its id is the attemptId a paired VERIFICATION_RAN references. data:
  //   { kind, profile }  kind ∈ success-eval|project-test|self-test|stress|upgrade-matrix
  VERIFICATION_STARTED:       'VERIFICATION_STARTED',
  // audit P3 — the verification RECEIPT, appended from the runner's IN-PROCESS
  // result (never a re-read state file), so the witness is the tamper-detecting
  // spine, not a hand-writable projection. Every RAN references exactly one
  // preceding kind+profile-matched VERIFICATION_STARTED. data:
  //   { kind, startedId, profile, complete, result:'pass'|'fail', counts?,
  //     // success-eval only: allMet, metCount, verifiable, pendingCount,
  //     //   objective, setAt, conditions:[{text,state}] }
  VERIFICATION_RAN:           'VERIFICATION_RAN',
  // witness PR 4 (contract 1.10.0) — `maddu spine anchor` stamped a canonical
  // payload (receipt digest + subject SHA + spine position + chain head) into
  // the OpenTimestamps calendars. The proof completes hours later when Bitcoin
  // confirms; local pending/complete status is NEVER assurance evidence — only
  // an operator-run Bitcoin-backed `ots verify` at consume time is. data:
  //   { seq, payload_digest, calendars: [urls], proof_files: [{path, digest}] }
  ANCHOR_STAMPED:             'ANCHOR_STAMPED',
  // witness PR 4 — `maddu spine anchor --upgrade` changed a proof file
  // (partial calendar merge or a completed Bitcoin attestation). Emitted only
  // when the proof bytes actually changed; a no-op pending poll is silent.
  // data: { seq, payload_digest, complete, proof_files: [{path, digest}] }
  ANCHOR_UPGRADED:            'ANCHOR_UPGRADED',
  // witness PR 4 (producer ships in PR 6a) — an OPERATOR-run consume ceremony
  // recorded an assurance assessment. Ledger convenience ONLY: no projection or
  // gate may treat it as proof, and every consumer labels it non-authoritative.
  // Per-level REQUIRED evidence shapes are enforced by the producer via
  // spine-anchor.mjs validateAssuranceEvidence. data:
  //   { subject_sha, receipt_digest, level, evidence, assessed_by, note? }
  ASSURANCE_ASSESSED:         'ASSURANCE_ASSESSED',
  // v1.15.0 — `maddu blueprint --distill` spawned a provider CLI (subprocess,
  // hard rule #5) to rewrite the deterministic skeleton into prose. Recorded on
  // success only; an unmet auth gate or worker failure falls back to the
  // deterministic export and emits nothing. data:
  //   { runtime, provider, slug, skeletonBytes, distilledBytes, outPath }
  BLUEPRINT_DISTILLED:        'BLUEPRINT_DISTILLED',
  // v1.17.0 — `maddu debt` scanned the source tree for deliberate-shortcut
  // markers (`maddu-debt: <what>. ceiling: <limit>. upgrade: <trigger>.`) and
  // wrote the derived ledger to .maddu/state/debt-ledger.json. Read-only over
  // the source tree (not spine-derived); this event is the spine record of the
  // scan. data: { markers, noTrigger, files, ledgerPath }
  DEBT_SCANNED:               'DEBT_SCANNED',
  // v1.18.0 — `maddu architecture scan` compared the declared architecture
  // contract (.maddu/config/architecture.json) against the observed code import
  // graph and recorded the drift. Read-only over the source tree; this event is
  // the spine record + the trend signal. data:
  //   { modules, edges, forbidden, cycles, undeclared, uncovered, driftScore,
  //     failOn, newViolations, blocking }
  ARCHITECTURE_SCANNED:       'ARCHITECTURE_SCANNED',
  // Focus Director (maddu focus) — domain-blind trajectory instrument. The
  // deterministic per-turn tagger scores the pilot's drift vs the declared
  // goal and (only on sustained, un-returned divergence) a cheap worker writes
  // a flag carrying a swap/revert/continue choice. Consumed by the focus{}
  // projection slot; emitted by focus-trigger (fires on SESSION_HEARTBEAT +
  // SLICE_STOP). data shapes:
  //   FOCUS_TAGGED:   { tag:'toward'|'lateral'|'away', distanceScore, signals, goalSetAt }
  //   DRIFT_FLAGGED:  { reason, runs, menu:['swap','revert','continue'], workerId?, cleared? }
  FOCUS_TAGGED:               'FOCUS_TAGGED',
  DRIFT_FLAGGED:              'DRIFT_FLAGGED',

  // Earned autonomy (maddu autonomy, roadmap #11) — deterministic per-lane
  // trust score over the verified record; RECOMMEND-ONLY (never writes
  // governance config). Frozen data shapes (schemaVersion 1) in
  // docs/research/earned-autonomy-proposal.md. Both are report/meta events —
  // the scorer ignores them, so scoring never feeds on itself.
  //   AUTONOMY_SCORED:         { schemaVersion, asOf, attribution, configHash, totalSlices, lanes:[{lane, clean, cleanCapped, dirty, neutral, unwitnessed, total, n, coverage, wilson, rung}] }
  //   AUTONOMY_RECOMMENDATION: { schemaVersion, asOf, lane, fromRung, toRung, wilson, n, coverage, recommendation, muted, mutedReason, configHash }
  AUTONOMY_SCORED:            'AUTONOMY_SCORED',
  AUTONOMY_RECOMMENDATION:    'AUTONOMY_RECOMMENDATION',

  // Lane worktrees (roadmap #12a) — a worktree ATTACHMENT binds a lane claim
  // to an isolated git-worktree checkout under .maddu/worktrees/<lane>/.
  // Frozen data shapes (schemaVersion 1) in
  // docs/research/competitive-response-proposal.md; verifier rules in
  // verify.mjs (orphan/duplicate detach, live-path reuse, claim-ref
  // presence). Emitted by the attach/release flow (phase 4+); registered and
  // verifier-covered FIRST so no unshaped event can ever land on a spine.
  //   WORKTREE_ATTACHED: { schemaVersion, attachmentId, claimEventId, lane, session,
  //                        pathRepoRel, pathAbs, branchRef, baseRef, baseHeadAtAttach,
  //                        created, reused, dirty, gitCommonDir, platform }
  //   WORKTREE_DETACHING: { schemaVersion, intentId, attachmentId, lane, pathRepoRel,
  //                        worktreeInstanceId, disposition: merged|abandoned,
  //                        integrationRef, integrationHead, branchHead,
  //                        ancestorCheck, dirtyAtDetach, reason }  ← PR-D durable
  //                        detach intent (removing dispositions only); appended
  //                        AFTER authorization, BEFORE git removal, so a crash
  //                        between is recoverable. readAttachments IGNORES it
  //                        (the attachment stays live until WORKTREE_DETACHED).
  //   WORKTREE_DETACHED: { schemaVersion, attachmentId, lane, pathRepoRel,
  //                        disposition: merged|abandoned|kept|orphaned,
  //                        branchHead, integrationRef, integrationHead,
  //                        ancestorCheck: pass|fail|skipped, dirtyAtDetach, reason,
  //                        worktreeInstanceId?, recoveryActor?, attachmentOwner? }
  WORKTREE_ATTACHED:          'WORKTREE_ATTACHED',
  WORKTREE_DETACHING:         'WORKTREE_DETACHING',
  WORKTREE_DETACHED:          'WORKTREE_DETACHED',
  // SLM-governance p2 (plan pln_20260706133422_0f60, contract 1.1.0) — the
  // MODEL_ family: Máddu governs an SLM factory's record (hash-pinned
  // manifests via lib/model-manifests.mjs ingest), never the training.
  // Design: docs/research/slm-governance-design.md §5. All 11 carry
  // data.schemaVersion:1; manifest-backed ones carry manifestPath +
  // manifestHash (pinned). Verifier rules in verify.mjs; emitted by
  // `maddu model` (phase 3) — registered and verifier-covered FIRST so no
  // unshaped event can ever land on a spine.
  MODEL_DATASET_SNAPSHOT_RECORDED: 'MODEL_DATASET_SNAPSHOT_RECORDED',
  MODEL_TRAINING_RUN_STARTED:   'MODEL_TRAINING_RUN_STARTED',
  MODEL_TRAINING_RUN_COMPLETED: 'MODEL_TRAINING_RUN_COMPLETED',
  MODEL_CHECKPOINT_REGISTERED:  'MODEL_CHECKPOINT_REGISTERED',
  MODEL_EVAL_RAN:               'MODEL_EVAL_RAN',
  MODEL_REGRESSION_FOUND:       'MODEL_REGRESSION_FOUND',
  MODEL_REGRESSION_ACKNOWLEDGED: 'MODEL_REGRESSION_ACKNOWLEDGED',
  MODEL_PROMOTION_PROPOSED:     'MODEL_PROMOTION_PROPOSED',
  MODEL_PROMOTION_APPROVED:     'MODEL_PROMOTION_APPROVED',
  MODEL_RELEASED:               'MODEL_RELEASED',
  MODEL_ROLLED_BACK:            'MODEL_ROLLED_BACK',
  // Harness-parity PR1 — `maddu runtime doctor` compared the repo-versioned
  // capability manifest (lib/harness-capabilities.mjs) against what is
  // actually installed, and this is the reading. An OBSERVATION, never an
  // enforcement receipt: `status` is 'verified' only when the detected CLI
  // version falls inside the window the manifest's review actually covered,
  // and 'assumed' (with a `drift` reason) whenever it does not — a claim is
  // never upgraded by observing it.
  //   data: { harness, status, cliVersion, manifestVersion, capabilities,
  //           enforcementCeiling, drift, probeFailure, volatile, configPath,
  //           configs: [{ path, status }], workRoot }
  HARNESS_CAPABILITY_OBSERVED:  'HARNESS_CAPABILITY_OBSERVED',
  // v1.154.0 — `maddu spine acknowledge --parent-session <sid> --reason "…"`: an
  // operator's recorded judgment that EARLIER session registrations name a
  // parentSessionId this spine never registered (the ambient
  // MADDU_PARENT_SESSION_ID leaked in from another repo before the v1.112.0 CP5
  // guard). The spine is append-only, so without this the verifier's
  // unknown_parent_session FAIL is permanent. verify downgrades exactly the
  // listed references that PRECEDE the event to a WARN naming it — never a
  // later one, never any other issue kind. Frozen data shape (schemaVersion 1):
  //   { schemaVersion, parentSessionId, eventIds: [evt_…], reason }
  SESSION_PARENT_ACKNOWLEDGED:  'SESSION_PARENT_ACKNOWLEDGED',
  // v1.157.0 (system1 U3) — the operator judged an output or left a note. Host
  // projects emit it (Máddu ships no producer); before it existed they rode
  // INBOX_MESSAGE with private `kind` values no other spine reader knew. The
  // producer names the feedback text by digest instead of carrying it, so the
  // text can be erased later without touching append-only history (append
  // does not check this; it is the producer's obligation):
  //   { kind, target?, verdict?, digest, tags? }
  OPERATOR_FEEDBACK:            'OPERATOR_FEEDBACK'
};

export const STUCK_THRESHOLD_MS = 15000;

// Canonical Máddu id factory: `<prefix>_<ts14>_<hex>`.
//   prefix : short type tag (evt, ses, tsk, skl, wrk, …).
//   ts     : ISO timestamp to derive the 14-char compact stamp from;
//            defaults to now. Pass the event's own ts for evt ids so the
//            id and the event timestamp line up.
//   bytes  : entropy width. Defaults to 3 (6 hex chars) — the spine/event
//            convention. A few short-lived ids (plans, loops, coordinators)
//            historically use 2 bytes (4 hex chars); they pass bytes=2 so
//            their exact format is preserved.
// The ID FORMAT (ts14 + hex entropy) is load-bearing — spine data keys on
// prefixes and shape — so it must not change. Every local newId/genId
// across commands/ and runtime/lib/ should route through this.
export function makeId(prefix, ts = new Date().toISOString(), bytes = 3) {
  const t = ts.replace(/[-:T.Z]/g, '').slice(0, 14);
  const r = randomBytes(bytes).toString('hex');
  return `${prefix}_${t}_${r}`;
}

function genId(ts) { return makeId('evt', ts); }

function genSessionId() { return makeId('ses'); }

// ── Session-id grammars (PR-A, v1.111.0) ────────────────────────────────────
// Typed PREDICATES, never bare regexes: JS regex .test() coerces non-strings,
// so a bare `--id` flag (boolean true), a number, or an array would pass a
// naked regex. Every check requires `typeof === 'string'` first.
//
//   isSid    — STRICT. Gates ids we CREATE (registration) and ids we
//              INTERPOLATE into shell-adjacent surfaces (CLAUDE_ENV_FILE
//              export line, additionalContext export recommendation). Every
//              id genSessionId has ever produced conforms.
//   isRefId  — RELAXED. Gates ids we REFERENCE at external input boundaries
//              (validated per-surface; spine-derived ids are trusted by the
//              lifecycle helpers, which verify existence themselves).
//              Filename-safe, shell-metacharacter-free, admits legacy shapes.
//   isClaudeId — the `claude:<id>` counter-key fallback's id component.
// SSOT relocated to id-grammar.mjs (PR-B) — a stdlib-only, dependency-free
// module so standalone code (the worker token-wrapper, telemetry) can share the
// grammar WITHOUT importing the full spine. Re-exported here so every existing
// `from './spine.mjs'` predicate importer (verify.mjs, discipline.mjs, the hook
// chain, …) is byte-for-byte unaffected. New symbols (isClaimLane,
// InvalidExplicitId, envActingSid, normalizeParentId) ride the same door.
export {
  SID_RE, SID_REF_RE, CLAUDE_ID_RE, isSid, isRefId, isClaudeId,
  isClaimLane, InvalidExplicitId, envActingSid, normalizeParentId,
} from './id-grammar.mjs';

export function genTaskId() { return makeId('tsk'); }

export function genSkillId() { return makeId('skl'); }

export function genWorkerId() { return makeId('wrk'); }

async function ensureDirs(paths) {
  await mkdir(paths.state, { recursive: true });
  await mkdir(paths.events, { recursive: true });
  await mkdir(paths.statePrjDir, { recursive: true });
  await mkdir(paths.sessions, { recursive: true });
  await mkdir(paths.lanes, { recursive: true });
  await mkdir(paths.inbox, { recursive: true });
  await mkdir(paths.archive, { recursive: true });
}

async function ensureCatalog(paths) {
  try {
    await stat(paths.laneCatalog);
  } catch {
    await writeFile(paths.laneCatalog, JSON.stringify(DEFAULT_LANE_CATALOG, null, 2) + '\n');
  }
  try {
    await stat(paths.laneClaims);
  } catch {
    await writeFile(paths.laneClaims, JSON.stringify({ schemaVersion: 1, claims: [] }, null, 2) + '\n');
  }
}

async function listSegments(paths) {
  try {
    const files = await readdir(paths.events);
    return files.filter((f) => /^\d{12}\.ndjson$/.test(f)).sort();
  } catch {
    return [];
  }
}

async function currentSegment(paths) {
  const segs = await listSegments(paths);
  if (segs.length === 0) {
    const name = '000000000001.ndjson';
    await writeFile(join(paths.events, name), '');
    return name;
  }
  const last = segs[segs.length - 1];
  const st = await stat(join(paths.events, last));
  if (st.size < ROLL_BYTES) return last;
  // Roll.
  const next = String(parseInt(last.split('.')[0], 10) + 1).padStart(12, '0') + '.ndjson';
  await writeFile(join(paths.events, next), '');
  return next;
}

export async function ensureSpine(repoRoot) {
  const paths = pathsFor(repoRoot);
  await ensureDirs(paths);
  await ensureCatalog(paths);
  return paths;
}

// ── Tamper-detection: forward `prev_hash` chain (v1.14.0) ──
//
// Each event carries `prev_hash` = the SHA-256 of the EXACT stored line of the
// immediately-preceding event (the literal NDJSON line, trailing CR stripped so
// a CRLF-normalized copy verifies identically). Hashing the stored line — not a
// re-serialization — sidesteps any canonical-JSON ambiguity: the bytes on disk
// are the same on every machine. The genesis event (empty spine) carries
// `prev_hash: null`. `maddu spine verify` recomputes the chain and flags the
// first link that doesn't match (history altered, or an event inserted/removed).
// Forward-only: events written before v1.14.0 have no `prev_hash`; the chain is
// only checked from the first event that has one, so no migration is needed.
// Both this writer and the verifier import `hashLine` so they can never drift.
// (Definition moved to spine-append-core.mjs; re-exported at the top of this file.)

// Return the exact stored text of the last non-empty event line across all
// segments, or null for an empty spine. Tail-reads (≤64 KB) so the cost stays
// flat regardless of segment size — a single event line is always well under
// that, so the final complete line is captured even from a 10 MB segment.
async function lastEventLine(paths) {
  const segs = await listSegments(paths);
  for (let i = segs.length - 1; i >= 0; i--) {
    const p = join(paths.events, segs[i]);
    let st;
    try { st = await stat(p); } catch { continue; }
    if (st.size === 0) continue;
    const readLen = Math.min(st.size, 65536);
    const fh = await open(p, 'r');
    try {
      const buf = Buffer.alloc(readLen);
      await fh.read(buf, 0, readLen, st.size - readLen);
      const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
      if (lines.length) return lines[lines.length - 1];
    } finally { await fh.close(); }
    // Pathological: a single line longer than 64 KB — fall back to a full read.
    const lines = (await readFile(p, 'utf8')).split('\n').filter((l) => l.trim());
    if (lines.length) return lines[lines.length - 1];
  }
  return null;
}

// ── ACKNOWLEDGEMENT LEVEL (v1.141.0, P0 audit A2-004 / A5-003) ──
//
// A resolved append() — and the primitives beneath it, appendFlatChained() and
// appendPartitioned() in spine-append-core.mjs — means the stored line was
// handed to the operating system: the O_APPEND write(2) completed and the append
// lock was released. Nothing on this path calls fsync/fdatasync. The record
// therefore survives the death of THIS PROCESS (the bytes sit in the OS page
// cache), but NOT a kernel crash or power loss before the OS flushes them — and
// no signal distinguishes those outcomes afterwards: a fully-written line lost by
// the OS is byte-indistinguishable from a legitimately shorter chain. The
// torn-tail detector (lastEventLineInDir / verify's torn_trailing_line) covers
// the OTHER failure — a write interrupted mid-syscall that left an unterminated
// final line — never a completed-then-lost one. This is the honest contract of a
// local, files-only, git-versioned development spine. A caller that needs a
// stronger level (a product-runtime evidence store) adds its own durable
// acknowledgement rather than assuming one here — docs/57-product-runtime-rfc.md
// ADR-003 and ADR-011.
//
// `maxWaitMs` bounds how long the APPEND LOCK is waited for, not the write.
// Default Infinity — every existing caller is unchanged. A caller that must
// stay responsive (the PreToolUse denial witness) passes a bound so a lock
// held by a live process makes the append GIVE UP BEFORE IT STARTS WRITING,
// rather than being abandoned part-way through one.
export async function append(repoRoot, { type, actor = null, lane = null, data = {}, triggered_by = null }, { maxWaitMs = Infinity } = {}) {
  if (!EVENT_TYPES[type]) {
    throw new Error(`unknown event type: ${type}`);
  }
  // Write-boundary payload sweep: every emit site funnels through here, so a
  // secret-shaped value in caller/agent/worker-supplied free text is redacted
  // BEFORE the line is built — prev_hash chains over the stored (redacted)
  // bytes on both the flat and partitioned branches, and the ENOENT-retry
  // reuses the same already-swept `ev`. Clean data passes through by
  // reference (no clone, identical return value). Scope: `data` only —
  // actor/lane/triggered_by carry ids by construction.
  data = redactDataPayload(data);
  const paths = await ensureSpine(repoRoot);

  // ── Workspace identity (S2): pre-stamp gate + stamping ──
  // The two ws-authority event types are ws-less BY PROTOCOL (the anchor
  // precedes stamping; the resolution must be appendable WHILE conflicted) —
  // but neither is a free pass (diff-funnel r1-F2):
  //   WS_IDENTITY_ANCHORED — internal bootstrap capability ONLY. The public
  //     API refuses it outright: anchors are published exclusively by the
  //     needAnchor recursion below and by sync-init's core-primitive path.
  //   WS_IDENTITY_RESOLVED — validated HERE against a fresh re-read of the
  //     current anchor set: there must BE an unresolved conflict, `selected`
  //     must be an existing conflicting identity, and the binding must
  //     deep-equal the canonical anchor tuple list (validateResolutionBinding
  //     — exact {eventId, genesisHash, spineIdentity} tuples, canonical
  //     order, no extras).
  // Everything else resolves the identity:
  //   conflict → refuse with a stable code (Codex plan r6 advisory 1) so the
  //     dispatcher's ceremony exception can key on it;
  //   needAnchor → publish WS_IDENTITY_ANCHORED first (once), then stamp;
  //   bootstrap → this IS the genesis line; it stays ws-less (self-reference).
  let wsStamp = null;
  const WS_AUTHORITY_TYPE = type === EVENT_TYPES.WS_IDENTITY_ANCHORED || type === EVENT_TYPES.WS_IDENTITY_RESOLVED;
  if (WS_AUTHORITY_TYPE) {
    if (type === EVENT_TYPES.WS_IDENTITY_ANCHORED) {
      // Anchors are published ONLY by the serialized bootstrap
      // (publishWsAnchorOnce below / sync-init's core-primitive path) —
      // never through the public API, and never at all while conflicted.
      const err = new Error('spine append: WS_IDENTITY_ANCHORED is published only by the identity bootstrap, never by callers');
      err.code = 'WS_ANCHOR_RESTRICTED';
      throw err;
    }
    // WS_IDENTITY_RESOLVED is validated + appended ATOMICALLY under the
    // write funnel's lock (appendWsResolutionOnce below, after the envelope
    // is built) — validating here, outside the lock, would let concurrent
    // ceremonies race the same conflict (diff-funnel r2-F4).
    // Both types append ws-less with NO recursive identity resolution.
  } else {
    // Wait out any in-flight `spine sync init` BEFORE resolving identity
    // (duplicate-anchor race: an append resolving mid-migration sees an
    // anchorless partial partition, takes `needAnchor`, and would publish a
    // second anchor after the init publishes its own — resolveWriteReplica
    // already embodies the wait-for-activation law, so reuse it; a genuine
    // stall surfaces as the same refusal the write path below would give).
    // The gate is a small RETRY LOOP: a sync-init can complete BETWEEN the
    // funnel resolution and the identity resolution (neither holds a lock),
    // leaving `wGate` stale — mid-transition outcomes (needAnchor/refuse)
    // whose funnel has since changed re-run the gate against the settled
    // world instead of failing on a snapshot that no longer exists.
    let wGate, idr;
    for (let gateTry = 0; ; gateTry++) {
      wGate = await resolveWriteReplica(repoRoot);
      if (wGate.pending) {
        throw new Error('spine append: a `spine sync init` migration is pending/stalled — re-run `maddu spine sync init`, then retry');
      }
      if (wGate.unattached) {
        // r7-F1: sync partitions without a replica identity (a fresh clone).
        // Refuse EVERY write — a flat append here is never Git-carried.
        const err = new Error('spine append: this checkout has sync partitions but no replica identity — run `maddu spine sync init` first');
        err.code = 'REPLICA_UNATTACHED';
        throw err;
      }
      idr = await resolveIdentityForAppend(repoRoot);
      if ((idr.needAnchor || idr.refuse) && gateTry < 3) {
        const wNow = await resolveWriteReplica(repoRoot);
        if ((wNow.id || null) !== (wGate.id || null) || wNow.pending) continue; // the world moved — re-run
      }
      break;
    }
    if (idr.conflict) {
      const err = new Error(`spine append: conflicting workspace-identity anchors (${idr.conflict.join(', ')}) — run \`maddu spine identity resolve --keep <ws_...>\``);
      err.code = 'WS_IDENTITY_CONFLICT';
      throw err;
    }
    if (idr.refuse) {
      const err = new Error(`spine append: workspace identity unresolvable — ${idr.refuse}`);
      err.code = 'WS_IDENTITY_UNRESOLVABLE';
      throw err;
    }
    if (idr.needAnchor) {
      // Serialized + idempotent under the partition lock: an anchor that
      // landed while we raced is adopted, a conflict freezes, and only a
      // still-anchorless workspace publishes (exactly once).
      if (!wGate.id) {
        // Partitioned identity with a flat write funnel = a checkout that
        // has partitions but no replica identity (a fresh clone of a synced
        // repo). It must not publish anchors or write at all.
        const err = new Error('spine append: this checkout has sync partitions but no replica identity — run `maddu spine sync init` first');
        err.code = 'WS_IDENTITY_UNRESOLVABLE';
        throw err;
      }
      // The bound travels into the anchor publish too: identity bootstrap takes
      // that partition's lock on the way to a first append in an anchorless
      // workspace, so a caller that asked to be bounded would otherwise still
      // wait forever there. (Noted here rather than in spine-append-core.mjs,
      // which is on the monolith ratchet and may not grow.)
      const anchorTs = new Date().toISOString();
      const pub = await publishWsAnchorOnce(repoRoot, wGate.id, ({ spineIdentity, genesis }) => ({
        v: 1, id: genId(anchorTs), ts: anchorTs,
        type: EVENT_TYPES.WS_IDENTITY_ANCHORED,
        actor, lane: null,
        data: { v: 1, spineIdentity, genesis },
      }), { maxWaitMs });
      if (pub.conflict) {
        const err = new Error(`spine append: conflicting workspace-identity anchors (${pub.conflict.join(', ')}) — run \`maddu spine identity resolve --keep <ws_...>\``);
        err.code = 'WS_IDENTITY_CONFLICT';
        throw err;
      }
      if (pub.unresolvable) {
        const err = new Error(`spine append: workspace identity unresolvable — ${pub.unresolvable}`);
        err.code = 'WS_IDENTITY_UNRESOLVABLE';
        throw err;
      }
      wsStamp = pub.adopted || pub.ws || null; // bootstrap → null (this event IS the genesis)
      if (wsStamp) {
        // Converge the cache to a PROVABLY-fresh state (with fingerprint):
        // the re-resolution rescans (the anchor now exists → authority) and
        // caches with a pre-scan fingerprint, so cache-only readers (the
        // token wrapper's no-scan freshness law) can stamp immediately
        // post-bootstrap. Every non-{ws} outcome PROPAGATES (diff-funnel
        // r3-F2: a peer anchor arriving right after publication is a real
        // conflict — overwriting that freeze with a fallback clean cache and
        // stamping the pre-conflict identity would append what verify then
        // FAILs as ws_anchor_conflict/ws_mismatch).
        const idr2 = await resolveIdentityForAppend(repoRoot);
        if (idr2.conflict) {
          const err = new Error(`spine append: conflicting workspace-identity anchors (${idr2.conflict.join(', ')}) — run \`maddu spine identity resolve --keep <ws_...>\``);
          err.code = 'WS_IDENTITY_CONFLICT';
          throw err;
        }
        if (!idr2.ws) {
          const err = new Error(`spine append: workspace identity unresolvable — ${idr2.refuse || 'anchor bootstrap did not converge'}`);
          err.code = 'WS_IDENTITY_UNRESOLVABLE';
          throw err;
        }
        wsStamp = idr2.ws;
      }
    } else if (idr.ws) {
      wsStamp = idr.ws;
    }
    // idr.bootstrap → wsStamp stays null: the genesis line is ws-less.
  }

  const ts = new Date().toISOString();
  const ev = { v: 1, id: genId(ts), ts, type, actor, lane, data };
  if (triggered_by) ev.triggered_by = triggered_by;
  // Stamped INSIDE the stored line (after triggered_by, before prev_hash) —
  // it rides into prev_hash with zero new hashing code. Caller-supplied `ws`
  // is impossible by construction: the destructured signature above never
  // accepts one.
  if (wsStamp) ev.ws = wsStamp;

  // ── Sync mode (#12c): partitioned append ──
  // Write to this replica's partition under the funnel (prev_hash computed inside
  // the lock, so the chain cannot fork). A write NEVER touches a partition whose
  // migration hasn't committed: if a `spine sync init` is in progress, resolveWrite-
  // Replica WAITS for it to commit, then writes to the completed partition; if it
  // stalls (>timeoutMs), we refuse rather than fork. Absent any replicaId/marker
  // this is a no-op and the DEFAULT flat path runs unchanged.
  //
  // A `sync init` marker can appear in the WINDOW between the outer resolve (which
  // saw default/flat) and appendFlatChained's non-waiting re-resolve under the lock
  // — the primitive then hands back `{pending}` (it MUST NOT block on a migration
  // while holding the flat lock; the migration may need that lock). That is not a
  // stall — it is the documented "retry later" outcome (spine-append-core §
  // appendFlatChained). So we LOOP: the next outer resolve WAITS for the migration
  // to commit and routes the event to its partition, so a concurrent append during
  // `sync init` is never lost (only a genuine >timeoutMs stall, surfaced by the
  // outer resolve, still refuses). The retry cap is a livelock backstop only.
  const STALL_MSG = 'spine append: a `spine sync init` migration is pending/stalled — re-run `maddu spine sync init`, then retry';
  // One credit per LOGICAL event: every success return funnels through here,
  // so the pending/ENOENT retries below can never double-count.
  const credit = (out) => { witnessSpineAppend(); return out; };

  // The ceremony type takes the ATOMIC path: scan + law + binding +
  // idempotency + inline append in one critical section (r2-F4).
  if (type === EVENT_TYPES.WS_IDENTITY_RESOLVED) {
    for (let i = 0; i < 3; i++) {
      const out = await appendWsResolutionOnce(repoRoot, ev, { maxWaitMs });
      if (out.retry) continue;
      if (out.invalid) {
        const err = new Error(`spine append: WS_IDENTITY_RESOLVED refused — ${out.invalid}`);
        err.code = 'WS_RESOLUTION_INVALID';
        throw err;
      }
      if ('already' in out) {
        const err = new Error(`spine append: WS_IDENTITY_RESOLVED refused — no unresolved anchor conflict exists${out.already ? ` (authority already ${out.already})` : ''}`);
        err.code = 'WS_RESOLUTION_INVALID';
        err.resolvedAuthority = out.already;
        throw err;
      }
      return credit(out.ev);
    }
    throw new Error(STALL_MSG);
  }

  // One bounded restamp (diff-funnel r11-F1): the primitives re-validate the
  // ws stamp INSIDE the append lock, so a ceremony/anchor that raced us
  // surfaces as WS_IDENTITY_MISMATCH here — re-resolve once and restamp with
  // the settled authority instead of hard-failing a healable verb. A
  // conflict or unresolvable outcome still propagates.
  let wsRestamped = false;
  const restampOrRethrow = async (err) => {
    if (err?.code !== 'WS_IDENTITY_MISMATCH' || wsRestamped) throw err;
    wsRestamped = true;
    const idrR = await resolveIdentityForAppend(repoRoot);
    if (idrR.conflict) {
      const e = new Error(`spine append: conflicting workspace-identity anchors (${idrR.conflict.join(', ')}) — run \`maddu spine identity resolve --keep <ws_...>\``);
      e.code = 'WS_IDENTITY_CONFLICT';
      throw e;
    }
    if (idrR.ws) { ev.ws = idrR.ws; return; }
    if (idrR.bootstrap) { delete ev.ws; return; }
    throw err;
  };
  let enoentRetries = 0;
  for (let attempt = 0; ; attempt++) {
    const w = await resolveWriteReplica(repoRoot);
    if (w.id) {
      try { return credit(await appendPartitioned(repoRoot, w.id, ev, { maxWaitMs })); }
      catch (err) { await restampOrRethrow(err); continue; }
    }
    if (w.pending) throw new Error(STALL_MSG);           // a genuine stall (outer wait elapsed)
    if (w.unattached) {
      const err = new Error('spine append: this checkout has sync partitions but no replica identity — run `maddu spine sync init` first');
      err.code = 'REPLICA_UNATTACHED';
      throw err;
    }

    // Test seam (no-op in production): fired exactly ONCE, after the outer resolve
    // returned flat and BEFORE appendFlatChained's non-waiting re-resolve — the
    // window in which a `sync init` marker must be written to deterministically
    // exercise the pending→retry path. Guarded like the cockpit's
    // `__MADDU_COCKPIT_TEST__`; unset in every real run.
    if (attempt === 0 && typeof globalThis.__MADDU_SPINE_SEAM_HOOK__ === 'function') {
      await globalThis.__MADDU_SPINE_SEAM_HOOK__();
    }

    // Tamper-detection (v1.14.0): link to the prior event by hashing its stored
    // line. Since audit P1 the flat write goes through the SHARED locked+chained
    // primitive `appendFlatChained` — prev_hash is computed INSIDE the funnel, so a
    // concurrent flat writer can't fork the chain, and the token wrapper shares the
    // exact path so every flat event carries prev_hash. The ENOENT catch is a
    // backstop for a rename that slips between currentSegment and appendFile (a
    // migration renaming a segment out from under us — never in pure default mode).
    try {
      const outcome = await appendFlatChained(repoRoot, paths.events, ev, { maxWaitMs });
      if (outcome.reroute) return credit(await appendPartitioned(repoRoot, outcome.reroute, ev, { maxWaitMs }));
      if (outcome.unattached) {
        const err = new Error('spine append: this checkout has sync partitions but no replica identity — run `maddu spine sync init` first');
        err.code = 'REPLICA_UNATTACHED';
        throw err;
      }
      if (outcome.pending) {                             // migration began in the resolve→lock window → retry
        // Test seam (no-op in production): acknowledge that the inner re-resolve
        // observed {pending}, so a deterministic test can act AFTER the retry.
        if (typeof globalThis.__MADDU_SPINE_PENDING_HOOK__ === 'function') globalThis.__MADDU_SPINE_PENDING_HOOK__();
        if (attempt >= 10000) throw new Error(STALL_MSG); // livelock backstop (never hit in practice)
        continue;
      }
      return credit(outcome).ev;
    } catch (err) {
      // ENOENT backstop: a `sync init` renamed the flat segment between
      // currentSegment and appendFile. The legitimate rename race resolves on the
      // very next attempt, so a small unbudgeted-by-outer-wait retry limit is
      // enough — a PERSISTENT ENOENT (a genuinely broken FS, not a migration) then
      // surfaces the real error instead of hot-spinning.
      if (err && err.code === 'ENOENT' && ++enoentRetries <= 3) continue;
      if (err && err.code === 'WS_IDENTITY_MISMATCH') { await restampOrRethrow(err); continue; }
      throw err;
    }
  }
}

export async function readAll(repoRoot) {
  const paths = await ensureSpine(repoRoot);
  // Sync mode (#12c) uses the SAME opt-in predicate as the write path: this
  // checkout has an active replicaId (committed, or a pending migration target).
  // Keying read and write on the one signal keeps a default repo (no replica.json)
  // byte/behaviour-identical even if a stray by-replica dir happens to be present,
  // and keeps reads consistent with writes DURING a migration. A teammate joins the
  // shared spine by running `spine sync init`, then readAllPartitioned merges every
  // partition present, including imported ones.
  if (await readActiveReplicaId(repoRoot)) return readAllPartitioned(repoRoot);
  const segs = await listSegments(paths);
  // Re-check AFTER the flat snapshot: a `spine sync init` may have begun between the
  // first check and listSegments, so this snapshot could already miss a just-renamed
  // segment WITHOUT any ENOENT firing. The migration writes its marker before any
  // rename, so it is visible now — restart into the consistent partitioned read
  // rather than return a partial flat view (which would give readSince/lastEventId
  // cursor consumers a persistent gap).
  if (await readActiveReplicaId(repoRoot)) return readAllPartitioned(repoRoot);
  const out = [];
  for (const seg of segs) {
    let text;
    try { text = await readFile(join(paths.events, seg), 'utf8'); }
    catch (err) {
      // A segment can vanish mid-read only when a migration began after the re-check
      // above (never in pure default mode). Do NOT return a PARTIAL flat view —
      // restart into the now-consistent partitioned read (partition + residual flat).
      if (err && err.code === 'ENOENT') return readAllPartitioned(repoRoot);
      throw err;
    }
    const lines = text.split('\n');
    // Committed elements only (diff-funnel r8-F1): a nonempty unterminated
    // final element is not part of the record even when it parses — reads
    // must agree with the writers and the verifier about what exists.
    const committed = text.endsWith('\n') ? lines.length : lines.length - 1;
    for (let i = 0; i < committed; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); }
      catch (err) { console.error(`spine: bad line in ${seg}:`, err.message); }
    }
  }
  return out;
}

// audit P3 (T1) — a STRICT read for the bridge GET: unlike readAll (which
// silently skips a malformed line), this COUNTS parse failures so a caller can
// downgrade integrity to 'unknown' when a bad line was appended after the last
// verified snapshot. Flat/default mode parses strictly; sync/partitioned mode
// returns parseErrors:null ("can't strictly account" → caller treats as unknown).
// No hashing, no spawn — a single read, safe on a bridge GET.
export async function readAllStrict(repoRoot) {
  const paths = await ensureSpine(repoRoot);
  if (await readActiveReplicaId(repoRoot)) return { events: await readAllPartitioned(repoRoot), parseErrors: null };
  const segs = await listSegments(paths);
  if (await readActiveReplicaId(repoRoot)) return { events: await readAllPartitioned(repoRoot), parseErrors: null };
  const out = [];
  let parseErrors = 0;
  for (const seg of segs) {
    let text;
    try { text = await readFile(join(paths.events, seg), 'utf8'); }
    catch (err) {
      if (err && err.code === 'ENOENT') return { events: await readAllPartitioned(repoRoot), parseErrors: null };
      throw err;
    }
    const lines = text.split('\n');
    // Committed elements only (diff-funnel r9-F1): a nonempty unterminated
    // final element is NOT part of the record even when it parses — and a
    // STRICT reader must also COUNT it, so integrity-sensitive callers see
    // the accounting gap instead of treating a torn stream as fully
    // accounted.
    const committed = text.endsWith('\n') ? lines.length : lines.length - 1;
    if (committed < lines.length && lines[committed].trim()) parseErrors++;
    for (let i = 0; i < committed; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); }
      catch { parseErrors++; }
    }
  }
  return { events: out, parseErrors };
}

export async function readSince(repoRoot, afterId) {
  const all = await readAll(repoRoot);
  if (!afterId) return all;
  const idx = all.findIndex((e) => e.id === afterId);
  return idx < 0 ? all : all.slice(idx + 1);
}

export async function lastEventId(repoRoot) {
  const all = await readAll(repoRoot);
  return all.length ? all[all.length - 1].id : null;
}

export { genSessionId };

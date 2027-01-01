# Governance

Máddu's substrate (append-only spine, projections, lanes, sessions, approvals) is the *physics*. The governance layer is the *physics-aware control*: it doesn't change what is possible, it changes what is allowed to drift unnoticed. Everything in this page is **opt-in by construction**. A repo that ignores every section keeps working exactly as before.

This layer arrived as v0.16.0 in six slices:

| Phase | Surface |
|---|---|
| 1 | Orientation digest, `goal`/`phase` declaration, handoff markdown |
| 2 | Fan-out gate runner, 10 built-in gates, tracked-source drift |
| 3 | Optional slice scope-lock + expansion bound + functional approval |
| 4 | Tier manifest, auto-trigger allowlist, pending-actions queue |
| 5 | Post-stop review lane (`kind:'reviewer'` runtimes), follow-up auto-open |
| 6 | Three cockpit routes (`/orientation`, `/gates`, `/reviews`) |

## Turn-start orientation

Every agent that picks up the repo should run `maddu brief` first. It composes a deterministic digest from the spine and writes it as two files:

```
.maddu/state/orientation.json   # composite JSON (goal, phase, last slice, counters, follow-ups)
.maddu/state/handoff.md         # human-readable last-slice / next / blockers
```

Both are byte-identical across rebuilds — delete them and re-run `brief`; the bytes match.

```bash
maddu goal set --objective "ship v0.17.0" --constraint "no new deps" --constraint "no SDK imports"
maddu phase set --name "Phase A — auth refactor"
maddu brief                   # text digest
maddu brief --json            # machine-parseable
maddu brief --drain           # drain pending read-only actions
```

The bridge surfaces the same view at `GET /bridge/orientation`. The cockpit's **Orientation** route reads from there and live-updates as the spine grows.

## Authoring gates

`maddu doctor` is a fan-out runner over a discoverable gate set:

```
template/maddu/runtime/gates/builtin/*.mjs    # framework-shipped (76 today)
<repoRoot>/.maddu/gates/*.mjs                 # operator-supplied
```

Each gate file exports a default object:

```js
export default {
  id: 'kebab-case-id',
  label: 'human label shown by doctor',
  severity: 'critical' | 'safety' | 'warn',
  description: 'one-line description',
  phase: 'pre-plan',                    // optional (v1.157.0) — see below
  run: async (ctx) => ({
    ok: true | false,
    status: 'ok' | 'warn' | 'fail',      // optional override
    message: 'one-line verdict',
    evidence: { /* JSON-serializable */ } | null,
  }),
};
```

`ctx` includes `{ repoRoot, paths, spine, projections, verify, project }` and, when the runner is invoked from `slice-stop`, also `sliceId` and `touchedPaths`.

Each run emits one `GATE_RAN` event per gate. The cockpit's **Gates** route and `GET /bridge/gates?limit=N` surface recent history.

### How gates load (v1.160.0)

Importing a file runs its code, so the runner treats both gate folders as
code it trusts, and keeps them to that:

- **A gate folder holds only gates.** A `.mjs` file in either folder that
  doesn't export a gate (`default { id, run }`) is a load error and fails
  `doctor`, the same as a file that won't import. Keep helpers outside the
  gate folders and import them from there.
- **One gate per file name.** `maddu doctor --gate <id>` (and every
  `runGates({ onlyId })`) imports only `<id>.mjs` from each folder. Name a
  gate's file after its id. An operator gate named otherwise is still found,
  but only by importing the whole `.maddu/gates/` folder.
- **One id, one gate.** Two files exporting the same id fail as a duplicate,
  with both paths and digests in the message. The one exception: an operator
  gate replaces a builtin when its file is named `<id>.mjs` and `maddu.json`
  pins its digest:

  ```json
  { "gates": { "overrides": { "tracked-source-drift": "sha256:<hex of .maddu/gates/tracked-source-drift.mjs>" } } }
  ```

  Any change to the file breaks the pin, and the duplicate fails again until
  you re-pin. The failure message prints the digest to pin. The pin is
  checked before the file is imported: an unpinned or mismatched
  `<builtin>.mjs` never runs any of its code.
- **What runs is what was checked.** Operator gate files are imported through
  a URL keyed by their digest and re-hashed afterwards, so an edited file is
  never served from an earlier import, and a file that changed while it loaded
  fails. A `--gate <id>` run reports the load error of any file it imported.
- **Roots come from the caller.** A gate that reads the working tree uses
  `ctx.roots = { workRoot, stateRoot }`. The runner takes the pair from
  `runGates(repoRoot, { roots })` and otherwise uses `repoRoot` for both. It
  never reads the process's current folder. The `maddu` verbs pass the pair
  for the checkout you run them in, so from the CLI nothing changes.

### Tracking host gates (v1.157.0)

Operator gates are source, so a host project can commit them where Máddu
discovers them. The `maddu-state-untracked` gate counts `.maddu/gates/` as
durable, like `.maddu/config/`, and no longer fails on a tracked
`.maddu/gates/*.mjs`. The `.gitignore` block `maddu init` writes still ignores
`.maddu/*`, so tracking is opt-in. Re-include the folder:

```gitignore
!.maddu/gates/
```

Once tracked, a gate change shows in `git diff` and in a PR, and CODEOWNERS can
cover it. That is the reason to do it: an untracked gate in that folder can
shadow a builtin and nobody sees it (see [34-threat-model.md](34-threat-model.md),
scenario 12).

### Gates that refuse a command: `phase` (v1.157.0)

By default a gate judges after the fact: `doctor` and `ci run` run it (`audit`
runs only its own fixed list of gates).
A gate that declares a `phase` also runs **before** a command acts, and can
refuse it. The one phase today is `pre-plan`:

- `maddu plan new` runs every gate with `phase: 'pre-plan'` (or an array that
  includes it) before it mints the plan.
- In that run `ctx.mode` is `'plan'`, `ctx.goal` is the `--goal` value (or
  `null`), and `ctx.plan` is `{ title, phases, goal }`, the plan about to be
  created. These keys are added to the normal context; they never replace
  `repoRoot`, `spine` or any other key the runner sets.
- A failing gate (`fail` status) refuses the command. Nothing is appended except
  the `GATE_RAN` receipts. The command exits **2** when a refusing gate's
  evidence carries `verdict: 'hold'` (waiting on the operator), **1** otherwise.
  A failing `warn`-severity gate prints a warning and doesn't refuse.
- A gate file in either gate folder that fails to load also refuses: it has no
  readable phase, and it may have been a pre-plan gate.
- Gates without a phase don't run, so `plan new` behaves as before in a repo
  that declares none and whose gate files all load.
- The gates are read from the state root's `.maddu/gates/`. In an attached lane
  worktree that is the primary checkout, not the worktree's own copy, so a
  branch can't weaken the gate that judges its own plan. A gate added on a
  branch applies to `plan new` once it reaches the primary.
- If the installed runtime predates phases (no `GATE_PHASES` export from its
  gate runner), `plan new` runs no gates. It refuses with "run `maddu upgrade`"
  when any gate file declares a phase or fails to load, and otherwise goes
  ahead.

A phased gate is still an ordinary gate. In `doctor` and `ci` it runs like any
other, with no `ctx.mode`, so the same gate can catch a plan created around it
(for example by appending through the library) after the fact:

```js
export default {
  id: 'intake-before-plan',
  severity: 'safety',
  phase: 'pre-plan',
  run: async (ctx) => {
    const ready = await intakeComplete(ctx.repoRoot);       // your rule
    if (ctx.mode === 'plan') {
      return ready
        ? { ok: true, message: 'intake complete' }
        : { ok: false, message: 'intake not complete', evidence: { verdict: 'hold' } };
    }
    return { ok: true, message: 'audit-mode check …' };     // after the fact
  },
};
```

From the library: `runGates(root, { phase: 'pre-plan', ctxExtra: { … } })`.

### GATE_RAN outcome states (v1.101.0)

The event data carries `{ gateId, ok, status, severity, durationMs, evidence }`.
`status` is the resolved verdict — the pass/non-pass states are, exhaustively:

| status | how it arises |
| --- | --- |
| `ok` | the gate returned `ok: true` (and no explicit status override) |
| `warn` | `ok: false` on a `severity: 'warn'` gate, **or** an explicit `result.status = 'warn'` soft pass (e.g. install-integrity's locally-modified-but-present) — `ok` may be true here |
| `fail` | `ok: false` on a `critical`/`safety` gate — including a gate that **threw** (the runner catches, sets `ok: false`, message `gate threw: …`) |

Legacy events written before `status` was persisted derive it read-side from
`ok × severity`; events with neither field are counted apart as `other`, never
guessed. `maddu insights` renders the fleet-wide tally (`Gate outcomes`), and
the `gate-fail-path` self-test forces failing fixture gates and asserts the
non-pass events actually land on the spine — so "all green" is provably
distinguishable from "the fail path never writes".

### Filter at the CLI

```bash
maddu doctor --gate spine-integrity        # run one
maddu doctor --severity critical           # filter by severity
```

### Built-in gates

The framework ships **76 built-in gates today** (`template/maddu/runtime/gates/builtin/*.mjs`
is the exhaustive, discoverable set — `maddu doctor`/`maddu audit` run them all). The
table below is a **representative selection**, not the full list; it shows the original
v0.16.0 core plus a few later additions to convey the range.

| id | severity | what it checks | shipped |
|---|---|---|---|
| install-integrity | critical | every managed file present + hash-matched | v0.16.0 |
| rule-1-files-only | critical | no DB files under `.maddu/` | v0.16.0 |
| rule-2-no-sqlite | critical | no SQLite-family deps in `package.json` | v0.16.0 |
| rule-5-no-provider-sdks | critical | no provider SDKs imported in framework code | v0.16.0 |
| rule-6-no-token-leaks | critical | no obvious tokens / keys in state files | v0.16.0 |
| rule-8-no-duplicate-claims | critical | no two sessions hold the same lane | v0.16.0 |
| spine-integrity | critical | append-only spine: parseable, id-unique, referential | v0.16.0 |
| active-session-cache | warn | active-session cache points at an open session | v0.16.0 |
| approval-ledger-completeness | warn | every auto-decision has a paired spine event | v0.16.0 |
| tracked-source-drift | warn | tracked SSOT files unchanged since last rebuild | v0.16.0 |
| command-tier-discipline | safety | every CLI command has a tier in `_tiers.mjs` | v0.16.0 |
| slice-scope | critical | slices that declare scope stay within it | v0.16.0 |
| generated-artifacts-current | safety | every single-sourced artifact (the four agent briefs from `rules.json`; the `template/maddu/docs/*.md` payload mirrored from `docs/`) is byte-equal to a fresh render of its source, with no orphan payload files (framework source repo only). Retired and supersedes `docs-in-sync` in v1.22.0 | v1.19.0 |
| agent-file-current | safety | `MADDU.md` / `CLAUDE.md` / `AGENTS.md` marker stanzas match canonical template | v0.17.0 |
| framework-layout | critical | detects framework layout (source / installed) and refuses to operate from an unknown layout | v0.17.1 |
| slash-commands-installed | safety | both `.claude/commands/` and `.codex/commands/` exist; every `maddu-*.md` template is installed in both surfaces with marker-block body byte-equal to the framework copy | v0.18.0 |
| rule-8-team-lane-disjoint | critical | open teams have disjoint lanes; no overlap with non-team claims | v0.18.0 |
| pipeline-schema-valid | safety | every `.maddu/config/pipelines/*.json` parses and matches the minimum `{name, stages:[{name,...}]}` schema | v0.18.0 |
| token-ledger-schema | critical | every `TOKEN_USAGE_REPORTED` row carries the minimum schema `{runtime, sessionId, model, ts}` | v0.18.0 (severity bumped warn → critical in v0.19.0) |
| advisor-non-claiming | critical | no `LANE_CLAIMED` actor matches any recorded advisor session — rule #8 companion | v0.18.0 |
| intent-routing-current | safety | `MADDU.md` / `CLAUDE.md` / `AGENTS.md` contain the v0.18 intent-routing table with `/maddu-*` targets | v0.18.0 |
| suggest-engine-deterministic | warn | `maddu suggest --emit-lane` returns identical output across two consecutive runs on a fixed task set | v0.18.0 |
| token-ledger-populated | warn | after a worker exits cleanly the token ledger is non-empty — flags a misconfigured wrapper | v0.19.0 |
| skill-injection-bounded | critical | `SKILL_INJECTED` events stay within the cap (≤3 skills, ≤24 KB total) and all skill ids resolve on disk | v0.19.0 |
| model-hint-shape | safety | `modelPreference` on runtimes / lanes / pipeline stages has valid shape (string or `{default,plan,exec,verify,review}`) | v0.19.0 |
| heavy-suites-recent | warn | both heavy suites current: the stress harness AND the upgrade-path matrix each have a complete, passing run within the last 30 days, and the matrix's run also postdates the last install (merges the retired `stress-harness-recent` + `upgrade-matrix-recent` pair — a named 2→1 governance-budget retirement). Proven by verified spine receipts (`VERIFICATION_RAN` with `kind: stress` / `upgrade-matrix`), not by the hand-writable `.maddu/state/*-last-run.json` files, which only distinguish a fresh install from missing receipts. Warn-severity, so never pinnable as a required CI gate — the suites run in CI on a schedule instead ([26-stress-testing.md](26-stress-testing.md)) | v1.88.0 |
| audit-ledger-coherent | safety | `docs/audit/LEDGER.json` findings are well-formed and every `fixed` finding back-links to a registered guardrail gate | v1.76.0 |
| can-read-old-state | safety | the versioned projection reader normalizes any old or partial projection into a total current-shape object — no missing keys, no throw — so an upgrade can always read the state it inherits | v1.84.0 |
| event-dispositions-complete | safety | every `EVENT_TYPES` key carries a definition-site disposition (`active` / `dormant` / `plugin`) with a reason where one is required, so a dormant domain is declared rather than mistaken for dead | v1.75.0 |
| event-schema-complete | safety | every `EVENT_TYPES` key carries an explicit, well-formed entry in the published event contract (`event-schema.mjs`) — the contract cannot silently lag the emitters | v1.93.0 |
| memory-injection-bounded | critical | every `MEMORY_INJECTED` event stays within the cap (≤ 8 facts, ≤ 16 KB) and every fed fact carried a live approval whose content hash matches the witness at injection time | v1.115.0 |
| release-parity | safety | a consumer-impacting change (runtime, cockpit, agent files, commands, bin) is carried by a version bump that records what it delivers in `docs/audit/FIXED-IN.json`; pending impacting changes without a bump WARN as delivery debt | v1.75.0 |
| replica-untracked | fail | a team-sync checkout never git-tracks `.maddu/config/replica.json` — a committed replica id duplicates across clones and forks the partition chain | v1.94.0 |
| worktree-lane-coherence | warn | live lane-worktree attachments agree with git: no orphaned, missing, or catalog-less worktrees | v1.93.0 |
| completion-claim | warn | no LIVE pattern of hedged completion claims without observed proof (≥3 cumulative, ≥1 in 30d) across slice-stops — the deterministic learn-scan heuristic as a gate; proof = a real `GATE_RAN(ok)` during the slice or a verified deliverable on the event, never the self-reported flags. Fires at every slice-stop (surfaces, never blocks). Warn tier holds ≥1 quarter of own-repo data before any promotion to fail | v1.88.0 |
| self-test-recent | warn | framework source `maddu self-test` ran recently with a green quick/full profile (records last-run at `.maddu/state/self-test-last-run.json`) | v1.16.0 |
| project-test-recent | warn | consumer repo adaptive `maddu test --profile quick\|full` ran recently and green (records last-run at `.maddu/state/project-test-last-run.json`) | v1.16.0 |
| defaults-single-sourced | safety | `init.mjs` + `upgrade.mjs` seed config defaults via `commands/_config-seed.mjs`; neither re-inlines `DEFAULT_TRIGGERS`/pipelines/config constants (prevents the init↔upgrade drift that silently dropped v1.10.0 triggers on upgrade) | v1.11.0 |
| brief-coherence | warn | every agent-facing `COMMANDS` verb is named in the worker brief `template/maddu/CLAUDE.md` (closes the gap that shipped `learn` without a brief mention) | v1.11.0 |
| acceptance-proven | warn | every verifiable success condition of the ACTIVE goal holds a **live** RED→GREEN acceptance proof — the declared command observed to exit nonzero then zero with the declared oracle frozen ([56-acceptance-proof.md](56-acceptance-proof.md)). Read-only: it executes no declared command (observation belongs to `orient` / `loop ralph`) and renders from the same shared view those surfaces render from. Nothing-declared stays visibly distinct from proven-clean — no goal, no verify command, and no `--oracle`/`--impl` set are three separate refusals. **Permanently advisory**: `maddu ci pin` structurally refuses warn-severity gates, and that ceiling is honest — the actor who can green a proof can re-declare the goal underneath it | v1.120.0 |

**Config defaults are single-sourced.** All `.maddu/config/*.json` defaults (the rule-#9 trigger allowlist, janitor/trust/worker-env/governance, the pipeline catalog) live in `commands/_config-seed.mjs` and are seeded by BOTH `maddu init` and `maddu upgrade` via one `seedConfigDefaults()` call — so the two commands can't drift. Every write is write-if-missing; `triggers.json` merges new entries without removing operator additions; an operator-edited config is never overwritten. `maddu upgrade` now backfills every config default (so a repo installed before a config existed gets it on upgrade — including `worker-env.json`'s default-deny-secrets). The `defaults-single-sourced` gate fails if anyone re-inlines a default.

## Tracked sources

When operator-critical files (hard-rules, CLAUDE.md, key concepts docs) drift unrecorded, agents and humans end up working from stale assumptions. The warn-severity tracked-source-drift gate surfaces this as a visible drift report.

```bash
# 1. Pin the SSOT files
cat > .maddu/config/tracked-sources.json <<'EOF'
{ "schemaVersion": 1, "paths": ["docs/hard-rules.md", "CLAUDE.md", "docs/02-concepts.md"] }
EOF

# 2. Snapshot their hashes onto the spine (a reason is mandatory — refused without one)
maddu sources rebuild --reason "initial pin"   # emits SOURCE_HASH_RECOMPUTED { …, reason, by }

# 3. Going forward, the warn-severity gate reports when any tracked file diverges
maddu sources status          # show recorded vs current per file
```

After accepted edits, re-run `maddu sources rebuild --reason "…"` to record the
new hashes — the reason lands on the spine (with the session id when one is
active), so a re-baseline is always a reasoned, queryable act.

## Slice scope-lock (opt-in)

A slice can declare its file scope up-front. The `slice-scope` gate then enforces it at `slice-stop` time.

```bash
maddu slice scope-declare --paths "src/auth.ts,src/middleware/auth.ts" --slice-id auth-1
# any edit outside that set → slice-stop fails

maddu slice scope-expand --slice-id auth-1 --paths "src/utils/cookies.ts" --reason "shared by both files"
# bound: +5 files OR +30% (default; configurable per declare)
# expansion past the bound is refused at the CLI

maddu slice approve-functional --slice-id auth-1
# from now on, only doc-like paths (docs/, README, CHANGELOG, .maddu/state/, .maddu/reviews/)
# may appear in slice-stop targets; functional changes are refused
```

Slices that **never** call `scope-declare` behave exactly as before. The gate short-circuits when there's no lock for the in-flight slice id.

The slice id resolves from `--slice-id` flag → `MADDU_SLICE_ID` env. A slice has no formal "start" event in the substrate, so the operator names it.

## Trigger discipline + pending-actions queue

Every top-level CLI command carries a tier in `commands/_tiers.mjs`:

| tier | autoTrigger |
|---|---|
| `read-only` | `allowed` |
| `mutating` | `forbidden` |

The `command-tier-discipline` gate fails if a command in `bin/maddu.mjs:COMMANDS` lacks a tier.

When a schedule fires with `action.kind = 'command'`, `schedule.tick` runs the trigger gauntlet:

1. Look up the target's tier. No tier → refuse.
2. If mutating: require a matching entry in `.maddu/config/triggers.json`:
   ```json
   { "schemaVersion": 1,
     "allowed": [
       { "id": "nightly-doctor", "command": "doctor", "cooldownMs": 3600000 }
     ] }
   ```
3. Check `cooldownMs` against the most recent `TRIGGER_FIRED` for this trigger id.
4. On green: emit `TRIGGER_FIRED` with `triggered_by.kind = 'schedule'`.

### Embedded flow triggers (flat-id allowlist)

Some auto-triggers fire *inside* a flow step rather than from a schedule. They
emit their domain event with `triggered_by` provenance plus a `TRIGGER_FIRED`
record, and are gated on a flat string id in the same `allowed` array:

```json
{ "allowed": [
    "janitor:sessions",
    "slice-stop:trust-audit",
    "coordinator:pre-run-checkpoint",
    "slice-stop:auto-handoff",
    "slice-stop:auto-review"
] }
```

| Trigger id | Fires | When (the invocation logic) |
|---|---|---|
| `slice-stop:trust-audit` | at slice-stop | the dependency surface changed since the last `TRUST_AUDIT_RAN` — re-audits so freshness/pin drift on new deps is caught in-flow (v1.7.0) |
| `coordinator:pre-run-checkpoint` | before a real coordinator run | a multi-phase worker run is about to mutate the repo — snapshots HEAD as a git-tag checkpoint so the operator can roll back (v1.7.0) |
| `slice-stop:auto-handoff` | at slice-stop | always — derives a "▶ RESUME HERE" handoff (summary + next steps) and emits `HANDOFF_SET` so `maddu orient` is never empty; latest-wins, manual `handoff set` still overrides (v1.10.0) |
| `slice-stop:auto-review` | at slice-stop | a reviewer is configured — runs `runSliceReview` over the slice (`SLICE_REVIEWED`/`FOLLOWUP_OPENED`). **No-op when no `kind:'reviewer'` runtime exists**, so on-by-default never bills by surprise; cooldown-guarded (v1.10.0) |

> **Retired (v1.81.0, roadmap #5 / F2):** `slice-stop:skill-candidate`. The
> autonomous skill-candidate detector emitted `SKILL_CANDIDATE_DETECTED` from
> recurring slice-stop tag-sets, but those are generic (`commit, test`), not
> reusable recipes — 0 conversion across the fleet. Skills are now hand-authored
> (`maddu skill create` / `from-slice`); the real auto-capture path is
> `maddu learn`. The `funnel-integrity` gate keeps the auto-trigger from being
> silently re-wired.

The operator opts out of any by removing its entry. These are *defined WHEN*
conditions, not "fire always" — the whole point of the v1.7.0 invocation-logic
pass was to give still-dead domains a clear, safe trigger condition (or leave
them operator-on-demand) rather than forcing them. Capabilities whose WHEN
can't be detected safely (e.g. "a task needs an external MCP tool") stay
*directives* in the agent briefs, not auto-triggers. See `maddu insights dead`
for the gap list and its `dormant-by-design` partition.

For auto-actions that *should* run but only when an agent is present, use the pending-actions queue:

```js
import { enqueue } from '.../runtime/lib/pending-actions.mjs';
await enqueue(spine, repoRoot, { kind: 'drift-check', payload: { paths: ['…'] } });
```

The agent drains them on demand:

```bash
maddu brief --drain
# drained 3 pending action(s)
#   act_…  drift-check  {"paths":[…]}
#   …
```

Each drain emits `PENDING_ACTION_DRAINED`.

## Post-stop review lane

The structural gates can't see semantic regressions — a refactor that ships but misses an edge case, a fix that re-introduces a known anti-pattern. Phase 5 adds an explicit review lane: after `SLICE_STOP`, a reviewer runtime (kind `'reviewer'`) examines the slice and emits a verdict.

```bash
maddu runtime register --name local-reviewer --binary node \
  --args './tools/review.mjs,--event,${SLICE_EVENT_ID}'
# then edit .maddu/runtimes/local-reviewer.json and set "kind": "reviewer"

cat > .maddu/config/review-policy.json <<'EOF'
{ "schemaVersion": 1,
  "defaultReviewer": "local-reviewer",
  "lanesRequiringReview": ["*"],
  "severityToFollowupMap": { "CLEAN": null, "P1": "P1", "P2": "P2", "P3": "P3", "INFO": null } }
EOF

maddu review run --slice <slice-event-id>
# review run: slice=evt_… verdict=P2 findings=3
#   archive: .maddu/reviews/evt_….md
#   event: evt_…
#   follow-up: severity=P2 event=evt_…
```

The reviewer's stdout may be JSON or YAML-frontmatter markdown:

```jsonc
{ "verdict": "P2", "findings": [
    { "severity": "P2", "location": "src/x.ts:42", "message": "…" }
  ], "body": "free-form markdown" }
```

```markdown
---
verdict: P2
findings: 3
---

# Body of the review …
```

Each review writes `.maddu/reviews/<slice-event-id>.md` with a YAML frontmatter so `grep '^verdict:'` summarizes verdict history at a glance.

Non-`CLEAN`/`INFO` verdicts auto-emit `FOLLOWUP_OPENED` with a draft scope drawn from finding locations. The follow-up surfaces in `maddu brief` and `/orientation` so the next agent sees it.

A reviewer that hangs past 10 minutes is killed and the review records `verdict: INFO` with `evidence.error` set.

## Verification matrix

A green governance layer means:

| | check | how |
|---|---|---|
| 1 | spine integrity | `maddu spine verify` exits 0 |
| 2 | doctor | `maddu doctor` exits 0 |
| 3 | source self-test | `maddu self-test` exits 0 in the framework source checkout |
| 4 | projection round-trip | covered by quick self-test; directly runnable as `node scripts/test/projection-roundtrip.mjs` |
| 5 | no DPS-domain leak | `grep -RIE '(5 Laws\|IntentExecutor\|puppeteer scenario)' template/ commands/ bin/` empty |
| 6 | no SDK imports in framework | `grep -RIE 'import .*(anthropic\|openai)' template/maddu commands` empty |
| 7 | no new npm deps | `git diff package.json` shows none |
| 8 | hard rules 1–8 | doctor's hard-rule gates all PASS |
| 9 | cockpit | `/orientation`, `/gates`, `/reviews` all 200 + render |

## What to copy from DPS, what to skip

This governance layer was distilled from observation of `frdyx/dps` — but framework code carries **none** of DPS's domain content. Specifically:

| Copy from DPS | Skip from DPS |
|---|---|
| The shape: orientation digest → gate stack → scope lock → trigger discipline → review lane | "5 Laws", "Surface/Layer/Behavior" vocabulary, IntentExecutor naming |
| The discipline: every slice declares scope; every fire goes through the gauntlet | DPS's 320 typed invariants registry (build one on the gate runner if you want) |
| The review pattern: a reviewer that finds the things structural gates can't see | Motion-graphics-specific or pipeline-numbered invariants |
| The operator-extensibility: framework ships the contract, operator supplies the content | Mandatory adoption of any one mechanism |

DPS measured 100% find-rate across 8 consecutive review applications with the post-stop reviewer pattern — that empirical result is what motivated Phase 5.

## Configuration files at a glance

```
.maddu/config/tracked-sources.json   # tracked-source-drift gate
.maddu/config/triggers.json          # mutating auto-trigger allowlist
.maddu/config/review-policy.json     # reviewer routing
.maddu/gates/*.mjs                   # operator gates
.maddu/runtimes/<name>.json          # reviewer descriptor with kind:'reviewer'
.maddu/state/orientation.json        # projection of latest brief
.maddu/state/handoff.md              # projection of latest brief
.maddu/reviews/<slice-event-id>.md   # per-review markdown archive
```

Every file in `.maddu/state/*` is rebuildable from the spine. Every file in `.maddu/config/*` is operator-owned.

# Upgrading

See [`upgrade-policy.md`](upgrade-policy.md).

## Notes for host projects

What a release changes for a project built on Máddu, when it changes anything
beyond Máddu's own files.

### Unreleased (credentials, S02A)

- Credential stores are checked when read. A store that is unreadable,
  corrupt, of an unknown shape, not a regular file or (POSIX) readable by
  others now stops with a code instead of reading as empty, and nothing
  writes over it. See
  [12-auth-and-imports.md](12-auth-and-imports.md#recovery) for each code
  and how to repair it. On POSIX, a store file that is not `0600` and
  owned by you is refused until you `chmod 600` it.
- Provider ids must be 1-64 letters, digits, `.`, `_` or `-`. The bridge
  answers a bad id with 400 and a damaged store with 409.
- When every key is rate-limited, no key is handed out (it used to pick
  the one expiring soonest). `GET /bridge/auth/<provider>` has a new
  `status` field, and `active` is null when no key is usable.
- Telegram and Discord token labels are now `bot-token`; existing
  labels are kept until the token is set again.

### v1.165.0

- Event contract **1.26.0** (additive). `WORKER_SPAWN_INTENT` is written
  before every worker launch and shares its `id` with the `WORKER_SPAWNED`
  that follows. If the intent cannot be written, nothing is launched. An
  intent with no `WORKER_SPAWNED` is an unconfirmed launch: the worker list
  shows it as `unconfirmed`, and a reader must not count it as running or
  finished.
- Worker logs are redacted before they are written: a worker's output now
  passes through a small log-writer process. Logs stop at 64 MiB.
- Workers, reviewers, declared `cmd` checks, replay commands and goal verify
  commands no longer receive the full parent environment; see
  [`36-trust-audit.md`](36-trust-audit.md). On Windows, variable names in the
  allow and deny lists now match without regard to case.
- On Windows a runtime binary must be a `.exe`, `.com`, `.cmd` or `.bat`
  (a `.ps1` or extension-less binary is refused), and an argument holding
  `"`, `%`, `!` or a line break is refused for a `.cmd`/`.bat` runtime.

### v1.164.0

- Event contract **1.25.0** (additive). `SLICE_STOP` may carry an
  `evidence` array of `{ path, sha256, bytes, kind }`. It is absent unless
  `slice-stop --evidence` was used, so existing readers and spines are
  unaffected. A reader must treat it as a recorded value, not as proof, and
  must not count it as a deliverable.
- Evidence file names and hashes travel wherever a `SLICE_STOP` goes: the
  OTEL export, `maddu search`, replica sync and workspace fan-out. The files
  themselves never travel, and a path is relative to the checkout that ran
  the stop. Don't name files whose names you wouldn't want exported.

### v1.163.2

- `maddu evolve plan` may show fewer recommendations: a correction naming a
  gate now covers its gate-flap recommendation too. It may also show one more
  where a correction only contained a gate id inside a longer word (a note
  about `cost-budget` no longer covers a gate named `cost`).
- Anything that parses the recency gates' message text for "future or
  out-of-window" should match "older than", "dated in the future" or "no valid
  timestamp" instead.
- The learn block in your CLAUDE.md gets a new heading the next time
  `maddu learn` or `maddu correct resolve --prose` rewrites it; the bullets
  are unchanged.

### v1.163.1

- **`MADDU_STATE_ROOT` is refused for a checkout that doesn't belong to the
  target** (not inside the target folder, not a worktree of the same git
  repository): commands fail with "points to … a different repository"
  instead of writing into that spine; `maddu doctor` reports it as a FAIL.
  If you set it deliberately for an unrelated folder, use a
  `.maddu-state-root` pointer file in the checkout instead, or unset it.
- **Library callers:** `learn-spine.mineGateArcs(events, { isOwnRoot })` and
  `spineCandidates(events, { isOwnRoot })` pair failures and passes per
  checkout, and `evolve.planEvolution(events, { isOwnRoot })` takes the same
  filter (and `{ rootKey }`, from `paths.rootKeyFor(events)`, so one checkout
  under two spellings pairs as one); build the filter with
  `paths.ownRootPredicate(stateRoot, events)`.

### v1.163.0

- **New gate `corrections-dispositioned`** (severity `warn`, never blocks).
  It warns about corrections open more than 14 days and about check
  dispositions that are no longer proven. Without any `maddu correct` use it
  passes.
- **Retired memory facts.** A fact a correction targets and that correction
  resolves as `eliminated` or a proven `check` is left out of recall and
  search. Library callers: `factsWithTrust`, `searchMemory` and `search`
  filter such facts unless you pass `{ includeRetired: true }`; retired rows
  carry `retired: true, retiredBy`.
- **`correct status --json` counts** gain `check` and `detail`
  (`stale`, `uncovered`, `unverifiable`); an item's `state` is now the
  effective state (`check-stale` and the others), and `verdict` holds the
  recorded one.
- **Learn block.** Bullets linked to a correction stand only while it
  resolves to `prose`. Bullets written by `learn run`, federation and
  `evolve` before this release are kept as they were.
  [03-cli-reference.md](03-cli-reference.md)

### v1.162.0

- **New gate `declared-checks` and verb `maddu check`.** Checks are data in
  `.maddu/config/checks.json`. Without that file the gate reports "skipped" and
  nothing changes.
- **A `cmd` check runs only where its `runIn` says** (`ci` by default). It
  runs with a shell in your repository root, so review changes to
  `checks.json` like code.
- **Tracking the ratchet baseline.** New installs track
  `.maddu/state/checks/baseline.json`. `maddu upgrade` does not edit your
  `.gitignore`; to track the baseline in an existing install, replace the line
  that ignores `.maddu` (`.maddu/` or `.maddu/*`) with these lines (git can't
  re-include a file under an ignored folder, hence `.maddu/*`):

  ```
  .maddu/*
  !.maddu/state/
  .maddu/state/*
  !.maddu/state/checks/
  .maddu/state/checks/*
  !.maddu/state/checks/baseline.json
  ```

  (`maddu check baseline` prints the same lines when git ignores the file.)
- Library callers of `runGates`: gates now receive a second argument,
  `{ spawn }`, frozen; pass `opts.spawn` only if your caller may run declared
  `cmd` checks. [03-cli-reference.md](03-cli-reference.md)

### v1.161.0

- **New verb `maddu correct`.** It records the operator's correction as an
  `OPERATOR_FEEDBACK` event of kind `correction` and keeps it open until
  `correct resolve` closes it (kind `disposition`). The text is stored in plain
  text in `.maddu/feedback/<sha256>.md`, untracked, next to the spine; only the
  digest goes on the spine. Don't put secrets in a correction.
- **A host that reads `OPERATOR_FEEDBACK`** now also sees Máddu's kinds
  `correction` and `disposition`. Ignore kinds you don't know; Máddu ignores
  yours.
- `maddu orient` shows a `Corrections:` line once any correction exists.
  [03-cli-reference.md](03-cli-reference.md)

### v1.160.0

- **A shadowed builtin fails `doctor`.** If a file in `.maddu/gates/` exports
  the id of a builtin gate, `doctor` now fails with "gate id … is defined by 2
  files". To keep the override, name the file `<id>.mjs` and pin it in
  `maddu.json`; the failure message prints the digest:
  `{ "gates": { "overrides": { "<id>": "sha256:…" } } }`. Re-pin after every
  edit. Otherwise delete the file.
- **Non-gate files in a gate folder fail `doctor`.** Move helper modules out of
  `.maddu/gates/` and import them from there.
- **Name a gate's file after its id.** `doctor --gate <id>` imports only
  `<id>.mjs`. A gate named otherwise still runs, at the cost of importing the
  whole `.maddu/gates/` folder.
- **Calling `runGates` from your own code:** pass `roots: { workRoot, stateRoot }`
  if a gate should judge a checkout other than `repoRoot`. The runner no longer
  works the pair out from the process's current folder.
- What this lets a host delete: a wrapper that ran one gate by importing only
  its file (system1 `runOneGate`), and checks that no `.maddu/gates/` file
  claims a builtin id (system1 `checkGateClaims`, `verifyGates`).
  [20-governance.md](20-governance.md#how-gates-load-v11600)

### v1.159.0

- **`maddu worker kill` now ends the process.** It used to change only the
  record. A script that calls it to tidy the worker list should call
  `maddu worker dismiss <id>` instead. The bridge has a matching
  `POST /bridge/workers/<id>/dismiss`.
- **Check the exit code.** `worker kill` returns 0 when the worker is stopped
  or had already ended, 1 when that could not be confirmed, and 3 when it
  refused and signalled nothing.
- **Workers already running when you upgrade cannot be killed by Máddu.** They
  have no launch record, so `kill` refuses. Stop them yourself, then use
  `dismiss`.
- **Older "killed" workers show as `dismissed`**, because those events never
  proved that a process had stopped. Code that reads worker status needs to
  know the new value.

### v1.158.0

- **Worktree sessions record to the worktree's own spine.** A Claude Code
  session working in a git worktree that has its own `.maddu/` now registers,
  binds and counts discipline there, the same root its `maddu slice-stop`,
  `register` and `lane claim` use, even when the app fires hooks from the
  primary checkout. A slice-stop in the worktree clears the discipline block.
  Sessions that earlier sessions of this kind left in the primary spine close
  through the stale sweep as usual. A host tool that reads a worktree
  session's role or binding should read the worktree's
  `.maddu/state/` (`session.active.json`, `discipline/sessions.json`).
  The fix is in the hook runtime, which the desktop app runs from the primary
  checkout, so `maddu upgrade` there covers worktrees branched before it.
  The root follows the Claude session's binding, so changing directory
  mid-session does not move it; a new SessionStart leaves the Claude id bound
  in one root only.
- **`session close` prints what it closed** on every stdout. A script that
  relied on its silence when piped will now see one `closed <id> (<root>)`
  line.

### v1.157.0

- **Host gates can be tracked.** `maddu-state-untracked` counts `.maddu/gates/`
  as durable. To commit your gates there, add `!.maddu/gates/` to the Máddu
  block in `.gitignore`. A host that copied gates in from elsewhere so they
  wouldn't be tracked under `.maddu/` can track them in place instead.
  [20-governance.md](20-governance.md#tracking-host-gates-v11570)
- **A gate can refuse `plan new`.** Declare `phase: 'pre-plan'`; `plan new` runs
  it first, with `ctx.mode === 'plan'` and the plan about to be created in
  `ctx.plan`. A refusal exits 1, or 2 for `verdict: 'hold'`. Gates without a
  phase are unaffected, and a repo that declares none behaves as before, with
  one exception: a gate file that fails to import now also refuses `plan new`
  (it may have been a pre-plan gate). Upgrade the installed runtime too
  (`maddu upgrade`): a newer CLI over an older runtime refuses `plan new` while
  a phased gate exists. A wrapper around `plan new` that existed only to run
  such a check can go.
  [20-governance.md](20-governance.md#gates-that-refuse-a-command-phase-v11570)
- **`OPERATOR_FEEDBACK` is a spine event type** (contract 1.23.0):
  `{ kind, target?, verdict?, digest, tags? }`. Name the text by digest; don't
  put it in the event, since the spine doesn't stop you and can't forget it.
  A host that recorded feedback as `INBOX_MESSAGE` with its own `kind`
  can append this type instead. Earlier events stay as they are; a reader that
  wants both has to read both. [event-schema.md](event-schema.md)
  Follow-up 2027-01-01: since v1.161.0 Máddu also writes this type itself
  (`maddu correct`, kinds `correction` and `disposition`).
- A gate file that fails to import now reports
  `could not load gate file <path>: <error>` instead of
  `gate threw: g.run is not a function`. Same `fail` status.

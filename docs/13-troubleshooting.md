# Troubleshooting

Common issues and fixes. If none of these match, run `maddu doctor --verbose` and read its output carefully — most problems are surfaced there.

## `Port 4177 already in use`

Another process is bound to the bridge port. Either stop the other process or run on a different port:

```bash
$ maddu start --port 4203
```

Setting `MADDU_PORT=4203` in the environment achieves the same thing. The cockpit URL becomes `http://127.0.0.1:4203`.

If you suspect a leftover `maddu start` is still running, check `lsof -i :4177` (Linux/macOS) or `netstat -ano | findstr :4177` (Windows).

## `maddu init` refuses to run

```
.maddu/ already exists in /path/to/repo.
  To pull newer framework files, run "maddu upgrade".
  To start over, delete .maddu/ first, or pass --force.
```

`init` is intentionally strict. Three options:

- You meant to upgrade an existing install — run `maddu upgrade` instead.
- You really want a clean install — `rm -rf .maddu/ maddu/ maddu.json` (you will lose all spine state), then re-run.
- You want to scaffold into a different repo — `cd` there.

## `Doctor flags "state containment leak"`

```
WARN  state containment  leaked at repo root: skills, mcp — move into .maddu/
```

Earlier prototypes (or hand-edits) sometimes put state at the repo root. Máddu's invariant is that every state directory lives under `.maddu/`. Move the offending directories:

```bash
$ git mv skills .maddu/skills
$ git mv mcp .maddu/mcp
```

Re-run `maddu doctor` to confirm.

## Stuck worker banner won't clear

A worker that hasn't heartbeat for >15 s appears as `stuck` in the cockpit. If the worker may still be running, stop it. That also clears the banner. Two ways:

1. Via the slash composer:
   ```
   /kill wkr_2026...
   ```
2. Or via CLI:
   ```bash
   $ maddu worker kill wkr_2026... --reason "stuck after slice 14"
   ```

The banner clears on the next poll, once the process is confirmed gone.

If Máddu refuses because it cannot tell whether the pid is still the worker, check the recorded pid (`maddu worker show <id>`) and stop the process yourself. Then clear the banner with `/dismiss <id>` or `maddu worker dismiss <id>`, which only changes the record.

## OAuth token not detected

The bridge looks for tokens in:

- Linux/macOS: `~/.config/maddu/auth/<provider>.json`
- Windows: `%APPDATA%\maddu\auth\<provider>.json`

Check the path:

```bash
$ maddu auth where
```

If the file is missing, re-run your OAuth helper (provider-specific) or add the key manually:

```bash
$ echo "sk-..." | maddu auth add anthropic --label "fix"
```

If the file exists but the worker still fails, check permissions — files must be `0600`, dirs `0700` on POSIX.

## `WSL ... execvpe(/bin/bash) failed: No such file or directory` (Windows)

Symptom from a dev tool or shell-driven script on Windows:

```
<3>WSL (NN - Relay) ERROR: CreateProcessCommon:818: execvpe(/bin/bash) failed: No such file or directory
```

**This is not a Máddu error.** Máddu itself runs on plain Node and never invokes bash. The error comes from the Windows Subsystem for Linux layer when something asks it to spawn `/bin/bash` but the active WSL distro is Docker Desktop's internal `docker-desktop` image — which is Alpine-based and only ships `/bin/sh`.

Diagnose:

```powershell
wsl --list --verbose
```

If the only entry is `docker-desktop` (or it's marked the default with a `*`), that's the culprit. Fix by installing a glibc-based distro and making it default:

```powershell
wsl --install -d Ubuntu
wsl --set-default Ubuntu
```

Open the Ubuntu Start-menu app once to set a username and password (one-time). Re-run whatever errored — bash is back.

Máddu's bridge, cockpit, and CLI continue to work whether or not WSL is configured.

## ESM import errors on Windows

```
SyntaxError: Cannot use import statement outside a module
```

The target repo's `package.json` is missing `"type": "module"`. `maddu init`'s template includes this, but custom installs or repos that strip it will trip. Add:

```json
{
  "type": "module"
}
```

Alternatively, ensure the Máddu files retain their `.mjs` extensions so Node treats them as ESM regardless.

## Cockpit shows "Offline" forever

Two causes:

1. `maddu start` is not running. Check the terminal where you launched it.
2. The bridge crashed. Check its terminal for a stack trace. Common crashes: corrupt JSON in `.maddu/state/*.json` (delete the file; it will rebuild from the spine). Or port collision (see above).

To verify the bridge is reachable:

```bash
$ curl -fsS http://127.0.0.1:4177/bridge/health
{"ok":true}
```

If `curl` succeeds but the browser doesn't, you have a localhost/proxy issue in the browser.

## `maddu doctor` failing on hard rules

Each hard-rule failure has a specific fix. Use `--verbose` to see exactly which files/lines triggered it.

| Failure | Likely cause | Fix |
|---|---|---|
| Rule #1 (files-only) | A `.db` / `.sqlite` file under `.maddu/` | Delete it. Máddu doesn't write DB files. |
| Rule #2 (no DB packages) | `better-sqlite3`, `sqlite3`, etc. in `package.json` | Remove from dependencies. |
| Rule #5 (no provider SDKs) | A file under `maddu/` imports `openai` / `anthropic` / etc. | Move the import into a worker subprocess. |
| Rule #6 (no token leaks) | A token-shaped string in `.maddu/**/*.{json,ndjson,md,txt,yaml}` | Find and remove it. Use git history to confirm it didn't escape. |
| Rule #8 (duplicate claims) | `.maddu/lanes/claims.json` has the same lane twice | Close the duplicate session, or hand-edit if both are dead. |

## "Invalid JSON body" from the bridge

You sent a malformed JSON request body. The bridge requires `Content-Type: application/json` and parseable JSON. Common gotchas:

- Curl with `-d "..."` on Windows PowerShell — quoting is tricky. Use `--data-raw` and `@file.json` with a real file when in doubt.
- Trailing commas in JSON — Máddu uses strict `JSON.parse`. No trailing commas.

## Doctor PASSes but events look wrong

The spine is canonical. If projections look wrong:

```bash
# Inspect the spine directly
$ maddu events list --limit 20

# Trigger a full memory rebuild from the spine
$ maddu memory extract --rebuild
```

If the spine itself is wrong, that is a bug — open an issue with the offending event id.

## Doctor reports `spine integrity` WARN/FAIL *(v0.15+)*

Run the full verifier for detail:

```bash
$ ./maddu/run spine verify
```

Common findings + remediation:

- **`unparseable`** — a line in `.maddu/events/*.ndjson` isn't valid JSON. Usually a partial write (power loss) or a hand-edit gone wrong. Locate the offending line via the segment + line number in the output; remove or fix it manually, then verify again.
- **`segment_gap`** — a numbered segment file is missing between the existing ones. Usually a botched filesystem operation. Restore it from your own backup of `.maddu/`, or accept the gap as a known void. Git history only helps if the repo tracks its event segments, as with [team sync](49-team-sync.md); git ignores them by default.
- **`orphan_approval_decided`** — an `APPROVAL_DECIDED` references an `approvalId` that doesn't exist in the spine. Almost always a synthetic test event left behind; locate via `./maddu/run spine show <id>` and remove if appropriate.
- **`duplicate_id`** — two events share the same id. Replay artifact; the first event is canonical.
- **`chain_broken` / `chain_stripped` / `chain_fork` / `chain_gap`** — the forward `prev_hash` chain is mismatched, missing a key, or forked. Severity depends on whether the chain is *post-cutover* (it shows a `FRAMEWORK_INSTALLED`/`FRAMEWORK_UPGRADED` at/after v1.98.0, or a `SPINE_CUTOVER` anchor). On a post-cutover (locked) chain a mismatch is **`chain_broken` FAIL** and a missing `prev_hash` key is **`chain_stripped` FAIL** — genuine tampering, since the funnel lock precludes a benign fork. On a pre-cutover / legacy chain the same shapes are only **`chain_fork` WARN** (an old lock-free concurrent fork or a hand edit) and **`chain_gap` WARN** (a pre-v1.14.0 keyless writer). Inspect the surrounding events; the record is never auto-repaired. Note the unkeyed limits (threat model scenario 11): a determined actor who recomputes the whole forward chain, or truncates the tail, verifies clean.
- **`duplicate_lane_release`** — a lane release followed a valid claim that was already released. This is WARN; current `maddu lane release` treats unclaimed releases as a no-op so new duplicates should not be written.
- **`orphan_lane_release`** — a lane release has no historical matching claim. This is FAIL; inspect the lane history and either restore the missing claim or remove the bad release after operator review.
- **`unknown_parent_session`** *(acknowledgeable since v1.154.0)* — a `SESSION_REGISTERED` / `SESSION_AUTO_REGISTERED` names a `parentSessionId` that this spine never registered. The usual cause is a session started from another repo's session: its `MADDU_PARENT_SESSION_ID` was inherited, so the new repo recorded a parent that only exists in the other repo's `.maddu/events/`. Since v1.112.0, registration drops such a parent. It keeps one only when it can't read the session list, so new cases are rare, but the old references stay FAIL forever. Hand-editing a post-cutover spine would only turn them into `chain_broken`. To clear them:

  ```bash
  $ ./maddu/run spine acknowledge --list
  # confirm the parent belongs to another repo, for example:
  #   grep -l <parent-sid> ../<other-repo>/.maddu/events/*.ndjson
  $ ./maddu/run spine acknowledge --parent-session <parent-sid> --reason "registered in <other-repo>; MADDU_PARENT_SESSION_ID leaked across repos"
  ```

  This appends one `SESSION_PARENT_ACKNOWLEDGED` event. The references then show as **`unknown_parent_session_acknowledged` WARN**. Doctor's `spine integrity` turns green (warn), and the checks it was holding back run again.
  - A reference that comes *after* the acknowledgement is reported again: a FAIL, or a WARN on a synced spine.
  - On a large spine, doctor's gate scans a capped prefix. When that prefix holds an `unknown_parent_session` FAIL, the gate verifies the whole spine before reporting it, so an acknowledgement past the cap still counts.
  - If the parent can't be accounted for, leave the FAIL alone and investigate instead: a parent id that resolves nowhere may mean a session was fabricated.
- **`session_parent_ack_malformed` / `session_parent_ack_unreasoned`** — WARN. An acknowledgement was ignored as a whole, and nothing it lists was downgraded. It lacks `schemaVersion` 1, a parent, a non-empty id list, or a reason. `maddu spine acknowledge` never writes these shapes, so look for a hand-written event.
- **`session_parent_ack_unmatched`** — WARN. One id that an acknowledgement lists is not an earlier, unacknowledged reference to that parent. The event's other ids still apply.
  - On a hand-written event, check the id.
  - From `maddu spine acknowledge` itself, these are the usual causes, and the verb reports each:
    - Another acknowledgement covered the reference first, because two runs overlapped. The reference is acknowledged, and the verb treats it as done.
    - A sync imported the parent's own registration, ahead of the reference in merged order. The reference no longer names an unknown parent, so nothing is owed, and the verb treats it as done.
    - On a synced spine, the reference sorts after the acknowledgement because its replica's clock is ahead. The reference stays unacknowledged, and the verb exits 1.
  - For anything else, `maddu spine verify` shows how each reference is reported now.

No `maddu spine repair` exists by design — the spine is sacred. Remediation is always manual, via `maddu checkpoint rollback`, or, for `unknown_parent_session` only, an appended acknowledgement.

## Doctor reports `approval ledger completeness` WARN *(v0.15+)*

Your spine contains pre-v0.15 `APPROVAL_REQUESTED` events whose policies would have auto-decided them, but no `APPROVAL_DECIDED` event was ever written (the old projector synthesized the decisions at read time). Fix with the migration tool:

```bash
$ ./maddu/run approval migrate-legacy-decisions --dry-run    # preview
$ ./maddu/run approval migrate-legacy-decisions              # append the missing events
```

Stop the bridge first if it's running. Append-only and idempotent — running twice does nothing.

## Doctor reports `active session cache` WARN *(v0.14+)*

The cached active session id in `.maddu/state/session.active.json` points at a session that's already closed in the spine. The cache self-heals on the next `maddu session heartbeat` or `maddu session close` call — the CLI clears the file and prompts for `session start`. Or clear it manually:

```bash
$ rm .maddu/state/session.active.json
$ ./maddu/run session start "<label>"        # register a fresh one
```

## Doctor reports `cli shim` WARN *(v0.14+)*

The project-local `./maddu/run` (POSIX) + `./maddu/run.cmd` (Windows) wrapper(s) are missing. `maddu init --force` or `maddu upgrade` reinstalls them. On POSIX, `chmod +x maddu/run` if the file exists but isn't executable.

## Working tree always dirty / Doctor reports `maddu state untracked` WARN *(v1.74.2+)*

Every `maddu` command appends to the spine (`.maddu/events/`) and refreshes projections (`.maddu/state/`), so if those paths are **git-tracked** the working tree is perpetually dirty — which blocks branch switches and buries real changes in noise. The on-disk spine is the source of truth, but it's *local* working state (like a reflog) and doesn't belong in git.

Fresh installs (v1.74.2+) get the right `.gitignore` automatically: `.maddu/*` is ignored except the durable, authored artifacts (`config/`, `skills/`, `plans/`, `wiki/`, `lanes/catalog.json`). Installs created before that tracked everything; the `maddu state untracked` gate detects it and prints the exact, non-destructive fix — untrack the runtime state (it stays on disk, just leaves the index):

```bash
$ git rm -r --cached .maddu/events .maddu/state .maddu/sessions   # exact list is in the doctor output
$ git commit -m "stop tracking Máddu runtime state"
```

After that, the shipped `.gitignore` keeps them out and the tree stays clean.

## Doctor reports `framework currency` INFO/WARN *(v1.75.0+)*

```
INFO  framework currency  v1.50.0 is 60d old — run `maddu upgrade` to check for a newer release
WARN  framework currency  v0.19.0 is 400d old — likely behind; run `maddu upgrade`
```

The **staleness FLOOR** — a purely offline age check computed from your
install's own `version.json` `released` date (no network, works on a private
repo and a cold off-fleet clone). It is a *reminder to check for a newer
release*, not a claim that one exists: an offline install can't know the latest
version, but elapsed time since its own release is a sound proxy. Thresholds:
≤30 days current (no line), 31–90 days INFO, >90 days WARN. It never FAILs, so
an old-but-still-latest install never breaks a doctor run.

`maddu orient` shows the same nudge at session start. To clear it, run `maddu
upgrade` (pulls the latest framework from GitHub). The precise "you are N
versions behind" delta across all your repos is a separate fleet view.

## Where to ask for help

- The `?` Docs popup in the cockpit has the full doc set.
- `maddu doctor --verbose` is your first stop.
- GitHub issues: <https://github.com/frdyx/maddu/issues>.

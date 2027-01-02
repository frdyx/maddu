# The slice-stop ritual

A **slice-stop** is the structured record an agent emits at the end of a working slice. It is the only path into hindsight memory and the only mechanism by which the system learns from agent activity.

## When to run a slice-stop

Run a slice-stop when:

- A focused chunk of agent work has produced a concrete outcome (shipped feature, fixed bug, captured discovery).
- You are about to switch contexts or close the session.
- You hit a stopping condition (gate failed, blocker found, decision needed from the operator).

Do **not** run a slice-stop for:

- Pure conversational answers with no repo change.
- When the operator has explicitly said "do not write files."

## The payload

Run with the CLI:

```bash
$ maddu slice-stop \
    --session ses_2026... \
    --lane cockpit-shell \
    --summary "Approvals route renders open + ledger" \
    --action "Wrote renderApprovals(), wired badge counter, added allow-always policy CTA" \
    --targets "cockpit.js,cockpit.css" \
    --paths "maddu/cockpit/" \
    --gates "doctor,events-replay" \
    --learnings "Approvals must auto-decide via policy before surfacing in UI;Badge counter belongs in chrome, not the route" \
    --next "Wire deny-always in CLI;Add per-tool policy presets" \
    --reason "ship the approvals route"
```

Field meanings:

| Flag | Required | Meaning |
|---|---|---|
| `--session` | yes | The acting session id. |
| `--summary` | yes | One sentence: what happened. |
| `--lane` | recommended | Which lane the work belonged to. |
| `--action` | recommended | One paragraph: what specifically changed. |
| `--targets` | recommended | Files modified (comma-separated). |
| `--paths` | recommended | Directories touched (comma-separated). |
| `--gates` | recommended | Focused gates / checks that ran (comma-separated). |
| `--learnings` | recommended | Discoveries and rules that emerged. **Semicolon-separated** because entries often contain commas. |
| `--next` | recommended | Follow-ups for the next slice. **Semicolon-separated**. |
| `--reason` | optional | Why this slice was requested. |

HTTP equivalent:

```bash
$ curl -X POST http://127.0.0.1:4177/bridge/slice-stop \
    -H "content-type: application/json" \
    -d '{
          "sessionId": "ses_...",
          "lane": "cockpit-shell",
          "summary": "Approvals route renders open + ledger",
          "action": "...",
          "targets": ["cockpit.js","cockpit.css"],
          "paths": ["maddu/cockpit/"],
          "gates": ["doctor"],
          "learnings": ["Approvals must auto-decide via policy"],
          "next": ["Wire deny-always in CLI"],
          "reason": "ship the approvals route"
        }'
```

## What slice-stop produces

1. **A `SLICE_STOP` event on the spine.** Permanent, append-only, deterministic id.
2. **Hindsight extraction.** The same process that wrote the event then parses the payload and emits typed facts to `.maddu/state/memory.ndjson`:
   - Every `learnings` entry → a `rule` or `discovery` fact (heuristic).
   - Every `next` entry → a `followup` fact.
   - Every `targets` entry → a `touched` fact.
   - Every `gates` entry → a `gate` fact.
   - The `summary` → a `summary` fact.
   Each fact carries provenance back to the originating `SLICE_STOP` event id. See [10-skills-and-hindsight.md](10-skills-and-hindsight.md).
3. **Surfaces.** The slice-stop shows in `maddu status`, in the cockpit Operations route, and (later) in any skill distilled from it.

## Automatic checks at stop (v1.17.0)

Every slice-stop runs two deterministic, **WARN-only** checks over its paths — recorded on the `SLICE_STOP` event and printed, never blocking the stop:

- **Change risk.** A risk level (`none` → `critical`) classified from the touched paths: edits to `auth` / secrets / tokens / `schema` / migrations, or a broad change across many files, rank highest. A **high/critical** slice escalates the post-stop auto-review past its cooldown. The level lives on the event so `orient` and the audit trail surface it.
- **Declared deliverables.** Each `--targets` file is verified to actually exist on disk (or show in git as deleted/renamed). A target that's *named but absent* — a worker reporting a deliverable it never produced — is flagged. This catches hollow claims, and it covers spawned sub-workers too (they run the same ritual).

Both are best-effort: a non-git workspace or an unreadable path degrades to `none` rather than ever erroring. They make every stop self-auditing without adding a gate. See [40-architecture-drift.md](40-architecture-drift.md) for the related *structural* drift gate.

## Attaching evidence (v1.164.0)

`--evidence <path>[,<path>…]` records what a reviewer should open first — a screenshot of the new screen, a short video, a state chart, a test log. Each file is hashed and stored on the event as `{ path, sha256, bytes, kind }`; the cockpit's Roadmap slice index shows the count and the inspector lists the files.

- **A hash is version identity, not proof.** It says *which* file was pointed at, not that the work is right. Evidence is never counted as a deliverable, so it does not satisfy the completion-claim check or raise an autonomy score. Run the gate or test for that.
- **Keep it in the checkout.** Paths must resolve (through links and junctions) to a regular file inside the checkout; copy a screenshot into an untracked folder such as `shots/` first. Windows device names, UNC and namespace paths, alternate data streams and secret-looking names are refused.
- **One bad path refuses the stop.** You asked for the evidence, so a typo stops the stop (exit 2) instead of recording one without it. Nothing is written.
- **What travels.** File names and hashes go wherever the event goes: the OTEL export, search, replica sync and workspace fan-out. The files never travel, and a path is relative to the checkout that ran the stop, so a worktree's file may not exist in the primary checkout.
- **Not a snapshot.** The file is hashed by descriptor and refused if it is replaced or changes while it is read, as far as the file system reports it.

## How slice-stop is different from a commit

- A commit is git's record of file content. A slice-stop is Máddu's record of agent intent and outcome.
- One slice-stop may span many commits, or none. One commit may belong to many slices, or none.
- Slice-stops live in the spine; commits live in git. They are independent and complementary.

## Recommended patterns

- **Tight slices.** One summary sentence. If you can't summarize in one sentence, the slice was probably two slices in a trench coat.
- **Honest learnings.** "X did not work because Y" is a more useful fact than "shipped X."
- **Concrete next.** "Wire deny-always in CLI" beats "polish CLI."
- **Targets and paths.** These feed search and memory indexing — fill them in.
- **Gates.** If you ran focused gates or doctor, list them. Memory uses them as quality signals.

## Distilling a skill from a slice-stop

If the slice produced a reusable pattern, distill it into a SKILL.md:

```bash
$ maddu skill from-slice evt_2026... --title "How we wire cockpit routes"
distilled  skl_...  How we wire cockpit routes
  from evt_2026...
```

The skill body is drafted from the slice-stop's `summary`, `action`, and `learnings`. Edit `.maddu/skills/<id>.md` by hand to finalize.

## See also

- [10-skills-and-hindsight.md](10-skills-and-hindsight.md) — memory extraction and skills.
- [02-concepts.md](02-concepts.md) — concept overview.
- [03-cli-reference.md](03-cli-reference.md) — full `maddu slice-stop` reference.

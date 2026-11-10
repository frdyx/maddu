---
name: maddu-blast
description: Chained autonomous run (register → claim, never --force → loop until done → slice-stop). Standard tier required. (v1.1.0)
maddu-version-min: 1.1.0
---

The operator wants a chained autonomous run on: **$ARGUMENTS**.

Blast is the v1.1.0 high-confidence path. Chain WITHOUT asking unless:
- governance mode is `strict` (then defer to `/maddu-autopilot`)
- a hard-rule refusal lands
- the lane is held by a live session (never `--force` it)

Execute this sequence:

1. `./maddu/run register` — idempotent on `MADDU_SESSION_ID`. Export the id.
2. `./maddu/run governance show` — read the mode. If `strict`, switch to
   `/maddu-autopilot` semantics (ask on lane collision).
3. `./maddu/run suggest --task "$ARGUMENTS" --emit-lane` — capture the
   lane. If empty, default to `harness`.
4. `./maddu/run lane claim --lane <lane> --focus "$ARGUMENTS"` — claim.
   On a rule #8 collision, never retry with `--force`: a forced claim
   steals live work. Run `./maddu/run lane list` and match the holder on
   the spine; release and re-claim only if that session is closed (or your
   own child), otherwise stand down and surface it to the operator.
5. `./maddu/run loop ralph --goal "$ARGUMENTS" --verify "<sensible
   verify cmd>"` — persist-until-done. Stuck-detection halts at 2x
   identical fails.
6. On loop completion or halt — slice-stop and release the lane.

Discipline:

- The blast slash exists to remove unconditional asks; only block on
  governance:strict OR a hard-rule refusal.
- Loop iterations + lane events emit triggered_by lineage; the auto-
  trigger gauntlet (rule #9) is satisfied by construction.
- If `$ARGUMENTS` is empty → ask "What should I blast?" once.

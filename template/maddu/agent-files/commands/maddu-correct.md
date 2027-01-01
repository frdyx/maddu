---
name: maddu-correct
description: Record the operator's correction ("don't do X again") on the spine, in the operator's own words, so it stays open until it is dispositioned — or show which corrections are still open.
maddu-version-min: 1.161.0
---

The operator corrected you, or asked about their corrections.

**Output discipline:**

- The operator corrects you, or says "don't do X again" / "never …" / "stop
  doing …" → `./maddu/run correct "<the operator's words>"`. Use their words
  exactly — quote them, never paraphrase or summarise. Add
  `--target <path|evt-id>` when the correction is about one file or event.
  Then tell the operator the correction id it printed and that it is open.
- "which corrections are open", "show my corrections" →
  `./maddu/run correct status` (`--all` for closed ones too), then re-print it
  inside a fenced code block.
- Resolve only when the operator explicitly asks:
  `./maddu/run correct resolve <id> --eliminated <commit>` (a commit made the
  mistake impossible), `--prose "<why>"` (kept as written guidance) or
  `--rejected "<why>"`. Never resolve a correction on your own initiative.

Notes:

- The text is stored in plain text under `.maddu/feedback/` (untracked, local);
  only its sha256 digest goes on the spine. Don't put secrets in a correction.
- Tell the operator you picked `/maddu-correct`.

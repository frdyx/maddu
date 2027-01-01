---
name: maddu-check
description: List, run or baseline the checks declared as data in .maddu/config/checks.json — the checks a correction ends in.
maddu-version-min: 1.162.0
---

The operator asked about the declared checks, or wants a lesson turned into a check.

**Output discipline:**

- "which checks do we have", "list the checks" → `./maddu/run check list`,
  then re-print it inside a fenced code block.
- "run the checks", "do the checks pass" → `./maddu/run check run`. A failing
  check prints its `fix:` line: act on it. Exit 1 means a `fail`-severity
  check failed.
- "turn this into a check", "make sure this never comes back" → propose a
  `checks.json` entry (kind, paths, pattern or command, a `fix` line, and the
  correction id in `sources`) and show it to the operator before writing it.
  Never invent a pattern the operator did not agree to.
- (v1.163.0+) Give the entry an `example` (the violation it must catch) and
  confirm it with `./maddu/run check run --id <id> --example` before
  proposing `correct resolve <correction-id> --check <id>`.
- `./maddu/run check baseline` only when the operator explicitly asks: it
  loosens the check (matches present now stop failing).

Notes:

- A `cmd` check runs a shell command in the repository root, and only where
  its `runIn` says. Treat `checks.json` edits like code changes.
- Tell the operator you picked `/maddu-check`.

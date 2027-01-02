# Auth and imports

Two surfaces with overlapping security guarantees:

- **Auth** — OAuth and API-key storage. Multi-key rotation. Device-bound.
- **Imports** — bringing foreign artifacts (skills, lanes, schedules) into the repo while guaranteeing no secret enters the spine.

Together they implement hard rule #6 (no token export) and a secret-rejecting gateway for everything else.

## Where tokens live

OAuth tokens and raw API keys live in OS-bound directories:

| OS | Path |
|---|---|
| Linux/macOS | `~/.config/maddu/auth/` |
| Windows | `%APPDATA%\maddu\auth\` |

POSIX directories are created `0700`; files are created `0600`. The bridge never serializes these values into responses — `GET /bridge/auth/<provider>` returns only `…tail4` masks.

### How the store protects itself (S02A)

- **Provider ids are checked where they become a path.** 1–64 letters, digits, `.`, `_` or `-`; no `..`, no trailing dot, no Windows device name (`con`, `nul`, `com1`…). Anything else is `invalid-provider` (HTTP 400), so no caller can name a file outside `auth/`.
- **Writes are atomic.** A change is written to a temp file beside the store (created `0600`), flushed to disk, then renamed over `<provider>.json`. If anything fails before the rename, the previous file is unchanged and the temp file is removed. If the rename or the final directory flush reports an error, Máddu reads the file back: the new contents mean the change stands; anything else is an error and you should check the file. POSIX flushes the file and its directory; Windows has no directory flush, so a power cut right after a change can lose that one change.
- **One writer at a time.** Each change runs under a per-provider lock file (`auth/.<provider>.lock`), so the bridge, a CLI command and the comms loop cannot overwrite each other's updates. The lock always names its owner (process and host). A lock whose owner process has died on this machine is taken over; a live owner is waited for (15 s, then `locked`); an unreadable or foreign lock is never taken over.
- **The directory is checked too.** `maddu/` and `maddu/auth/` must be real directories, not links or junctions, and on POSIX must be yours, with `auth/` private (`0700`) and `maddu/` not writable by group or others. On Windows, privacy comes from the per-user ACL that `%APPDATA%` already has; Máddu neither checks nor changes ACLs, so a profile folder shared with other accounts is not detected. Otherwise every command stops with `unsafe-dir` before reading or writing anything.
- **Every change is audited.** A change and its spine event (`AUTH_KEY_ADDED`, `…_ROTATED`, …) are saved together in the store file, then the event is recorded and cleared. If recording fails, the change still stands, the command reports `audit-pending`, and the event is recorded by the next change in that repo.
- **A damaged store is never treated as empty.** Reading tells these apart, and every change (add, remove, rate-limit, pick) refuses a damaged store:

  | Code | Meaning |
  |---|---|
  | (none) | the file does not exist yet: an empty store |
  | `unreadable` | the file exists but cannot be read (permissions, locked by another program) |
  | `corrupt` | not valid JSON (for example a truncated write from an older version) |
  | `invalid-schema` | valid JSON, but not a store this version understands |
  | `unsafe-type` | the path is a folder, a link or a device, not a regular file |
  | `unsafe-mode` | POSIX only: readable by group/others, or owned by another user |
  | `unsafe-dir` | `maddu/` or `maddu/auth/` is a link/junction or not a directory, or (POSIX) not yours / not private |

  Messages name the provider and the code, never the file's contents. `maddu auth list` shows a damaged provider with its code; the bridge answers `409 {error: <code>}`.
- **No usable key is a hold.** If every key is rate-limited, no key is handed out: workers and the comms loop get nothing until one is ready. `GET /bridge/auth/<provider>` includes `status`: `ready`, `no-keys` or `all-rate-limited` with `nextReadyAt`.
- **Labels are shown and recorded**, so a label containing the key value is refused (`label-contains-secret`). The Telegram and Discord plugins label their tokens `bot-token`.
- Máddu never reads or copies Claude Code or Codex login files.

Check the path Máddu is using:

```bash
$ maddu auth where
storage: /home/you/.config/maddu/auth
platform: linux (POSIX dirs are chmod 0700, files 0600)
```

## OAuth flows

Máddu does OAuth in spawned worker subprocesses, not in the bridge. The high-level shape:

1. Operator runs a provider-specific OAuth helper that opens the vendor's auth page.
2. The helper runs PKCE locally (`crypto.randomBytes` + `createHash('sha256')` — no third-party PKCE library).
3. The helper writes the resulting tokens to `<auth-dir>/<provider>.json` with mode 0600.
4. The bridge reads the tokens at spawn time and injects them into worker env.

Anthropic and OpenAI flows are supported. Other providers can be added by writing a small helper and registering it as a runtime.

## Multi-key rotation

Some providers (and some operators) need multiple keys with rotation. Máddu's auth store is multi-key by default.

### Add a key

```bash
$ echo "sk-ant-..." | maddu auth add anthropic --label "personal-key"
added  key_2026...  …4f9c  (personal-key)
```

Or from a file:

```bash
$ maddu auth add anthropic --value-file /tmp/secret.txt --label "ci-key"
```

### List keys (masked)

```bash
$ maddu auth list
AUTH PROVIDERS  (1)
  anthropic         2 keys  active tail: …4f9c

$ maddu auth keys anthropic
KEYS for anthropic  (2)
  key_2026...01  personal-key  …4f9c  ready
    added: 2026-05-14 09:00:00Z  last used: 2026-05-14 12:35:00Z
  key_2026...02  ci-key         …a201  rate-limited until 2026-05-14 12:40:00Z
    added: 2026-05-12 16:00:00Z  last used: 2026-05-14 12:30:00Z
```

### Mark rate-limited

If a key returns 429 from the provider, mark it and Máddu will rotate to the next ready key:

```bash
$ maddu auth rate-limit anthropic key_2026...02 --minutes 10
rate-limited  key_2026...02  until 2026-05-14 12:40:00Z
```

### Remove

```bash
$ maddu auth remove anthropic key_2026...02
removed  key_2026...02
```

### Reveal (dangerous)

Prints the raw value to stdout — for piping into env vars during manual testing. Requires `--confirm`.

```bash
$ maddu auth reveal anthropic key_2026...01 --confirm
sk-ant-...
```

The HTTP API never returns the raw value. `reveal` reads the store through the same checks as every other command (valid provider id, no damaged file).

### Recovery

Máddu never deletes or rewrites a damaged store on its own. To repair one:

1. **Keep a copy first.** Copy `<auth-dir>/<provider>.json` somewhere private (it may hold live keys; don't put it in a repo or a ticket).
2. **By code:**
   - `unsafe-mode` (POSIX): `chmod 600 <file>` and make sure you own it (`chown`).
   - `unsafe-type`: something that is not a regular file sits at the path. Move it away and add the keys again.
   - `unreadable`: fix the permissions, or close the program holding the file.
   - `corrupt` / `invalid-schema`: if you can recover the key values from the copy, move the file away and `maddu auth add` them again. Otherwise move it away, then create new keys at the provider.
   - `commit-unconfirmed`: Máddu could not tell whether the change was saved: reading the file back failed, or it held neither the old nor the new content. Run `maddu auth keys <provider>` to see what is there before retrying.
   - `locked` for more than a few seconds: another process holds `auth/.<provider>.lock`. If no Máddu process is running, delete that lock file and any `auth/.<provider>.lock.steal` next to it.
   - `unsafe-dir`: replace the link or junction with a real directory (move the store files into it), or on POSIX `chmod 700` the directory and make sure you own it.
   - `audit-pending` is not damage: the change was saved and its event is waiting in the store. Fix what stops the spine from being written (see `maddu doctor`); the next `maddu auth` change in that repo records it.
3. Leftover `auth/.<provider>.*.tmp` files come from an interrupted write and never hold the live store. They may hold key values: delete them.

## Why no token export

Hard rule #6: **tokens are device credentials, not portable identity.** `maddu export` (when it lands) will scrub them from portable bundles. `maddu import` refuses to overwrite existing tokens. There is no "sync tokens across machines" feature, by design.

## The import gateway

The import gateway lets you pull foreign artifacts into the repo — a SKILL.md someone shared, a lane catalog from a sibling project, a schedule someone published — while guaranteeing provider secrets cannot enter the spine.

### How it works

1. You hand the gateway a payload + a `kind` (skill, lane, schedule, etc.).
2. The gateway scans the entire JSON for **key-shaped values** — patterns like `sk-…`, `sk-ant-…`, `ghp_…`, `AKIA…`, `AIza…`, OAuth bearer prefixes.
3. If **any** match is found, the **whole payload is rejected**. The rejection record stores only the JSON path and the pattern name — never the offending value.
4. If clean, the payload is dispatched into the typed write path (skill registry, lane catalog, etc.) and recorded in the accepts log.

### Submit

```bash
$ maddu import submit --kind skill --file /tmp/foreign-skill.json
accepted  imp_2026...  kind:skill  refId:skl_2026...
```

If rejected:

```bash
$ maddu import submit --kind skill --file /tmp/bad-skill.json
REJECTED  imp_2026...  reason: secret-shape detected in payload
  offending paths:
    body  (sk-ant-…)
```

### Scan (dry-run)

Check a payload without dispatching:

```bash
$ maddu import scan --file /tmp/foreign-skill.json
✓ clean  no secrets detected — safe to submit
```

### Inspect history

```bash
$ maddu import list          # accepted
$ maddu import rejections    # rejected (paths + patterns only, never values)
```

HTTP equivalents under `/bridge/imports/*`. See [05-bridge-endpoints.md](05-bridge-endpoints.md).

## See also

- [hard-rules.md](hard-rules.md) — rules #4 (no broad deps), #5 (no SDKs), #6 (no token export).
- [03-cli-reference.md](03-cli-reference.md) — `maddu auth` and `maddu import` flags.
- [04-cockpit-tour.md](04-cockpit-tour.md) — `#auth` and `#imports` routes.

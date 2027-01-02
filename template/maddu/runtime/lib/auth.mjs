// Multi-API-key store with rotation.
//
// Hard rule: tokens NEVER leave the device. They live in the OS-appropriate
// config dir:
//   Linux/macOS: $XDG_CONFIG_HOME/maddu/auth/  (fallback: ~/.config/maddu/auth/)
//   Windows:     %APPDATA%\maddu\auth\
//
// Per-provider file (<provider>.json) holds the key list. Each record:
//   { id, label, tail (last 4 chars for display), addedAt, lastUsedAt,
//     rateLimitedUntil, value (NEVER returned over HTTP) }
//
// The spine records only metadata events (AUTH_KEY_ADDED, …_REMOVED,
// …_ROTATED, …_RATE_LIMITED). Key VALUES are never appended to the spine.
//
// v1.166.0 (S02A) — the store is crash-safe and unambiguous:
//   • A provider id is validated where it becomes a path (1–64 of letters,
//     digits, `.` `_` `-`; no `..`, no trailing dot, no Windows device name),
//     so no caller (CLI, bridge, plugin) can name a file outside auth/.
//   • Reading tells faults apart, as CredentialStoreError codes: a missing file
//     is an empty store; `unreadable`, `corrupt`, `invalid-schema`,
//     `unsafe-type` (not a regular file, or a link) and `unsafe-mode` (POSIX:
//     group/other bits or another owner) are errors. Every mutation refuses a
//     damaged store, so it is never overwritten as if it were empty. Fault text
//     names the provider and the code, never file content.
//   • A write goes to a same-directory temp file created 0600, is fsync'd, then
//     renamed over the store. A failure before the rename keeps the previous
//     bytes and removes the temp file. If the rename reports failure, or the
//     directory fsync fails after it, the file is read back: the new bytes mean
//     committed, anything else is `write-failed` / `commit-unconfirmed`.
//     Durability: fsync of file and (POSIX) directory; Windows has no
//     directory fsync, so a power cut right after a write may lose that write.
//   • Read-modify-write runs under a per-provider lock file in auth/, so the
//     bridge, a CLI and the comms loop never lose each other's updates. The
//     lock is published with link() from a temp file holding its owner record,
//     so it never exists without an owner (append-lock's bodyless-reclaim
//     window does not apply); only a same-host holder proven dead is stolen.
//   • auth/ and its parent maddu/ must be real directories (no link or
//     junction); on POSIX auth/ must be ours and 0700 (`unsafe-dir`).
//   • Spine events for a change are stored in the file (pendingAudit) in the
//     same commit, then appended and cleared: a failed append is retried on
//     the next change instead of being lost (`audit-pending` says so).
//   • No usable key (all rate-limited) is a hold: activeValue returns null and
//     credentialStatus says `all-rate-limited` with the earliest ready time.
//     It never hands out a key that is still rate-limited.

import { readFile, readdir, chmod, unlink, open, rename, lstat, link, writeFile } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { platform, hostname } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { append, readAll, EVENT_TYPES } from './spine.mjs';
import { configDir, ensureConfigDir } from './config-dir.mjs';

const WIN = () => platform() === 'win32';
const LOCK_WAIT_MS = 15_000;
// A rotation or a first pick writes lastUsedAt; a repeat pick of the same key
// refreshes it at most this often (the comms loop asks every 1.5 s).
const LAST_USED_REFRESH_MS = 60_000;

export class CredentialStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CredentialStoreError';
    this.code = code;
  }
}

const HINTS = {
  'unreadable': 'the file exists but cannot be read (permissions?)',
  'corrupt': 'the file is not valid JSON',
  'invalid-schema': 'the file is JSON but not a credential store this version understands',
  'unsafe-type': 'the path is not a regular file (a folder, link or device)',
  'unsafe-mode': 'the file is readable by other users or owned by someone else; `chmod 600` it',
  'write-failed': 'the new store could not be written; the previous file is unchanged',
  'commit-unconfirmed': 'the store was renamed into place but reading it back did not match; check it before retrying',
  'locked': 'another process is holding the store lock',
  'unsafe-dir': 'the auth directory (or its parent) is a link/junction, not a directory, or (POSIX) not private to you',
  'audit-pending': 'the change was saved, but its spine event could not be recorded yet; it is kept in the store and recorded on the next change',
};
function fault(code, provider, detail = null) {
  const d = detail ? ` (${String(detail).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20)})` : '';
  return new CredentialStoreError(code, `credential store "${provider}": ${code}${d}. ${HINTS[code] || ''} See docs/12-auth-and-imports.md#recovery.`);
}

// ── provider ids and paths ─────────────────────────────────────────────────
const PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
export function validateProviderId(p) {
  if (typeof p !== 'string' || !PROVIDER_RE.test(p) || p.endsWith('.') || p.includes('..') || WIN_RESERVED.test(p)) {
    // The rejected input is never echoed: it may be anything, even a pasted key.
    throw new CredentialStoreError('invalid-provider', 'invalid provider id: use 1-64 letters, digits, ".", "_" or "-" (no "..", no trailing dot, no device name)');
  }
  return p;
}

// v1.139.0 (register E3): the config-dir rule lives in config-dir.mjs; this
// module only appends its `auth` segment.
function authDir() {
  return join(configDir(), 'auth');
}

// maddu/ and maddu/auth/ are Máddu's own levels: each must be a real
// directory, never a link or junction (Node reports a junction as a link);
// on POSIX both must be ours and auth/ private. Levels above (APPDATA, a
// redirected profile) are the OS's business and are not second-guessed.
async function guardAuthDir() {
  const uid = !WIN() && typeof process.getuid === 'function' ? process.getuid() : null;
  for (const [d, priv] of [[configDir(), false], [authDir(), true]]) {
    let st;
    try { st = await lstat(d); } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw fault('unsafe-dir', '(directory)', e.code);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw fault('unsafe-dir', '(directory)');
    // auth/ private (no group/other bits); maddu/ at least not writable by
    // group/others, so nobody else can swap auth/ out after this check.
    if (uid != null && (st.uid !== uid || (st.mode & (priv ? 0o077 : 0o022)) !== 0)) throw fault('unsafe-dir', '(directory)');
  }
  return authDir();
}

async function ensureDir() {
  await guardAuthDir(); // refuse before creating anything through a link
  await ensureConfigDir('auth');
  return guardAuthDir();
}

function providerFile(provider) {
  validateProviderId(provider);
  const dir = resolve(authDir());
  const f = resolve(dir, `${provider}.json`);
  if (dirname(f) !== dir) throw new CredentialStoreError('invalid-provider', 'invalid provider id: resolves outside the auth directory');
  return f;
}

// ── test seam (write/read steps) ───────────────────────────────────────────
const O_NOFOLLOW = FS.O_NOFOLLOW || 0;
const realOps = {
  // Open without following a link where the OS can, then check the opened
  // handle is the regular file lstat saw (closes the lstat→read swap window).
  readFile: async (f, seen) => {
    const fh = await open(f, FS.O_RDONLY | O_NOFOLLOW);
    try {
      const st = await fh.stat();
      if (!st.isFile() || (seen && (st.ino !== seen.ino || st.dev !== seen.dev))) {
        throw Object.assign(new Error('changed under us'), { code: 'EUNSAFE' });
      }
      return await fh.readFile('utf8');
    } finally { await fh.close(); }
  },
  openTemp: (f) => open(f, 'wx', 0o600),
  readBack: (f) => readFile(f, 'utf8'),
  unlinkTemp: (f) => unlink(f),
  lockWaitMs: LOCK_WAIT_MS,
  write: (fh, data) => fh.writeFile(data),
  sync: (fh) => fh.sync(),
  rename: async (a, b) => {
    // Windows: a reader or scanner holding the target can make the replace
    // fail transiently; retry briefly before reporting.
    for (let i = 0; ; i++) {
      try { return await rename(a, b); } catch (e) {
        if (!WIN() || i >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
        await new Promise((r) => setTimeout(r, 25 * (i + 1)));
      }
    }
  },
  syncDir: async (d) => {
    if (WIN()) return; // no directory fsync on Windows
    const fh = await open(d, 'r');
    try { await fh.sync(); } finally { await fh.close(); }
  },
  onOpenTemp: null,
};
let ops = { ...realOps };
// Tests replace single steps to inject faults; returns a restore function.
export function __setAuthOpsForTest(partial) {
  const prev = ops;
  ops = { ...ops, ...partial };
  return () => { ops = prev; };
}

// ── masking ────────────────────────────────────────────────────────────────
function genKeyId(value) {
  // Deterministic id so re-adding the same key replaces in place.
  const h = createHash('sha256').update('maddu-auth-v1\0' + value).digest('hex').slice(0, 16);
  return `key_${h}`;
}

function tailOf(value) {
  return value && value.length > 4 ? value.slice(-4) : (value || '').replace(/./g, '*');
}

function maskRecord(r) {
  // What gets returned over HTTP / shown in cockpit — never the raw value.
  // The tail is derived from the value, never trusted from the file, and a
  // stored label that contains the value is hidden.
  return {
    id: r.id,
    label: typeof r.label === 'string' && r.value && r.label.includes(r.value) ? '[label hidden: contains the key]' : r.label,
    tail: tailOf(r.value),
    addedAt: r.addedAt,
    lastUsedAt: r.lastUsedAt,
    rateLimitedUntil: r.rateLimitedUntil
  };
}

// POSIX only: a store must be private to its owner. Pure, so it is testable
// on any platform.
export function posixModeProblem(st, uid) {
  if ((st.mode & 0o077) !== 0) return 'unsafe-mode';
  if (uid != null && st.uid !== uid) return 'unsafe-mode';
  return null;
}

// ── read ───────────────────────────────────────────────────────────────────
const emptyDoc = (provider) => ({ schemaVersion: 1, provider, keys: [] });

function validateDoc(doc, provider) {
  const bad = () => fault('invalid-schema', provider);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw bad();
  if (doc.schemaVersion !== undefined && doc.schemaVersion !== 1) throw bad();
  if (!Array.isArray(doc.keys)) throw bad();
  const ts = (v) => v == null || (typeof v === 'string' && Number.isFinite(Date.parse(v)));
  for (const k of doc.keys) {
    if (!k || typeof k !== 'object' || typeof k.id !== 'string' || !k.id || typeof k.value !== 'string' || !k.value) throw bad();
    if (!(k.label == null || typeof k.label === 'string') || !(k.tail == null || typeof k.tail === 'string')) throw bad();
    if (!ts(k.addedAt) || !ts(k.updatedAt) || !ts(k.lastUsedAt) || !ts(k.rateLimitedUntil)) throw bad();
  }
  const values = doc.keys.map((k) => k.value);
  const holdsValue = (str) => typeof str === 'string' && values.some((v) => str.includes(v));
  for (const k of doc.keys) if (!KEY_ID_RE.test(k.id) || holdsValue(k.id)) throw bad();
  if (doc.pendingAudit !== undefined) {
    if (!Array.isArray(doc.pendingAudit)) throw bad();
    // Compare each decoded string, never JSON text (escaping would hide a value with " or \).
    const strings = (p) => [p.repoRoot, p.auditId, p.event.type, p.event.actor, ...Object.values(p.event.data)];
    for (const p of doc.pendingAudit) if (!validAuditEntry(p) || strings(p).some(holdsValue)) throw bad();
  }
}

// A key id is what Máddu generates (key_<hex>) or a legacy id of the same
// alphabet; never free text.
const KEY_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

// A queued audit entry is exactly what mutate() writes: one of the four auth
// event types, a flat data object of short primitives, nothing else.
const AUDIT_TYPES = () => new Set([EVENT_TYPES.AUTH_KEY_ADDED, EVENT_TYPES.AUTH_KEY_REMOVED, EVENT_TYPES.AUTH_KEY_ROTATED, EVENT_TYPES.AUTH_KEY_RATE_LIMITED]);
function validAuditEntry(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  if (Object.keys(p).some((k) => !['repoRoot', 'auditId', 'event'].includes(k))) return false;
  if (typeof p.repoRoot !== 'string' || !p.repoRoot || typeof p.auditId !== 'string' || !/^[0-9a-f]{24}$/.test(p.auditId)) return false;
  const e = p.event;
  if (!e || typeof e !== 'object' || Object.keys(e).some((k) => !['type', 'actor', 'lane', 'data'].includes(k))) return false;
  if (!AUDIT_TYPES().has(e.type) || e.lane !== null || !(e.actor == null || (typeof e.actor === 'string' && e.actor.length <= 200))) return false;
  if (!e.data || typeof e.data !== 'object' || Array.isArray(e.data)) return false;
  return Object.values(e.data).every((v) => v === null || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 200));
}

// The exact bytes each read came from, so a write can tell "previous file
// still there" from "unknown" (WeakMap: never serialized, never enumerable).
const priorText = new WeakMap();

async function readStore(provider) {
  const f = providerFile(provider);
  await guardAuthDir();
  let st;
  try { st = await lstat(f); } catch (e) {
    if (e.code === 'ENOENT') return emptyDoc(provider);
    throw fault('unreadable', provider, e.code);
  }
  if (!st.isFile()) throw fault('unsafe-type', provider);
  if (!WIN() && typeof process.getuid === 'function') {
    const p = posixModeProblem(st, process.getuid());
    if (p) throw fault(p, provider);
  }
  let text;
  try { text = await ops.readFile(f, st); } catch (e) {
    if (e.code === 'ENOENT') return emptyDoc(provider);
    if (e.code === 'EUNSAFE' || e.code === 'ELOOP') throw fault('unsafe-type', provider);
    throw fault('unreadable', provider, e.code);
  }
  let doc;
  try { doc = JSON.parse(text); } catch { throw fault('corrupt', provider); }
  validateDoc(doc, provider);
  priorText.set(doc, text);
  return doc;
}

// ── write ──────────────────────────────────────────────────────────────────
async function commitStore(provider, doc) {
  validateDoc(doc, provider);
  const dir = await ensureDir();
  const f = providerFile(provider);
  const data = JSON.stringify(doc, null, 2) + '\n';
  const tmp = join(dir, `.${provider}.${randomBytes(6).toString('hex')}.tmp`);
  const before = priorText.has(doc) ? priorText.get(doc) : null; // null = no file before
  // Read back: the text, null for "no file", or undefined for "could not tell".
  const readBack = async () => {
    try { return await ops.readBack(f); } catch (e) { return e.code === 'ENOENT' ? null : undefined; }
  };
  const cleanup = async () => {
    try { await ops.unlinkTemp(tmp); return null; } catch (e) { return e.code === 'ENOENT' ? null : tmp; }
  };
  const failed = async (code, e) => {
    const left = await cleanup();
    const err = fault(code, provider, e && e.code);
    if (left) {
      err.residue = left;
      err.message += ` A temporary copy that may hold key values could not be removed: ${left} — delete it.`;
    }
    return err;
  };
  let fh = null;
  try {
    if (ops.onOpenTemp) ops.onOpenTemp(0o600);
    fh = await ops.openTemp(tmp);
    await ops.write(fh, data);
    await ops.sync(fh);
    await fh.close(); fh = null;
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    throw await failed('write-failed', e); // before the rename: the store was not touched
  }
  try {
    await ops.rename(tmp, f);
  } catch (e) {
    // The rename may have happened and still reported failure: the file
    // decides. New bytes = committed; the exact previous bytes (or still no
    // file) = not committed; anything else, or no answer = unconfirmed.
    const back = await readBack();
    if (back === data) { await cleanup(); }
    else if (back === before && back !== undefined) throw await failed('write-failed', e);
    else throw await failed('commit-unconfirmed', e);
  }
  try { await ops.syncDir(dir); } catch {
    if ((await readBack()) !== data) throw fault('commit-unconfirmed', provider);
  }
  if (!WIN()) { try { await chmod(f, 0o600); } catch {} }
}

// ── store lock ─────────────────────────────────────────────────────────────
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try { process.kill(pid, 0); return true; } catch (e) {
    if (e && e.code === 'ESRCH') return false;
    if (e && e.code === 'EPERM') return true;
    return null;
  }
}
const readJson = async (p) => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The owner record is written to a private temp file first and published with
// link(), which fails if the lock exists: the lock never exists without its
// owner, so no "bodyless" reclaim is ever needed. A holder is stolen from only
// when it is on this host and its pid is proven dead (ESRCH), and only if the
// lock still carries that exact owner, under a second exclusive file
// (`.steal`) so two takeovers never interleave. Residual: a process that dies
// while holding `.steal` (a few microseconds) leaves it behind; waiters then
// time out with `locked` and the operator deletes it (docs: Recovery).
async function withStoreLock(dir, provider, fn) {
  const lockPath = join(dir, `.${provider}.lock`);
  const ownerId = randomBytes(12).toString('hex');
  const tmp = `${lockPath}.${ownerId}.tmp`;
  const stealPath = `${lockPath}.steal`;
  await writeFile(tmp, JSON.stringify({ ownerId, pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
  const deadline = Date.now() + ops.lockWaitMs;
  let held = false, lastCode = null;
  try {
    while (!held) {
      try { await link(tmp, lockPath); held = true; break; } catch (e) {
        lastCode = e.code;
        if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw fault('locked', provider, e.code);
      }
      const rec = await readJson(lockPath);
      if (rec && rec.host === hostname() && pidAlive(rec.pid) === false) {
        // Takeover is serialized by a second exclusive file: only the holder of
        // `.steal` may remove the dead lock, and it re-reads the lock under it,
        // so a lock another process just took is never removed.
        let guarded = false;
        try { await link(tmp, stealPath); guarded = true; } catch { /* someone else is taking over */ }
        if (guarded) {
          try {
            const cur = await readJson(lockPath);
            if (cur && cur.ownerId === rec.ownerId) await unlink(lockPath).catch(() => {});
          } finally {
            await unlink(stealPath).catch(() => {});
          }
          continue;
        }
      }
      if (Date.now() > deadline) throw fault('locked', provider, lastCode === 'EEXIST' ? null : lastCode);
      await sleep(15);
    }
  } finally {
    await unlink(tmp).catch(() => {});
  }
  try { return await fn(); } finally {
    const cur = await readJson(lockPath);
    if (cur && cur.ownerId === ownerId) await unlink(lockPath).catch(() => {});
  }
}

// Serialize read-modify-write per provider. `fn(doc)` returns
// { changed, result, event? }. The change and its spine events (pendingAudit)
// are committed together; the events are then appended and cleared. Events
// left pending by an earlier failed append are recorded first, in order, into
// the repo they belong to.
async function mutate(repoRoot, provider, fn) {
  validateProviderId(provider);
  const dir = await ensureDir();
  let auditError = null;
  const result = await withStoreLock(dir, provider, async () => {
    const doc = await readStore(provider);
    const hadPending = Array.isArray(doc.pendingAudit) && doc.pendingAudit.length > 0;
    const r = await fn(doc);
    const fresh = [].concat(r.event || []).map((event) => {
      const auditId = randomBytes(12).toString('hex');
      return { repoRoot, auditId, event: { ...event, data: { ...event.data, auditId } } };
    });
    if (!r.changed && !fresh.length && !hadPending) return r.result;
    const queue = [...(doc.pendingAudit || []), ...fresh];
    if (!queue.length) { // a change with no events (a lastUsedAt refresh): one commit
      delete doc.pendingAudit;
      await commitStore(provider, doc);
      return r.result;
    }
    if (r.changed || fresh.length) {
      doc.pendingAudit = queue;
      await commitStore(provider, doc);
    }
    // Entries left by an earlier run may already be in the spine (their append
    // worked, the clearing commit did not): skip those by auditId.
    let recorded = new Set();
    if (hadPending && doc.pendingAudit.some((p) => p.repoRoot === repoRoot)) {
      try { recorded = new Set((await readAll(repoRoot)).map((ev) => ev?.data?.auditId).filter(Boolean)); } catch (e) { auditError = e; }
    }
    const keep = [];
    for (const p of queue) {
      if (p.repoRoot !== repoRoot || auditError) { keep.push(p); continue; }
      if (recorded.has(p.auditId)) continue;
      try { await append(repoRoot, p.event); } catch (e) { auditError = e; keep.push(p); }
    }
    if (keep.length !== queue.length) { // something was recorded: clear it
      if (keep.length) doc.pendingAudit = keep; else delete doc.pendingAudit;
      // The change and its events are already saved and recorded; a failure
      // here only leaves entries queued, which the next change skips by id.
      try { await commitStore(provider, doc); } catch (e) { if (!(e instanceof CredentialStoreError)) throw e; }
    }
    return r.result;
  });
  if (auditError) throw fault('audit-pending', provider, auditError.code);
  return result;
}

// ── public API ─────────────────────────────────────────────────────────────
export async function listProviders() {
  await ensureDir(); // throws unsafe-dir for a redirected or shared auth dir
  let entries;
  try { entries = await readdir(authDir(), { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const ent of entries) {
    if (!ent.name.endsWith('.json') || ent.name.startsWith('.')) continue;
    const provider = ent.name.replace(/\.json$/, '');
    try {
      validateProviderId(provider);
      const doc = await readStore(provider);
      out.push({ provider, keyCount: doc.keys.length, activeKeyTail: (() => { const k = doc.keys.find((x) => !isRateLimited(x)); return k ? tailOf(k.value) : null; })(), fault: null });
    } catch (e) {
      if (!(e instanceof CredentialStoreError)) throw e;
      // A damaged store is listed with its fault instead of hiding or crashing the list.
      out.push({ provider, keyCount: null, activeKeyTail: null, fault: e.code });
    }
  }
  return out.sort((a, b) => a.provider.localeCompare(b.provider));
}

export async function listKeys(provider) {
  const doc = await readStore(provider);
  return doc.keys.map(maskRecord);
}

function isRateLimited(k, now = Date.now()) {
  if (!k.rateLimitedUntil) return false;
  return new Date(k.rateLimitedUntil).getTime() > now;
}

export async function addKey(repoRoot, { provider, value, label = null }, by = null) {
  validateProviderId(provider); // also covers a missing/empty provider
  if (typeof value !== 'string' || value.length < 8) throw new Error('value must be at least 8 chars');
  if (label != null && (typeof label !== 'string' || label.length > 120)) throw new Error('label must be a string of at most 120 chars');
  if (label && label.includes(value)) {
    throw new CredentialStoreError('label-contains-secret', 'the label contains the key value; labels are shown and recorded, so pick a label without it');
  }
  const id = genKeyId(value);
  return mutate(repoRoot, provider, (doc) => {
    const existingIdx = doc.keys.findIndex((k) => k.id === id);
    const now = new Date().toISOString();
    const record = {
      id,
      label: label || `key-${doc.keys.length + 1}`,
      tail: tailOf(value),
      addedAt: existingIdx >= 0 ? doc.keys[existingIdx].addedAt : now,
      updatedAt: now,
      lastUsedAt: null,
      rateLimitedUntil: null,
      value
    };
    if (existingIdx >= 0) doc.keys[existingIdx] = { ...doc.keys[existingIdx], ...record };
    else doc.keys.push(record);
    return {
      changed: true,
      result: maskRecord(record),
      event: { type: EVENT_TYPES.AUTH_KEY_ADDED, actor: by, lane: null, data: { provider, keyId: id, label: record.label, tail: record.tail, replaced: existingIdx >= 0 } }
    };
  });
}

export async function removeKey(repoRoot, provider, keyId, by = null) {
  return mutate(repoRoot, provider, (doc) => {
    const before = doc.keys.length;
    doc.keys = doc.keys.filter((k) => k.id !== keyId);
    if (doc.keys.length === before) return { changed: false, result: false };
    return { changed: true, result: true, event: { type: EVENT_TYPES.AUTH_KEY_REMOVED, actor: by, lane: null, data: { provider, keyId } } };
  });
}

export async function markRateLimited(repoRoot, provider, keyId, untilIso, by = null) {
  return mutate(repoRoot, provider, (doc) => {
    const k = doc.keys.find((x) => x.id === keyId);
    if (!k) throw new Error(`key ${keyId} not found for provider ${provider}`);
    k.rateLimitedUntil = untilIso || new Date(Date.now() + 60_000).toISOString();
    return {
      changed: true,
      result: maskRecord(k),
      event: { type: EVENT_TYPES.AUTH_KEY_RATE_LIMITED, actor: by, lane: null, data: { provider, keyId, until: k.rateLimitedUntil } }
    };
  });
}

// Pick the next usable key. Logs an AUTH_KEY_ROTATED event when we switch
// away from the previously-marked-active key (tracked via lastUsedAt).
// No usable key → null (a hold), never a still-rate-limited key.
async function pickActive(repoRoot, provider, by = null) {
  return mutate(repoRoot, provider, (doc) => {
    if (doc.keys.length === 0) return { changed: false, result: null };
    const now = Date.now();
    const chosen = doc.keys.find((k) => !isRateLimited(k, now));
    if (!chosen) return { changed: false, result: null };
    const prevActive = doc.keys.slice().sort((a, b) =>
      new Date(b.lastUsedAt || 0).getTime() - new Date(a.lastUsedAt || 0).getTime()
    )[0];
    const rotated = !!(prevActive && prevActive.lastUsedAt && prevActive.id !== chosen.id);
    const stale = !chosen.lastUsedAt || now - new Date(chosen.lastUsedAt).getTime() > LAST_USED_REFRESH_MS;
    const changed = rotated || prevActive.id !== chosen.id || stale;
    if (changed) chosen.lastUsedAt = new Date(now).toISOString();
    return {
      changed,
      result: { ...maskRecord(chosen), value: chosen.value }, // value included — caller must not log
      event: rotated ? { type: EVENT_TYPES.AUTH_KEY_ROTATED, actor: by, lane: null, data: { provider, from: prevActive.id, to: chosen.id, reason: isRateLimited(prevActive, now) ? 'rate-limited' : 'manual' } } : []
    };
  });
}

// The active (usable) record, masked — used by HTTP. Null when none is usable.
export async function activeMasked(provider) {
  const doc = await readStore(provider);
  const chosen = doc.keys.find((k) => !isRateLimited(k));
  return chosen ? maskRecord(chosen) : null;
}

// Why a provider can or cannot hand out a key right now. No secret material.
export async function credentialStatus(provider) {
  const doc = await readStore(provider);
  if (doc.keys.length === 0) return { state: 'no-keys' };
  const now = Date.now();
  const ready = doc.keys.find((k) => !isRateLimited(k, now));
  if (ready) return { state: 'ready', keyId: ready.id, tail: tailOf(ready.value) };
  const next = doc.keys.map((k) => k.rateLimitedUntil).sort((a, b) => new Date(a).getTime() - new Date(b).getTime())[0];
  return { state: 'all-rate-limited', nextReadyAt: next };
}

// Get the active key VALUE for spawn-time env injection. Never goes over HTTP
// to the cockpit — only used by the bridge's internal worker-spawn path and the
// comms plugins. Null = no usable key (hold; see credentialStatus for why).
export async function activeValue(repoRoot, provider, by = null) {
  const r = await pickActive(repoRoot, provider, by);
  return r ? r.value : null;
}

// One key's raw value, for the explicit `maddu auth reveal --confirm` only.
export async function revealValue(provider, keyId) {
  const doc = await readStore(provider);
  const k = doc.keys.find((x) => x.id === keyId);
  return k ? k.value : null;
}

export function authDirInfo() {
  return { path: authDir(), platform: platform() };
}

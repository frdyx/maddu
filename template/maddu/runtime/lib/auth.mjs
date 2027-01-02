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
//   • Read-modify-write runs under a per-provider lock file in auth/ (the
//     append-lock protocol: O_EXCL create, same-host dead-pid steal only), so
//     the bridge, a CLI and the comms loop never lose each other's updates.
//   • No usable key (all rate-limited) is a hold: activeValue returns null and
//     credentialStatus says `all-rate-limited` with the earliest ready time.
//     It never hands out a key that is still rate-limited.

import { readFile, readdir, chmod, unlink, open, rename, lstat } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { platform } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { append, EVENT_TYPES } from './spine.mjs';
import { configDir, ensureConfigDir } from './config-dir.mjs';
import { withAppendLock } from './append-lock.mjs';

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

async function ensureDir() {
  return ensureConfigDir('auth');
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
  return {
    id: r.id,
    label: r.label,
    tail: r.tail,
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
  for (const k of doc.keys) {
    if (!k || typeof k !== 'object' || typeof k.id !== 'string' || !k.id || typeof k.value !== 'string' || !k.value) throw bad();
  }
}

async function readStore(provider) {
  const f = providerFile(provider);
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
  return doc;
}

// ── write ──────────────────────────────────────────────────────────────────
async function commitStore(provider, doc) {
  validateDoc(doc, provider);
  const dir = await ensureDir();
  const f = providerFile(provider);
  const data = JSON.stringify(doc, null, 2) + '\n';
  const tmp = join(dir, `.${provider}.${randomBytes(6).toString('hex')}.tmp`);
  const readBack = () => readFile(f, 'utf8').catch(() => null);
  let fh = null, renamed = false;
  try {
    if (ops.onOpenTemp) ops.onOpenTemp(0o600);
    fh = await ops.openTemp(tmp);
    await ops.write(fh, data);
    await ops.sync(fh);
    await fh.close(); fh = null;
    try {
      await ops.rename(tmp, f);
      renamed = true;
    } catch (e) {
      // The rename may have happened and still reported failure: the file
      // itself decides, never an assumption either way.
      if ((await readBack()) === data) renamed = true;
      else throw e;
    }
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    if (!renamed) await unlink(tmp).catch(() => {});
    throw fault('write-failed', provider, e.code);
  }
  try { await ops.syncDir(dir); } catch {
    if ((await readBack()) !== data) throw fault('commit-unconfirmed', provider);
  }
  if (!WIN()) { try { await chmod(f, 0o600); } catch {} }
}

// Serialize read-modify-write per provider. `fn(doc)` returns
// { changed, result, event? }; the store is committed only when changed.
async function mutate(repoRoot, provider, fn) {
  validateProviderId(provider);
  const dir = await ensureDir();
  let out;
  try {
    out = await withAppendLock(join(dir, `.${provider}.lock`), async () => {
      const doc = await readStore(provider);
      const r = await fn(doc);
      if (r.changed) await commitStore(provider, doc);
      return r;
    }, { maxWaitMs: LOCK_WAIT_MS });
  } catch (e) {
    if (e && e.code === 'ELOCKTIMEOUT') throw fault('locked', provider);
    throw e;
  }
  // Metadata events go to the spine after the commit, outside the store lock.
  for (const ev of [].concat(out.event || [])) await append(repoRoot, ev);
  return out.result;
}

// ── public API ─────────────────────────────────────────────────────────────
export async function listProviders() {
  await ensureDir();
  let entries;
  try { entries = await readdir(authDir(), { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const ent of entries) {
    if (!ent.name.endsWith('.json') || ent.name.startsWith('.')) continue;
    const provider = ent.name.replace(/\.json$/, '');
    try {
      validateProviderId(provider);
      const doc = await readStore(provider);
      out.push({ provider, keyCount: doc.keys.length, activeKeyTail: doc.keys.find((k) => !isRateLimited(k))?.tail || null, fault: null });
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
  if (ready) return { state: 'ready', keyId: ready.id, tail: ready.tail };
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

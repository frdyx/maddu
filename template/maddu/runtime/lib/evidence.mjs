// lib/evidence.mjs — `slice-stop --evidence <path>`: hash review artifacts
// (screenshots, videos, state charts, logs) into the SLICE_STOP event.
//
// A recorded hash proves WHICH VERSION of a file was pointed at. It never
// proves the work is right, so evidence lives in its own `data.evidence`
// field and is never read as a deliverable (reflect, the completion-claim
// gate and the autonomy scorer read only `deliverables`).
//
// Stdlib only. Every check refuses; nothing here warns and carries on,
// because the operator asked for the evidence explicitly.

import { createHash } from 'node:crypto';
import { constants as FS, realpathSync, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join, sep, extname, basename } from 'node:path';

const EVIDENCE_LIMITS = Object.freeze({ maxFiles: 32, maxBytes: 1024 * 1024 * 1024 });

const IS_WIN = process.platform === 'win32';
const CHUNK = 1024 * 1024;

// Names that look like secrets are refused: the file NAME travels with the
// event (OTEL export, search, replica sync), so it must not say what it is.
// Matches the documented globs: .env*, *.pem, *.key, *.p12, *.pfx, id_rsa*
// (and the other ssh key types), credentials*.
const SECRET_NAME = [
  /^\.env/i,
  /\.(pem|key|p12|pfx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)/i,
  /^credentials/i,
];
const looksSecret = (p) => SECRET_NAME.some((re) => re.test(basename(String(p))));

// Windows device names, with or without an extension (`NUL`, `con.txt`).
const WIN_DEVICE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(\..*)?$/i;

const KIND = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif'],
  video: ['mp4', 'webm', 'mov', 'mkv', 'avi'],
  text:  ['txt', 'md', 'log', 'csv'],
  data:  ['json', 'ndjson', 'yaml', 'yml', 'xml', 'html'],
};

// Display-only classification by extension. Never trusted.
export function evidenceKind(p) {
  const ext = extname(String(p || '')).slice(1).toLowerCase();
  for (const [kind, list] of Object.entries(KIND)) if (list.includes(ext)) return kind;
  return 'other';
}

function refuse(input, reason) { return { ok: false, input, reason }; }

// The flag's value (a string, or an array when repeated) as a flat list.
// `null` means the flag was given with no value.
function parseEvidenceFlag(value) {
  if (value === undefined) return [];
  const parts = [].concat(value);
  if (parts.some((v) => v === true || v === '' || v == null)) return null;
  const out = [];
  for (const v of parts) for (const s of String(v).split(',')) { const t = s.trim(); if (t) out.push(t); }
  return out.length ? out : null;
}

// Strict containment. Both the work root and the file must resolve through
// realpath (no lexical fallback), and the real file must start with the real
// root plus one separator, compared as exact strings. `path.relative` is NOT
// used for the decision: on Windows it compares case-insensitively.
export function resolveEvidencePath(workRoot, input) {
  const raw = String(input);
  if (IS_WIN) {
    if (/^[\\/]{2}/.test(raw)) return refuse(raw, 'UNC and device paths are not accepted');
    // Only a drive-absolute prefix (C:\ or C:/) may hold a colon. A drive-
    // relative form (C:foo) and any other colon (a:stream) are refused.
    if (raw.replace(/^[A-Za-z]:[\\/]/, '').includes(':')) return refuse(raw, 'alternate data streams and drive-relative paths are not accepted');
    for (const part of raw.split(/[\\/]/)) {
      if (WIN_DEVICE.test(part)) return refuse(raw, `"${part}" is a Windows device name`);
    }
  }
  let realRoot, real;
  try { realRoot = realpathSync.native(workRoot); } catch { return refuse(raw, 'the work root does not resolve'); }
  const candidate = isAbsolute(raw) ? raw : join(workRoot, raw);
  try { real = realpathSync.native(candidate); } catch { return refuse(raw, 'no such file'); }
  const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
  if (!real.startsWith(prefix)) return refuse(raw, 'outside the checkout (after resolving links)');
  if (IS_WIN && real.slice(2).includes(':')) return refuse(raw, 'alternate data streams and drive-relative paths are not accepted');
  // Checked on the RESOLVED name, the one that gets recorded: a harmless-
  // looking link or 8.3 short name for .env.local would otherwise put
  // ".env.local" on the event.
  if (looksSecret(real)) return refuse(raw, 'the file looks like a secret file; its name would travel with the event');
  let st;
  try { st = lstatSync(real); } catch { return refuse(raw, 'no such file'); }
  if (st.isDirectory()) return refuse(raw, 'a directory, not a file');
  if (!st.isFile()) return refuse(raw, 'not a regular file (device, pipe or socket)');
  const rel = real.slice(prefix.length).split(sep).join('/');
  return { ok: true, input: raw, real, rel, realRoot, identity: identity(st) };
}

function identity(st) {
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs };
}
function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeMs === b.mtimeMs && a.birthtimeMs === b.birthtimeMs;
}

// Hash one resolved file by descriptor. `expected` is the identity seen when
// containment was checked (resolveEvidencePath): the opened descriptor must be
// that same file, so a parent directory redirected outside the root between
// the check and the open is refused rather than hashed under an inside name.
// Also refused: a replacement between the pre-open lstat and the open, reading
// past the checked size, and a size/mtime change by the end (as far as fstat
// can see). Not an atomic snapshot.
// `hooks` exist for tests only: beforeOpen(real), afterChunk(bytesSoFar).
export async function hashEvidence(real, { maxBytes = EVIDENCE_LIMITS.maxBytes, hooks = {}, expected = null } = {}) {
  let pre;
  try { pre = lstatSync(real); } catch { return refuse(real, 'no such file'); }
  if (!pre.isFile()) return refuse(real, 'not a regular file (device, pipe or socket)');
  if (pre.size > maxBytes) return refuse(real, `larger than ${maxBytes} bytes`);
  if (expected && !sameIdentity(expected, identity(pre))) return refuse(real, 'the file was replaced before it could be read');
  const before = expected || identity(pre);
  if (hooks.beforeOpen) await hooks.beforeOpen(real);
  const flags = FS.O_RDONLY | (FS.O_NOFOLLOW || 0) | (FS.O_NONBLOCK || 0);
  let fh;
  try { fh = await open(real, flags); } catch { return refuse(real, 'could not open the file'); }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return refuse(real, 'not a regular file (device, pipe or socket)');
    if (!sameIdentity(before, identity(st))) return refuse(real, 'the file was replaced before it could be read');
    let after;
    try { after = realpathSync.native(real); } catch { after = null; }
    if (after !== real) return refuse(real, 'the path moved before it could be read');
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(CHUNK);
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, null);
      if (!bytesRead) break;
      total += bytesRead;
      // Reading past the size fstat reported means a writer is appending:
      // stop here rather than chase it. (st.size <= maxBytes was checked, so
      // this also bounds the read by the cap.)
      if (total > st.size) return refuse(real, 'the file changed while it was being hashed');
      hash.update(buf.subarray(0, bytesRead));
      if (hooks.afterChunk) await hooks.afterChunk(total);
    }
    const end = await fh.stat();
    if (end.size !== st.size || end.mtimeMs !== st.mtimeMs || total !== st.size) {
      return refuse(real, 'the file changed while it was being hashed');
    }
    return { ok: true, sha256: hash.digest('hex'), bytes: total };
  } catch {
    return refuse(real, 'could not read the file');
  } finally {
    await fh.close().catch(() => {});
  }
}

// The whole flag: parse, resolve, de-duplicate by real path, enforce the file
// count, hash each. Returns { ok:true, evidence:[...] } or the first refusal.
export async function collectEvidence(workRoot, flagValue, opts = {}) {
  const maxFiles = opts.maxFiles || EVIDENCE_LIMITS.maxFiles;
  const inputs = parseEvidenceFlag(flagValue);
  if (inputs === null) return refuse('', '--evidence needs a path');
  const seen = new Set();
  const resolved = [];
  for (const input of inputs) {
    const r = resolveEvidencePath(workRoot, input);
    if (!r.ok) return r;
    if (seen.has(r.real)) continue;
    seen.add(r.real);
    resolved.push(r);
  }
  if (resolved.length > maxFiles) return refuse('', `at most ${maxFiles} evidence files per slice-stop (got ${resolved.length})`);
  const evidence = [];
  for (const r of resolved) {
    const h = await hashEvidence(r.real, { maxBytes: opts.maxBytes, hooks: opts.hooks, expected: r.identity });
    if (!h.ok) return { ...h, input: r.input };
    evidence.push({ path: r.rel, sha256: h.sha256, bytes: h.bytes, kind: evidenceKind(r.rel) });
  }
  return { ok: true, evidence };
}

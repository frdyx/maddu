// Corrections (v1.161.0, corrections-become-checks slice C1).
//
// The operator's correction ("don't do X again") is recorded as an
// OPERATOR_FEEDBACK event of kind 'correction' and stays OPEN until a
// kind:'disposition' event closes it: eliminated (a commit made it
// impossible), prose (kept as written guidance), or rejected. The text never
// rides the spine: it lives in <stateRoot>/.maddu/feedback/<hex>.md and the
// event carries only `digest` = sha256 of the stored bytes. That is the
// producer's duty the 1.23.0 schema comment names; spine.append does not
// enforce it.
//
// Two halves:
//   - deriveCorrections(events) — PURE. Reads OPERATOR_FEEDBACK only, in spine
//     order. Other `kind` values (host projects emit their own, e.g.
//     'judgment') are ignored. projections.mjs is deliberately not touched.
//   - the text store — publish by exclusive link(), never rename: rename is
//     not exclusive on NTFS (see mutation-witness.mjs on link() trials).

import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { link, mkdir, open, readFile, readdir, stat, unlink } from 'node:fs/promises';

const MAX_TEXT_BYTES = 8 * 1024;
export const MAX_TAGS = 8;
export const TAG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const VERDICTS = Object.freeze(['eliminated', 'prose', 'rejected', 'check']);
// The stored reason text of a `check` disposition (v1.163.0): exactly this.
const PROOF_RE = /^check ([a-z0-9][a-z0-9-]{0,63}) sha256:([0-9a-f]{64})$/;
const STALE_TMP_MS = 60 * 60 * 1000;
const DIGEST_RE = /^sha256:([0-9a-f]{64})$/;

export class CorrectionError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

// Normalise once, before hashing: CRLF (and a lone CR) → LF, trailing
// whitespace of the whole text trimmed. The stored bytes are exactly the
// hashed bytes.
function normalizeText(s) {
  return String(s ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/u, '');
}

function digestOf(normalized) {
  return digestOfBytes(Buffer.from(normalized, 'utf8'));
}

// The digest of bytes AS STORED. Verification hashes the raw buffer: decoding
// first would map distinct invalid bytes onto U+FFFD and call corruption intact.
function digestOfBytes(buf) {
  return 'sha256:' + createHash('sha256').update(buf).digest('hex');
}

// Flush a directory's entries (the new name) to disk. POSIX needs this after a
// link() before the name survives power loss. Windows cannot open a directory
// for fsync from Node (EISDIR/EPERM); NTFS journals the metadata, so there the
// guarantee is process-crash safety, not a flush we performed.
async function syncDir(dir) {
  let fh = null;
  try { fh = await open(dir, 'r'); await fh.sync(); }
  catch (e) { if (process.platform !== 'win32') throw new CorrectionError(`could not flush ${dir} (${e && e.code ? e.code : 'error'})`); }
  finally { if (fh) { try { await fh.close(); } catch {} } }
}

export function hexOf(digest) {
  const m = DIGEST_RE.exec(String(digest || ''));
  return m ? m[1] : null;
}

// Validate a text for the store. Returns the normalized string or throws.
export function checkText(raw, what = 'correction text') {
  const text = normalizeText(raw);
  if (!text.trim()) throw new CorrectionError(`${what} is empty`);
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
    throw new CorrectionError(`${what} is over 8 KiB — a correction is a sentence or a paragraph, not a log`);
  }
  return text;
}

function feedbackDir(stateRoot) { return join(stateRoot, '.maddu', 'feedback'); }

// Publish `normalized` at feedback/<hex>.md:
//   temp file (wx) → write → fsync → close → link(temp, final).
// EEXIST: re-hash the existing file — same digest is reused (dedupe), a
// different one is refused. The temp file is always removed. The final file
// is re-read and re-verified before returning, so a caller that appends an
// event afterwards never names text that is not there.
export async function storeText(stateRoot, normalized) {
  const dir = feedbackDir(stateRoot);
  await mkdir(dir, { recursive: true });
  const buf = Buffer.from(normalized, 'utf8');
  const digest = digestOf(normalized);
  const hex = hexOf(digest);
  const finalPath = join(dir, `${hex}.md`);
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  let fh = null;
  let reused = false;
  try {
    fh = await open(tmpPath, 'wx');
    await fh.writeFile(buf);
    await fh.sync();
    await fh.close();
    fh = null;
    try {
      await link(tmpPath, finalPath);
    } catch (e) {
      if (!e || e.code !== 'EEXIST') {
        throw new CorrectionError(`could not publish the text file (${e && e.code ? e.code : 'error'}) — the store needs hard-link support`);
      }
      reused = true;
    }
    // Flush UNCONDITIONALLY, reuse included: a reused name may be another
    // writer's (or an earlier failed attempt's) link whose directory flush never
    // happened, and this call is about to let an event name it. The parent is
    // flushed too, for the case where the feedback directory itself is new.
    await syncDir(dir);
    await syncDir(join(stateRoot, '.maddu'));
    const back = await readFile(finalPath);
    if (digestOfBytes(back) !== digest || !back.equals(buf)) {
      throw new CorrectionError(`a file with different content already exists at .maddu/feedback/${hex}.md — nothing recorded; inspect it with \`maddu correct status --verify\``);
    }
  } finally {
    if (fh) { try { await fh.close(); } catch {} }
    try { await unlink(tmpPath); } catch {}
  }
  return { digest, path: finalPath, reused };
}

// The stored text for a digest, or null when it is not stored here.
export async function readText(stateRoot, digest) {
  const hex = hexOf(digest);
  if (!hex) return null;
  try { return await readFile(join(feedbackDir(stateRoot), `${hex}.md`), 'utf8'); } catch { return null; }
}

// v1.163.0: the stored text ONLY if its bytes still hash to the digest; null
// when missing or altered. Anything that decides state from stored text (a
// proof, a reason) reads through this, never through readText.
export async function readTextVerified(stateRoot, digest) {
  const hex = hexOf(digest);
  if (!hex) return null;
  let buf;
  try { buf = await readFile(join(feedbackDir(stateRoot), `${hex}.md`)); } catch { return null; }
  if (digestOfBytes(buf) !== digest) return null;
  return buf.toString('utf8');
}

// PURE. Corrections and their dispositions, in spine order.
// items[i] = { id, ts, actor, digest, target, tags, state, dispositions[] }
// dispositions[j] = { id, ts, actor, verdict, digest, replaced, sameActor }
// The latest disposition wins; earlier ones stay, marked replaced.
// Which declared checks name each correction in their `sources` (v1.162.0,
// slice C2). Pure: `checks` is the VALIDATED list from declared-checks'
// loadChecks (callers pass nothing for an invalid file). A declaration does
// not close or count a correction: a check counts as the correction's
// disposition only once it has failed on a planted example (slice C3), so the
// item stays open and is shown as "declared by" until then.
// → { [correctionId]: [checkId, …] } for ids that are corrections.
export function declaredBy(items, checks) {
  const ids = new Set(items.map((i) => i.id));
  const out = {};
  for (const c of Array.isArray(checks) ? checks : []) {
    for (const src of c.sources || []) {
      if (!ids.has(src)) continue;
      out[src] ||= [];
      if (!out[src].includes(c.id)) out[src].push(c.id);
    }
  }
  return out;
}

export function deriveCorrections(events) {
  const items = [];
  const byId = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.type !== 'OPERATOR_FEEDBACK' || !e.data || typeof e.data !== 'object') continue;
    const d = e.data;
    if (d.kind === 'correction') {
      const item = {
        id: e.id, ts: e.ts || null, actor: e.actor || null,
        digest: typeof d.digest === 'string' ? d.digest : null,
        target: typeof d.target === 'string' ? d.target : null,
        tags: Array.isArray(d.tags) ? d.tags.filter((t) => typeof t === 'string') : [],
        state: 'open', dispositions: [],
      };
      items.push(item);
      byId.set(e.id, item);
    } else if (d.kind === 'disposition') {
      const item = byId.get(d.target);
      if (!item || !VERDICTS.includes(d.verdict)) continue;
      for (const prev of item.dispositions) prev.replaced = true;
      item.dispositions.push({
        id: e.id, ts: e.ts || null, actor: e.actor || null, verdict: d.verdict,
        digest: typeof d.digest === 'string' ? d.digest : null,
        replaced: false, sameActor: !!item.actor && item.actor === (e.actor || null),
      });
      item.state = d.verdict;
    }
  }
  const counts = { open: 0, eliminated: 0, prose: 0, rejected: 0, check: 0 };
  for (const it of items) counts[it.state] += 1;
  return { items, counts };
}

// ── effective state (v1.163.0, slice C3) ─────────────────────────────────────
// THE one place that decides what a correction's disposition is worth. The
// event fold above only knows the latest verdict; this also checks that the
// stored reason still hashes to its digest and, for `check`, that the proof
// is still current and covered. States:
//   open · eliminated · prose · rejected · check (proven, current, covered)
//   check-stale · check-uncovered · unverifiable   (these three count as open)
export const OPEN_STATES = Object.freeze(['open', 'check-stale', 'check-uncovered', 'unverifiable']);

// resolveCorrections({ events, stateRoot, workRoot, only }) →
//   { items: [{ ...item, effective, proof? }], counts, checksInvalid, declared }
//   only: optional predicate on an item — resolve just those (cheap callers).
export async function resolveCorrections({ events, stateRoot, workRoot = stateRoot, only = null }) {
  const { items } = deriveCorrections(events);
  const picked = only ? items.filter(only) : items;
  let dc = null;
  let loaded = null;
  const stateCache = new Map();
  const counts = { open: 0, check: 0, eliminated: 0, prose: 0, rejected: 0, detail: { stale: 0, uncovered: 0, unverifiable: 0 } };
  const out = [];
  for (const it of picked) {
    const latest = it.dispositions.filter((d) => !d.replaced).pop() || null;
    let effective = 'open';
    let proof = null;
    if (latest) {
      const reason = await readTextVerified(stateRoot, latest.digest);
      if (reason === null) effective = 'unverifiable';
      else if (latest.verdict !== 'check') effective = latest.verdict;
      else {
        const m = PROOF_RE.exec(reason);
        if (!m) effective = 'unverifiable';
        else {
          proof = { checkId: m[1], hash: m[2] };
          dc ||= await import('./declared-checks.mjs');
          loaded ||= await dc.loadChecks(workRoot);
          const key = `${it.id}\u0000${m[1]}\u0000${m[2]}`;
          if (!stateCache.has(key)) stateCache.set(key, await dc.checkState({ workRoot, checkId: m[1], hash: m[2], correctionId: it.id, loaded }));
          const st = stateCache.get(key);
          effective = st === 'current' ? 'check' : st === 'uncovered' ? 'check-uncovered' : 'check-stale';
        }
      }
    }
    if (OPEN_STATES.includes(effective)) {
      counts.open += 1;
      if (effective === 'check-stale') counts.detail.stale += 1;
      else if (effective === 'check-uncovered') counts.detail.uncovered += 1;
      else if (effective === 'unverifiable') counts.detail.unverifiable += 1;
    } else counts[effective] += 1;
    out.push({ ...it, effective, ...(proof ? { proof } : {}) });
  }
  // Declarations (shown, never counted) from the same checks.json read.
  let checksInvalid = false, declared = {};
  if (!only) {
    dc ||= await import('./declared-checks.mjs');
    loaded ||= await dc.loadChecks(workRoot);
    if (loaded.error) checksInvalid = true;
    else if (loaded.checks) declared = declaredBy(items, loaded.checks);
  }
  return { items: out, counts, checksInvalid, declared, loaded };
}

// Memory fact ids a correction has retired: targeted by a correction whose
// effective state is `eliminated` or `check`. Resolves only the corrections
// that target a fact, so the common case reads no text and runs no check.
export async function retiredFactIds({ events, stateRoot, workRoot = stateRoot }) {
  const r = await resolveCorrections({ events, stateRoot, workRoot, only: (it) => typeof it.target === 'string' && it.target.startsWith('mem_') });
  const retired = new Map();
  for (const it of r.items) {
    if (it.effective === 'eliminated' || it.effective === 'check') {
      if (!retired.has(it.target)) retired.set(it.target, it.id);
    }
  }
  return retired;
}

// Re-hash every referenced text; list missing, mismatched, orphan and stale
// temp files. Read-only.
export async function verifyStore(stateRoot, items, { now = Date.now() } = {}) {
  const dir = feedbackDir(stateRoot);
  const referenced = new Set();
  const missing = [], mismatched = [];
  const refs = [];
  for (const it of items) {
    refs.push({ id: it.id, role: 'correction', digest: it.digest });
    for (const d of it.dispositions) refs.push({ id: d.id, role: 'disposition', digest: d.digest, correction: it.id });
  }
  for (const r of refs) {
    const hex = hexOf(r.digest);
    if (!hex) { mismatched.push({ ...r, problem: 'malformed digest' }); continue; }
    referenced.add(hex);
    let buf;
    try { buf = await readFile(join(dir, `${hex}.md`)); } catch { missing.push(r); continue; }
    if (digestOfBytes(buf) !== r.digest) mismatched.push({ ...r, problem: 'content does not match digest' });
  }
  const orphans = [], staleTmp = [];
  let names = [];
  try { names = await readdir(dir); } catch {}
  for (const n of names) {
    if (n.startsWith('.tmp-')) {
      try { const st = await stat(join(dir, n)); if (now - st.mtimeMs > STALE_TMP_MS) staleTmp.push(n); } catch {}
      continue;
    }
    const m = /^([0-9a-f]{64})\.md$/.exec(n);
    if (m && !referenced.has(m[1])) orphans.push(n);
  }
  return { missing, mismatched, orphans, staleTmp, ok: !missing.length && !mismatched.length && !orphans.length && !staleTmp.length };
}

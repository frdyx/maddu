// declared-checks (v1.162.0, slice C2 of the corrections-become-checks RFC) —
// checks held as DATA in <workRoot>/.maddu/config/checks.json, run by the
// builtin `declared-checks` gate and by `maddu check run`.
//
// Four kinds:
//   pattern-absent   no line in the matched files matches `pattern`
//                    (with `ratchet`: no more matches per line text and file
//                    than the baseline allows)
//   pattern-present  every matched file contains `pattern`
//   json-path        the value at `path` in `file` deep-equals `equals`
//   cmd              `run` exits 0 — ONLY when the runner granted spawning and
//                    the grant is named in the check's `runIn`
//
// Why data and not a gate file: a data file is a readable diff, runs nothing
// on import, and maps onto v2's CHECK_DECLARED. The pattern kinds run in this
// file's own scanner (Decision 1), never through `cmd`.
//
// Safety properties (each has a row in scripts/test/declared-checks.mjs):
//   - an invalid checks.json runs nothing, not even the valid checks in it;
//   - a `cmd` check spawns only with an explicit grant (see lib/gates.mjs
//     runGates opts.spawn); everything else reports it `skipped`, never ok;
//   - a regex runs in a worker thread that is terminated at `timeoutMs`;
//   - a pass is never reported over files that were not read: no matched
//     files, skipped files and unreadable folders all surface as warnings.
//
// Ratchet: the baseline at <workRoot>/.maddu/state/checks/baseline.json
// counts, per check, the matching lines of each (path, sha256(trimmed line))
// pair. Which of several identical lines is "the new one" cannot be known, so
// an over-allowance pair is reported with every one of its lines. A removed
// violation may come back up to its old count until `maddu check baseline`
// rewrites the allowance; unused allowance is reported as `stale`.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';
import { Worker } from 'node:worker_threads';
import { globToRegExp, listVisibleFiles } from './architecture.mjs';
import { withAppendLock } from './append-lock.mjs';
import { resolveCommandEnvSync } from './worker-env.mjs';
import { captureProc, stopTreeBounded } from './process-tree.mjs';
import { redactText } from './secret-scan.mjs';

const LIMITS = Object.freeze({
  configBytes: 256 * 1024,
  baselineBytes: 8 * 1024 * 1024,
  jsonTargetBytes: 4 * 1024 * 1024,
  scanFileBytes: 1024 * 1024,
  maxChecks: 200,
  maxHits: 100000,
  maxTextField: 1000,
  evidenceHits: 20,
  outputLines: 20,
  jsonDepth: 64,
});
const KINDS = new Set(['pattern-absent', 'pattern-present', 'json-path', 'cmd']);
const RUN_IN = ['ci', 'doctor', 'done', 'trust', 'check'];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const COMMON_KEYS = ['id', 'kind', 'fix', 'severity', 'sources'];
const KIND_KEYS = {
  'pattern-absent': ['paths', 'ignore', 'pattern', 'flags', 'timeoutMs', 'ratchet', 'example'],
  'pattern-present': ['paths', 'ignore', 'pattern', 'flags', 'timeoutMs', 'example'],
  'json-path': ['file', 'path', 'equals', 'example'],
  cmd: ['run', 'runIn', 'timeoutMs'],
};
// v1.163.0 (slice C3): a check's `example` is the planted violation that
// proves the check catches its mistake. 64 KiB is plenty for one file.
const EXAMPLE_TEXT_BYTES = 64 * 1024;

class CheckError extends Error {
  constructor(message) { super(message); this.name = 'CheckError'; }
}

const configPathOf = (workRoot) => join(workRoot, '.maddu', 'config', 'checks.json');
const baselinePathOf = (workRoot) => join(workRoot, '.maddu', 'state', 'checks', 'baseline.json');
const kib = (n) => `${Math.round(n / 1024)} KiB`;
const mib = (n) => `${Math.round(n / (1024 * 1024))} MiB`;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Nesting depth of a JSON value, iteratively (a recursive walk overflows the
// stack on a deep value). Stops counting past `max`.
function depthOver(value, max) {
  const stack = [[value, 1]];
  while (stack.length) {
    const [v, d] = stack.pop();
    if (v === null || typeof v !== 'object') continue;
    if (d > max) return true;
    for (const k of Object.keys(v)) stack.push([v[k], d + 1]);
  }
  return false;
}

// ── validation ─────────────────────────────────────────────────────────────
function checkRelPath(value, what, { wildcards }) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) throw new CheckError(`${what} must be a non-empty string`);
  if (/[\\?[\]{}!]/.test(value) || (!wildcards && value.includes('*'))) {
    throw new CheckError(`${what} "${value}" uses unsupported ${wildcards ? 'glob ' : ''}syntax — forward slashes only${wildcards ? '; the only wildcards are * and **' : ', no wildcards'}`);
  }
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value)) throw new CheckError(`${what} "${value}" must be relative to the repository root`);
  if (value.split('/').includes('..')) throw new CheckError(`${what} "${value}" may not contain ".."`);
}

function parseJsonPath(p) {
  if (typeof p !== 'string' || !/^[A-Za-z_$][\w$-]*(\[\d+\])*(\.[A-Za-z_$][\w$-]*(\[\d+\])*)*$/.test(p)) {
    throw new CheckError(`path "${p}" must be dotted keys with optional [n] indexes, e.g. compilerOptions.paths.a[0]`);
  }
  const segs = [];
  for (const part of p.split('.')) {
    const key = part.match(/^[^[]+/)[0];
    segs.push(key);
    for (const m of part.matchAll(/\[(\d+)\]/g)) segs.push(Number(m[1]));
  }
  return segs;
}

function checkExampleText(text, where) {
  if (typeof text !== 'string' || !text.length) throw new CheckError(`${where}: example.text must be a non-empty string`);
  if (Buffer.byteLength(text, 'utf8') > EXAMPLE_TEXT_BYTES) throw new CheckError(`${where}: example.text is larger than ${kib(EXAMPLE_TEXT_BYTES)}`);
}

function validateCheck(c, seen) {
  if (!isPlainObject(c)) throw new CheckError('every check must be an object');
  if (typeof c.id !== 'string' || !ID_RE.test(c.id)) throw new CheckError(`check id ${JSON.stringify(c.id)} must be lowercase letters, digits and dashes (at most 64)`);
  const where = `check "${c.id}"`;
  if (seen.has(c.id)) throw new CheckError(`duplicate id "${c.id}"`);
  seen.add(c.id);
  if (!KINDS.has(c.kind)) throw new CheckError(`${where}: kind must be one of ${[...KINDS].join(', ')}`);
  if ('ratchet' in c && c.kind !== 'pattern-absent') throw new CheckError(`${where}: "ratchet" is only allowed on pattern-absent`);
  const allowed = new Set([...COMMON_KEYS, ...KIND_KEYS[c.kind]]);
  for (const k of Object.keys(c)) if (!allowed.has(k)) throw new CheckError(`${where}: unknown key "${k}"`);
  if (typeof c.fix !== 'string' || !c.fix.trim()) throw new CheckError(`${where}: "fix" is required — the line shown when the check fails`);
  if (c.fix.length > LIMITS.maxTextField) throw new CheckError(`${where}: "fix" is longer than ${LIMITS.maxTextField} characters`);
  const severity = c.severity === undefined ? 'fail' : c.severity;
  if (severity !== 'fail' && severity !== 'warn') throw new CheckError(`${where}: severity must be "fail" or "warn"`);
  let sources = [];
  if (c.sources !== undefined) {
    if (!Array.isArray(c.sources) || c.sources.length > 50 || !c.sources.every((s) => typeof s === 'string' && s.length > 0 && s.length <= 200)) {
      throw new CheckError(`${where}: sources must be an array of at most 50 strings`);
    }
    sources = [...c.sources];
  }
  const out = { id: c.id, kind: c.kind, fix: c.fix.trim(), severity, sources };

  if (c.kind === 'pattern-absent' || c.kind === 'pattern-present') {
    if (!Array.isArray(c.paths) || c.paths.length === 0 || c.paths.length > 50) throw new CheckError(`${where}: paths must be a non-empty array of globs`);
    const ignore = c.ignore === undefined ? [] : c.ignore;
    if (!Array.isArray(ignore) || ignore.length > 50) throw new CheckError(`${where}: ignore must be an array of globs`);
    for (const g of [...c.paths, ...ignore]) checkRelPath(g, `${where}: glob`, { wildcards: true });
    if (typeof c.pattern !== 'string' || !c.pattern || c.pattern.length > LIMITS.maxTextField) throw new CheckError(`${where}: pattern must be a non-empty string of at most ${LIMITS.maxTextField} characters`);
    const flags = c.flags === undefined ? '' : c.flags;
    if (typeof flags !== 'string' || !/^[imsu]*$/.test(flags) || new Set(flags).size !== flags.length) throw new CheckError(`${where}: flags may only use i, m, s and u, each once`);
    try { new RegExp(c.pattern, flags); } catch (e) { throw new CheckError(`${where}: pattern does not compile: ${e.message}`); }
    const timeoutMs = c.timeoutMs === undefined ? 5000 : c.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new CheckError(`${where}: timeoutMs must be an integer from 100 to 60000`);
    if (c.ratchet !== undefined && typeof c.ratchet !== 'boolean') throw new CheckError(`${where}: ratchet must be true or false`);
    Object.assign(out, {
      paths: [...c.paths], ignore: [...ignore], pattern: c.pattern, flags, timeoutMs, ratchet: c.ratchet === true,
      pathRes: c.paths.map((g) => globToRegExp(g)), ignoreRes: ignore.map((g) => globToRegExp(g)),
    });
    if (c.example !== undefined) {
      const ex = c.example;
      if (!isPlainObject(ex) || Object.keys(ex).some((k) => k !== 'path' && k !== 'text')) throw new CheckError(`${where}: example must be { "path", "text" }`);
      checkRelPath(ex.path, `${where}: example.path`, { wildcards: false });
      if (!out.pathRes.some((re) => re.test(ex.path)) || out.ignoreRes.some((re) => re.test(ex.path))) {
        throw new CheckError(`${where}: example.path "${ex.path}" is not a file this check reads (it must match paths and not ignore)`);
      }
      checkExampleText(ex.text, where);
      out.example = { path: ex.path, text: ex.text };
    }
  } else if (c.kind === 'json-path') {
    checkRelPath(c.file, `${where}: file`, { wildcards: false });
    if (!('equals' in c)) throw new CheckError(`${where}: "equals" is required`);
    if (depthOver(c.equals, LIMITS.jsonDepth)) throw new CheckError(`${where}: "equals" is nested deeper than ${LIMITS.jsonDepth} levels`);
    Object.assign(out, { file: c.file, path: c.path, segs: (() => { try { return parseJsonPath(c.path); } catch (e) { throw new CheckError(`${where}: ${e.message}`); } })(), equals: c.equals });
    if (c.example !== undefined) {
      const ex = c.example;
      if (!isPlainObject(ex) || Object.keys(ex).some((k) => k !== 'text')) throw new CheckError(`${where}: example must be { "text" } (the JSON planted at "file")`);
      checkExampleText(ex.text, where);
      let parsed;
      try { parsed = JSON.parse(ex.text); } catch (e) { throw new CheckError(`${where}: example.text is not valid JSON: ${e.message}`); }
      if (depthOver(parsed, LIMITS.jsonDepth)) throw new CheckError(`${where}: example.text is nested deeper than ${LIMITS.jsonDepth} levels`);
      out.example = { text: ex.text };
    }
  } else {
    if (typeof c.run !== 'string' || !c.run.trim() || c.run.length > LIMITS.maxTextField) throw new CheckError(`${where}: run must be a non-empty command`);
    if (c.run.includes('\u0000')) throw new CheckError(`${where}: run may not contain a NUL character`);
    const runIn = c.runIn === undefined ? ['ci'] : c.runIn;
    if (!Array.isArray(runIn) || runIn.length === 0 || !runIn.every((r) => RUN_IN.includes(r))) throw new CheckError(`${where}: runIn may only name ${RUN_IN.join(', ')}`);
    const timeoutMs = c.timeoutMs === undefined ? 120000 : c.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) throw new CheckError(`${where}: timeoutMs must be an integer from 1000 to 600000`);
    Object.assign(out, { run: c.run, runIn: [...new Set(runIn)], timeoutMs });
  }
  return out;
}

// Validate a parsed checks.json document → the compiled checks, or throw.
// Exported (v1.163.0) so `evolve adopt --as-check` validates the whole merged
// file before writing it.
export function validateChecks(doc) {
  if (!isPlainObject(doc)) throw new CheckError('the file must hold a JSON object');
  for (const k of Object.keys(doc)) if (k !== 'schemaVersion' && k !== 'checks') throw new CheckError(`unknown key "${k}" at the top level`);
  if (doc.schemaVersion !== 1) throw new CheckError('schemaVersion must be 1');
  if (!Array.isArray(doc.checks)) throw new CheckError('"checks" must be an array');
  if (doc.checks.length > LIMITS.maxChecks) throw new CheckError(`at most ${LIMITS.maxChecks} checks`);
  const seen = new Set();
  return doc.checks.map((c) => validateCheck(c, seen));
}

async function readBounded(path, maxBytes, what) {
  const st = await lstat(path);
  if (!st.isFile()) throw new CheckError(`${what} is not a regular file`);
  if (st.size > maxBytes) throw new CheckError(`${what} is too large (${st.size} bytes; the limit is ${maxBytes >= 1024 * 1024 ? mib(maxBytes) : kib(maxBytes)})`);
  return readFile(path, 'utf8');
}

// Load and validate <workRoot>/.maddu/config/checks.json.
// → { path, exists, checks: [...] | null, error: string | null, raw }
// `raw` (v1.163.0): the entries exactly as written, keyed by id — a proof
// hashes the declarative entry, never the compiled object.
export async function loadChecks(workRoot) {
  const path = configPathOf(workRoot);
  let raw;
  try { raw = await readBounded(path, LIMITS.configBytes, 'checks.json'); }
  catch (err) {
    if (err.code === 'ENOENT') return { path, exists: false, checks: null, error: null, raw: null };
    return { path, exists: true, checks: null, error: err instanceof CheckError ? err.message : `cannot read checks.json: ${err.code || err.message}`, raw: null };
  }
  let doc;
  try { doc = JSON.parse(raw); } catch (e) { return { path, exists: true, checks: null, error: `checks.json is not valid JSON: ${e.message}`, raw: null }; }
  try {
    const checks = validateChecks(doc);
    const byId = new Map(doc.checks.map((c) => [c.id, c]));
    return { path, exists: true, checks, error: null, raw: byId };
  } catch (e) { return { path, exists: true, checks: null, error: e.message, raw: null }; }
}

// ── baseline ───────────────────────────────────────────────────────────────
async function loadBaseline(workRoot) {
  const path = baselinePathOf(workRoot);
  let raw;
  try { raw = await readBounded(path, LIMITS.baselineBytes, 'the checks baseline'); }
  catch (err) {
    if (err.code === 'ENOENT') return { path, checks: {} };
    throw err instanceof CheckError ? err : new CheckError(`cannot read the checks baseline: ${err.code || err.message}`);
  }
  let doc;
  try { doc = JSON.parse(raw); } catch { throw new CheckError('the checks baseline is not valid JSON — rewrite it with `maddu check baseline`'); }
  if (!isPlainObject(doc) || doc.schemaVersion !== 1 || !isPlainObject(doc.checks)) throw new CheckError('the checks baseline has an unknown shape — rewrite it with `maddu check baseline`');
  for (const v of Object.values(doc.checks)) {
    if (!isPlainObject(v) || !Object.values(v).every((n) => Number.isInteger(n) && n > 0)) throw new CheckError('the checks baseline has an unknown shape — rewrite it with `maddu check baseline`');
  }
  return { path, checks: doc.checks };
}

const pairKey = (hit) => `${hit.path}\u0000${hit.hash}`;

// ── scanning ───────────────────────────────────────────────────────────────
function matchFiles(check, visible) {
  return visible.files.filter((rel) => check.pathRes.some((re) => re.test(rel)) && !check.ignoreRes.some((re) => re.test(rel)));
}

function folderErrorsFor(check, visible) {
  return visible.errors.filter((e) => check.paths.some((g) => {
    const star = g.indexOf('*');
    const prefix = star < 0 ? g : g.slice(0, star);
    const folder = e.path === '.' ? '' : `${e.path}/`;
    return folder.startsWith(prefix) || prefix.startsWith(folder);
  })).map((e) => e.path);
}

function scanInWorker(workRoot, check, files) {
  return new Promise((resolve) => {
    let settled = false;
    // A worker inherits the parent's execArgv by default, and a parent started
    // with string-entry flags (node --input-type=module -e …) makes the worker
    // fail to start. The scanner needs no parent flags, so it gets none.
    const execArgv = [];
    const worker = new Worker(new URL('./declared-checks-worker.mjs', import.meta.url), {
      execArgv,
      workerData: { root: workRoot, files, pattern: check.pattern, flags: check.flags, mode: check.kind === 'pattern-present' ? 'present' : 'absent', maxBytes: LIMITS.scanFileBytes, maxHits: LIMITS.maxHits },
    });
    const done = (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => { worker.terminate().catch(() => {}); done({ timedOut: true }); }, check.timeoutMs);
    worker.once('message', (m) => { done(m); worker.terminate().catch(() => {}); });
    worker.once('error', (err) => done({ error: err.message || String(err) }));
    worker.once('exit', (code) => done({ error: `scanner exited (${code}) before reporting` }));
  });
}

async function runPatternCheck(workRoot, check, visible, baseline) {
  const files = matchFiles(check, visible);
  const folders = folderErrorsFor(check, visible);
  const r = { matched: files.length, evaluated: 0, skipped: [], hits: [], stale: [], folders };
  if (files.length === 0 && folders.length === 0) {
    // A ratcheted check whose files are all gone still holds its allowance:
    // show it as stale, or the violation could quietly come back.
    if (check.ratchet) {
      for (const [k, allowed] of Object.entries(baseline.checks[check.id] || {})) r.stale.push({ path: k.split('\u0000')[0], allowed, current: 0 });
    }
    return { ...r, status: 'warn', summary: 'matches no files — this check tests nothing' };
  }
  const scan = files.length ? await scanInWorker(workRoot, check, files) : { evaluated: 0, skipped: [], hits: [], missing: [] };
  if (scan.timedOut) return { ...r, status: 'fail', outcome: 'timeout', summary: `pattern timed out after ${check.timeoutMs}ms — simplify it` };
  if (scan.error) return { ...r, status: 'fail', outcome: 'error', summary: `scanner failed: ${scan.error}` };
  if (scan.tooManyHits) return { ...r, status: 'fail', outcome: 'too-many-hits', summary: `more than ${LIMITS.maxHits} matches — narrow the paths or the pattern` };
  r.evaluated = scan.evaluated;
  r.skipped = scan.skipped;

  let failSummary = null;
  if (check.kind === 'pattern-present') {
    r.hits = scan.missing.map((path) => ({ path }));
    if (scan.missing.length) failSummary = `${scan.missing.length} file(s) without the pattern, e.g. ${scan.missing[0]}`;
  } else if (!check.ratchet) {
    r.hits = scan.hits;
    if (scan.hits.length) failSummary = `${scan.hits.length} match(es), e.g. ${scan.hits.slice(0, 3).map((h) => `${h.path}:${h.line}`).join(', ')}`;
  } else {
    const allow = baseline.checks[check.id] || {};
    const groups = new Map();
    for (const h of scan.hits) {
      const k = pairKey(h);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(h);
    }
    const over = [];
    for (const [k, hs] of groups) {
      const allowed = allow[k] || 0;
      if (hs.length > allowed) over.push({ path: hs[0].path, text: hs[0].text, extra: hs.length - allowed, lines: hs.map((h) => h.line), hs });
    }
    const evaluatedSet = new Set(files.filter((f) => !scan.skipped.some((s) => s.path === f)));
    for (const [k, allowed] of Object.entries(allow)) {
      const path = k.split('\u0000')[0];
      const current = groups.get(k)?.length || 0;
      if (current < allowed && (evaluatedSet.has(path) || !files.includes(path))) r.stale.push({ path, allowed, current });
    }
    r.hits = over.flatMap((o) => o.hs);
    if (over.length) {
      failSummary = over.slice(0, 2).map((o) => `${o.path}: ${o.extra} more "${o.text}" than the baseline allows (line${o.lines.length > 1 ? 's' : ''} ${o.lines.join(', ')})`).join('; ')
        + (over.length > 2 ? `; +${over.length - 2} more` : '');
    }
  }

  if (failSummary) return { ...r, status: 'fail', outcome: 'violation', summary: failSummary };
  if (files.length > 0 && r.evaluated === 0) return { ...r, status: 'warn', summary: 'every matched file was skipped — nothing was checked' };
  const notes = [];
  if (r.skipped.length) notes.push(`${r.skipped.length} matched file(s) not checked (${[...new Set(r.skipped.map((s) => s.reason))].join(', ')})`);
  if (folders.length) notes.push(`could not read folder(s) ${folders.join(', ')}`);
  if (notes.length) return { ...r, status: 'warn', summary: notes.join('; ') };
  return { ...r, status: 'pass', summary: `${r.evaluated} file(s) checked${r.stale.length ? `, ${r.stale.length} stale allowance(s)` : ''}` };
}

// Canonical JSON text (sorted keys). Callers bound the depth first.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isPlainObject(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

async function runJsonPathCheck(workRoot, check) {
  const abs = join(workRoot, ...check.file.split('/'));
  let raw;
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) return { status: 'fail', summary: `${check.file} is a symlink — point the check at a regular file` };
    if (!st.isFile()) return { status: 'fail', summary: `${check.file} is not a regular file` };
    const real = await realpath(abs);
    const rootReal = await realpath(workRoot);
    const rel = relative(rootReal, real);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { status: 'fail', summary: `${check.file} resolves outside the repository` };
    raw = await readBounded(real, LIMITS.jsonTargetBytes, check.file);
  } catch (err) {
    if (err instanceof CheckError) return { status: 'fail', summary: err.message };
    return { status: 'fail', summary: `cannot read ${check.file} (${err.code || err.message})` };
  }
  let value;
  try { value = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch (e) { return { status: 'fail', summary: `${check.file} is not valid JSON: ${e.message}` }; }
  if (depthOver(value, LIMITS.jsonDepth)) return { status: 'fail', summary: `${check.file} is nested deeper than ${LIMITS.jsonDepth} levels — not compared` };
  for (const seg of check.segs) {
    const has = typeof seg === 'number' ? Array.isArray(value) && seg < value.length : isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, seg);
    if (!has) return { status: 'fail', outcome: 'violation', summary: `path not found: ${check.path} in ${check.file}` };
    value = value[seg];
  }
  if (canonical(value) === canonical(check.equals)) return { status: 'pass', summary: `${check.path} is ${JSON.stringify(check.equals)}` };
  const shown = JSON.stringify(value);
  return { status: 'fail', outcome: 'violation', summary: `${check.path} in ${check.file} is ${shown && shown.length > 80 ? shown.slice(0, 79) + '…' : shown}, expected ${JSON.stringify(check.equals)}` };
}

// S02.2: a granted cmd check runs with the contained command environment
// (worker allowlist under the `@checks` pseudo-lane, Máddu identity/location
// variables removed; never the raw parent env), a timeout stops the whole
// process tree through process-tree.stopTreeBounded rather than only the shell,
// and the output kept for evidence is bounded and passed through the secret
// redactor before it leaves this function. `deps` is a test seam only.
const OUTPUT_RETAIN = 64 * 1024;
const OUTPUT_LINE_CHARS = 500;
const DRAIN_MS = 1500;
// Evidence text: redact the WHOLE retained tail first (multi-line shapes such
// as a PEM block need their context), then select lines, then clip. If the
// tail was cut, its first partial line is dropped, and any line that is only a
// long base64 run (a key body whose BEGIN line fell outside the tail) is
// replaced. Best-effort, not a guarantee (S02.2 r1).
const B64_LINE = /^[A-Za-z0-9+/=]{40,}$/;
function evidenceLines(text, trimmed) {
  if (trimmed) { const i = text.indexOf('\n'); text = i < 0 ? '' : text.slice(i + 1); }
  const red = redactText(text).text;
  return red.split(/\r?\n/).filter(Boolean)
    .map((l) => (B64_LINE.test(l.trim()) ? '[REDACTED:base64-line]' : l))
    .slice(-LIMITS.outputLines)
    .map((l) => (l.length > OUTPUT_LINE_CHARS ? l.slice(0, OUTPUT_LINE_CHARS) + '…' : l));
}

async function runCmdCheck(workRoot, check, spawnGrant, deps = {}, policyRoot = workRoot) {
  if (typeof spawnGrant !== 'string' || !check.runIn.includes(spawnGrant)) {
    return { status: 'skipped', summary: `not run here (runIn: ${check.runIn.join(', ')})` };
  }
  let envRes;
  try { envRes = resolveCommandEnvSync(policyRoot, process.env, '@checks'); }
  catch (err) { return { status: 'fail', outcome: 'error', summary: `not run: no safe environment could be built (${err.message})` }; }
  if (envRes.degraded) process.stderr.write(`maddu: ${envRes.degraded}\n`);
  const r = await new Promise((resolve) => {
    let out = '', trimmed = false;
    let settled = false, timedOut = false, child = null, exitCode = null, exitSignal = null;
    const keep = (b) => { out += b.toString('utf8'); if (out.length > OUTPUT_RETAIN) { out = out.slice(-OUTPUT_RETAIN); trimmed = true; } };
    const release = () => { try { child?.stdout?.destroy(); } catch {} try { child?.stderr?.destroy(); } catch {} };
    const done = (v) => { if (!settled) { settled = true; release(); resolve({ ...v, out, trimmed }); } };
    const from = Date.now();
    try {
      child = spawn(check.run, { shell: true, cwd: workRoot, env: envRes.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) { done({ error: err }); return; }
    const rec = captureProc(child.pid, { from, to: Date.now(), group: false });
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const t = setTimeout(async () => {
      timedOut = true;
      const stop = await stopTreeBounded(child.pid, rec, deps.stopTree ? { stop: deps.stopTree, retryMs: 50 } : {});
      if (stop.status !== 'stopped' && stop.status !== 'ended') { try { child.kill('SIGKILL'); } catch {} }
      done({ timedOut: true, stop });
    }, check.timeoutMs);
    child.on('error', (err) => { clearTimeout(t); if (!timedOut) done({ error: err }); });
    // A descendant can hold the pipes open after the shell exits; release our
    // ends after a short drain window so 'close' fires (verify-replay pattern).
    child.on('exit', (code, sig) => { exitCode = code; exitSignal = sig; clearTimeout(t); if (!timedOut) setTimeout(release, DRAIN_MS).unref?.(); });
    child.on('close', (code, sig) => { if (!timedOut) done({ status: code ?? exitCode, signal: sig || exitSignal }); });
  });
  const output = evidenceLines(r.out, r.trimmed);
  if (r.timedOut) {
    const s = r.stop;
    // 'ended' = the shell was already gone when the stop looked; its
    // descendants were NOT examined, so this must not read as a tree stop.
    const how = s.status === 'stopped' ? 'its process tree was stopped'
      : s.status === 'ended' ? 'the shell had already exited; its descendants were not confirmed stopped'
      : `its process tree was NOT confirmed stopped (${s.status}${s.code ? ` ${s.code}` : ''})`;
    return { status: 'fail', summary: `timed out after ${check.timeoutMs}ms; ${how}`, output, stop: { status: s.status, attempts: s.attempts, coverage: s.coverage, ...(s.code ? { code: s.code } : {}) } };
  }
  if (r.error) return { status: 'fail', summary: `could not run the command (${r.error.code || r.error.message})`, output };
  if (r.signal) return { status: 'fail', summary: `stopped by signal ${r.signal}`, output };
  if (r.status !== 0) return { status: 'fail', outcome: 'violation', summary: `exited ${r.status}`, output };
  return { status: 'pass', summary: 'exited 0', output };
}

// ── the run ────────────────────────────────────────────────────────────────
// Run the declared checks of one work root.
//   spawn   the runner's grant ('ci' | 'doctor' | 'done' | 'trust' | 'check'),
//           or null: `cmd` checks then report skipped.
//   onlyId  run one check.
// → { exists, error, results: [{ id, kind, severity, status, summary, ... }],
//     gate: { ok, status?, message, evidence }, failed: boolean }
// policyRoot: where worker-env.json lives (the STATE root; `maddu trust
// env-allow` writes there). Defaults to workRoot for a self-rooted checkout.
export async function runChecks({ workRoot, policyRoot = null, spawn = null, onlyId = null, deps = {} }) {
  const loaded = await loadChecks(workRoot);
  const rel = '.maddu/config/checks.json';
  if (!loaded.exists) {
    return { exists: false, error: null, results: [], failed: false, gate: { ok: true, message: `no declared checks (${rel}) — skipped` } };
  }
  if (loaded.error) {
    return { exists: true, error: loaded.error, results: [], failed: true, gate: { ok: false, message: `invalid ${rel}: ${loaded.error} — nothing was run`, evidence: { config: rel, error: loaded.error } } };
  }
  let checks = loaded.checks;
  if (onlyId) {
    checks = checks.filter((c) => c.id === onlyId);
    if (!checks.length) return { exists: true, error: `no check with id "${onlyId}"`, results: [], failed: true, gate: { ok: false, message: `no check with id "${onlyId}"` } };
  }
  let baseline = { checks: {} };
  if (checks.some((c) => c.ratchet)) {
    try { baseline = await loadBaseline(workRoot); }
    catch (e) { return { exists: true, error: e.message, results: [], failed: true, gate: { ok: false, message: `${e.message} — nothing was run`, evidence: { error: e.message } } }; }
  }
  const needsFiles = checks.some((c) => c.kind === 'pattern-absent' || c.kind === 'pattern-present');
  const visible = needsFiles ? await listVisibleFiles(workRoot) : { files: [], errors: [] };

  const results = [];
  for (const c of checks) {
    let r;
    try {
      if (c.kind === 'json-path') r = await runJsonPathCheck(workRoot, c);
      else if (c.kind === 'cmd') r = await runCmdCheck(workRoot, c, spawn, deps, policyRoot || workRoot);
      else r = await runPatternCheck(workRoot, c, visible, baseline);
    } catch (err) {
      r = { status: 'fail', outcome: 'error', summary: `check crashed: ${err.message || err}` };
    }
    if (r.status === 'fail' && !r.outcome) r.outcome = 'error';
    results.push({ id: c.id, kind: c.kind, severity: c.severity, fix: c.fix, sources: c.sources, ...r });
  }
  return { exists: true, error: null, results, failed: results.some((r) => r.status === 'fail' && r.severity === 'fail'), gate: gateVerdict(results) };
}

// ── proof (v1.163.0, slice C3) ─────────────────────────────────────────────
// A check counts as a correction's disposition only when it has been shown to
// catch the mistake: its planted `example` must fail it for a real violation,
// and the real tree must pass it while actually reading files. The proof
// hashes the declarative entry (as written) plus its ratchet allowance, so
// editing either later makes the proof stale.

// Run one compiled check against `root` with the given baseline. `visible`
// (optional) is an explicit file listing; without it, the files git can see.
async function runOne(root, check, baseline, visible = null) {
  if (check.kind === 'json-path') return runJsonPathCheck(root, check);
  if (check.kind === 'cmd') return { status: 'skipped', summary: 'cmd checks are not run here' };
  return runPatternCheck(root, check, visible || await listVisibleFiles(root), baseline);
}

// The hash a proof records: v1 canonical form of the raw entry + allowance.
function entryHash(rawEntry, allowance) {
  if (depthOver(rawEntry, LIMITS.jsonDepth + 4)) throw new CheckError('the check entry is nested too deeply to hash');
  return createHash('sha256').update(canonical({ v: 1, entry: rawEntry, allowance: allowance || null })).digest('hex');
}


// Does the real tree pass this check, reading what it should? → null or why not.
function coverageProblem(check, r) {
  if (r.status === 'fail') return `it fails on the real tree now (${r.summary}) — fix or baseline first`;
  if (r.status !== 'pass') return `on the real tree: ${r.summary}`;
  if (check.kind !== 'json-path') {
    if (!(r.evaluated >= 1)) return 'on the real tree it reads no files — this check tests nothing here';
    if ((r.skipped || []).length) return `on the real tree ${r.skipped.length} matched file(s) were not read`;
    if ((r.folders || []).length) return `on the real tree folder(s) could not be read: ${r.folders.join(', ')}`;
  }
  return null;
}

// Prove `checkId` for `correctionId`. Writes nothing in the work root.
// → { ok: true, hash, example: {...} } | { ok: false, reason }
export async function proveCheck({ workRoot, checkId, correctionId }) {
  const loaded = await loadChecks(workRoot);
  if (!loaded.exists) return { ok: false, reason: 'no .maddu/config/checks.json' };
  if (loaded.error) return { ok: false, reason: `checks.json is invalid: ${loaded.error}` };
  const check = loaded.checks.find((c) => c.id === checkId);
  if (!check) return { ok: false, reason: `no check with id "${checkId}"` };
  if (correctionId && !check.sources.includes(correctionId)) return { ok: false, reason: `check "${checkId}" does not list ${correctionId} in its sources` };
  if (check.kind === 'cmd') return { ok: false, reason: 'cmd checks cannot be proven by a planted example — they stay declared' };
  if (check.severity !== 'fail') return { ok: false, reason: `check "${checkId}" has severity warn — a warn check never blocks, so it enforces nothing` };
  if (!check.example) return { ok: false, reason: `check "${checkId}" has no example — add "example" (the violation it must catch)` };

  const planted = await runExample(check);
  if (!planted.ok) return planted;

  let baseline;
  try { baseline = check.ratchet ? await loadBaseline(workRoot) : { checks: {} }; }
  catch (e) { return { ok: false, reason: e.message }; }
  const real = await runOne(workRoot, check, baseline);
  const problem = coverageProblem(check, real);
  if (problem) return { ok: false, reason: problem };
  return { ok: true, hash: entryHash(loaded.raw.get(checkId), check.ratchet ? baseline.checks[check.id] || null : null), planted: planted.result };
}

// Run a compiled check on its example alone, in a fresh temp dir.
// → { ok: true, result } | { ok: false, reason }
// No git runs here (Codex diff review R1 blocker): the listing handed to the
// scanner is exactly the planted file, so a planted ".git/config" is an
// ordinary file and no inherited GIT_* variable or git config is consulted.
// The destination is created with exclusive flags under a directory made
// here, so nothing pre-existing is followed.
async function runExample(check) {
  const tmp = await mkdtemp(join(tmpdir(), 'maddu-proof-'));
  try {
    const rel = check.kind === 'json-path' ? check.file : check.example.path;
    const abs = join(tmp, ...rel.split('/'));
    const back = relative(tmp, abs);
    if (!back || back.startsWith('..') || isAbsolute(back)) return { ok: false, reason: `the example path "${rel}" leaves the proof directory` };
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, check.example.text, { flag: 'wx' });
    const r = await runOne(tmp, check, { checks: {} }, { files: [rel], errors: [] });
    if (r.status !== 'fail') return { ok: false, reason: `the example does not fail the check (${r.summary}) — it proves nothing` };
    if (r.outcome !== 'violation') return { ok: false, reason: `the example failed for another reason (${r.outcome}: ${r.summary}) — a ${r.outcome} is not a caught violation` };
    if (check.kind !== 'json-path' && !(r.hits || []).some((h) => h.path === check.example.path)) {
      return { ok: false, reason: 'the failure is not attributable to the example file' };
    }
    return { ok: true, result: { status: r.status, outcome: r.outcome, summary: r.summary } };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

// Read-only: run a check on its example (`maddu check run --example`).
export async function runCheckExample({ workRoot, checkId }) {
  const loaded = await loadChecks(workRoot);
  if (!loaded.exists) return { ok: false, reason: 'no .maddu/config/checks.json' };
  if (loaded.error) return { ok: false, reason: `checks.json is invalid: ${loaded.error}` };
  const check = loaded.checks.find((c) => c.id === checkId);
  if (!check) return { ok: false, reason: `no check with id "${checkId}"` };
  if (check.kind === 'cmd') return { ok: false, reason: 'cmd checks have no example' };
  if (!check.example) return { ok: false, reason: `check "${checkId}" has no example` };
  return runExample(check);
}

// The current hash of a check entry + allowance, or null (missing/invalid).
export async function currentEntryHash({ workRoot, checkId, loaded = null }) {
  const l = loaded || await loadChecks(workRoot);
  if (!l.exists || l.error) return null;
  const check = l.checks.find((c) => c.id === checkId);
  if (!check) return null;
  try {
    const allowance = check.ratchet ? (await loadBaseline(workRoot)).checks[check.id] || null : null;
    return entryHash(l.raw.get(checkId), allowance);
  } catch { return null; }
}

// Is a recorded proof still good? → 'current' | 'stale' | 'uncovered'.
//   stale      the entry or its allowance changed, or it is gone/invalid, or
//              it no longer lists the correction
//   uncovered  unchanged, but the real tree no longer passes it while reading
//              files (files removed, skipped, folder unreadable)
export async function checkState({ workRoot, checkId, hash, correctionId = null, loaded = null }) {
  const l = loaded || await loadChecks(workRoot);
  if (!l.exists || l.error) return 'stale';
  const check = l.checks.find((c) => c.id === checkId);
  if (!check) return 'stale';
  if (correctionId && !check.sources.includes(correctionId)) return 'stale';
  // One baseline read, hashed AND run (Codex diff review R1 #4): two reads
  // let a re-baseline land between them, so a hash of the old allowance
  // could vouch for a run under the new one.
  let baseline;
  try { baseline = check.ratchet ? await loadBaseline(workRoot) : { checks: {} }; } catch { return 'stale'; }
  let now;
  try { now = entryHash(l.raw.get(checkId), check.ratchet ? baseline.checks[check.id] || null : null); } catch { return 'stale'; }
  if (now !== hash) return 'stale';
  const r = await runOne(workRoot, check, baseline);
  return coverageProblem(check, r) ? 'uncovered' : 'current';
}

function gateVerdict(results) {
  const evidence = {
    checks: results.map((r) => ({
      id: r.id, kind: r.kind, severity: r.severity, status: r.status, summary: r.summary, fix: r.fix,
      ...(r.matched !== undefined ? { matched: r.matched, evaluated: r.evaluated, skipped: r.skipped.length } : {}),
      ...(r.hits ? { hits: r.hits.slice(0, LIMITS.evidenceHits).map((h) => (h.line ? { path: h.path, line: h.line } : { path: h.path })) } : {}),
      ...(r.stale ? { stale: r.stale } : {}),
      ...(r.output ? { output: r.output } : {}),
      ...(r.stop ? { stop: r.stop } : {}),
    })),
  };
  const hard = results.filter((r) => r.status === 'fail' && r.severity === 'fail');
  const soft = results.filter((r) => (r.status === 'fail' && r.severity === 'warn') || r.status === 'warn' || r.status === 'skipped');
  const line = (r) => `${r.id}: ${r.summary}${r.status === 'fail' ? ` — fix: ${r.fix}` : ''}`;
  const list = (rs) => rs.slice(0, 3).map(line).join(' · ') + (rs.length > 3 ? ` · (+${rs.length - 3} more)` : '');
  if (hard.length) return { ok: false, message: list([...hard, ...soft]), evidence };
  if (soft.length) return { ok: true, status: 'warn', message: list(soft), evidence };
  return { ok: true, message: `${results.length} declared check(s) passed`, evidence };
}

// Rewrite the ratchet allowance for every ratcheted check (or one).
// → { path, checks: [{ id, before, after }], ignored: boolean, ignoreLines }
export async function writeCheckBaseline(workRoot, { onlyId = null, ts = new Date().toISOString() } = {}) {
  const loaded = await loadChecks(workRoot);
  if (!loaded.exists) throw new CheckError('no .maddu/config/checks.json — nothing to baseline');
  if (loaded.error) throw new CheckError(`invalid .maddu/config/checks.json: ${loaded.error}`);
  let targets = loaded.checks.filter((c) => c.ratchet);
  if (onlyId) {
    targets = targets.filter((c) => c.id === onlyId);
    if (!targets.length) throw new CheckError(`no ratcheted check with id "${onlyId}"`);
  }
  if (!targets.length) throw new CheckError('no check has "ratchet": true — nothing to baseline');
  const visible = await listVisibleFiles(workRoot);
  const scans = [];
  for (const c of targets) {
    const files = matchFiles(c, visible);
    const scan = files.length ? await scanInWorker(workRoot, c, files) : { hits: [] };
    if (scan.timedOut) throw new CheckError(`check "${c.id}": pattern timed out after ${c.timeoutMs}ms — baseline not written`);
    if (scan.error) throw new CheckError(`check "${c.id}": scanner failed: ${scan.error} — baseline not written`);
    if (scan.tooManyHits) throw new CheckError(`check "${c.id}": more than ${LIMITS.maxHits} matches — baseline not written`);
    const counts = {};
    for (const h of scan.hits) counts[pairKey(h)] = (counts[pairKey(h)] || 0) + 1;
    scans.push({ id: c.id, counts, after: scan.hits.length, skipped: (scan.skipped || []).length });
  }
  const path = baselinePathOf(workRoot);
  const dir = join(workRoot, '.maddu', 'state', 'checks');
  await mkdir(dir, { recursive: true });
  // Read, merge and replace under one lock, so two `baseline --id` runs for
  // different checks can't each write back the other's old allowance.
  const summary = [];
  await withAppendLock(join(dir, 'baseline.lock'), async () => {
    let prior = { checks: {} };
    try { prior = await loadBaseline(workRoot); } catch (e) { if (onlyId) throw e; }
    const next = { ...prior.checks };
    for (const s of scans) {
      summary.push({ id: s.id, before: Object.values(prior.checks[s.id] || {}).reduce((a, b) => a + b, 0), after: s.after, skipped: s.skipped });
      if (s.after) next[s.id] = s.counts; else delete next[s.id];
    }
    // Drop entries for checks that no longer exist or are no longer ratcheted.
    const ratcheted = new Set(loaded.checks.filter((c) => c.ratchet).map((c) => c.id));
    for (const id of Object.keys(next)) if (!ratcheted.has(id)) delete next[id];
    const body = JSON.stringify({ schemaVersion: 1, ts, checks: next }, null, 2) + '\n';
    if (Buffer.byteLength(body) > LIMITS.baselineBytes) throw new CheckError(`the baseline would exceed ${mib(LIMITS.baselineBytes)} — narrow the ratcheted checks`);
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    await writeFile(tmp, body);
    await rename(tmp, path);
  }, { maxWaitMs: 10000 });
  const ig = spawnSync('git', ['check-ignore', '-q', '.maddu/state/checks/baseline.json'], { cwd: workRoot, windowsHide: true });
  return {
    path,
    checks: summary,
    ignored: ig.status === 0,
    // Git can't re-include a file under an ignored FOLDER, so the block starts
    // with .maddu/* (contents ignored, folder not): it replaces a .maddu/ line.
    ignoreLines: ['.maddu/*', '!.maddu/state/', '.maddu/state/*', '!.maddu/state/checks/', '.maddu/state/checks/*', '!.maddu/state/checks/baseline.json'],
  };
}

// architecture (v1.18.0) — architecture-drift engine.
//
// Declared architecture CONTRACT (.maddu/config/architecture.json) vs the
// OBSERVED reality (the real code import graph) → DRIFT. Files-only, Node
// stdlib only (rule #4): imports are extracted by regex, not a parser. That is
// a deliberate, documented limit — see the maddu-debt marker below.
//
// maddu-debt: regex import extraction misses dynamic/computed imports and
// non-relative resolution is best-effort. ceiling: relative JS/TS + Python
// imports (the layering-relevant cross-module case). upgrade: when a consumer
// needs precision, allow a pluggable AST extractor via a worker/MCP.
//
// Pipeline: loadContract → scanFiles → assignModule → extractImports →
// resolveImport → buildGraph → detect{Forbidden,Cycles,Undeclared} →
// driftScore → baseline diff → failOn ladder → mermaid/report.

import { readFile, readdir, stat, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { gitRun } from './git-exec.mjs';

const SOURCE_EXTS = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py'];
export const FAIL_ON = new Set(['none', 'new', 'any']);
// Structural-mass defaults: a file over this many lines is a "monolith". The
// import graph can't see file mass (a 9000-line file is one node), so this is a
// separate dimension. 1500 cleanly separates genuine monoliths from large-but-
// reasonable modules in this repo; override via contract options.mass.maxLines.
const MASS_MAX_LINES = 1500;

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.maddu', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.svelte-kit', 'vendor', '.venv', 'venv', '__pycache__',
  '.cache', '.turbo', 'target',
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

class ArchitectureConfigError extends Error {
  constructor(message) { super(message); this.name = 'ArchitectureConfigError'; this.exitCode = 2; }
}

// ── paths ──────────────────────────────────────────────────────────────────
function posixDir(p) { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
function posixNormalize(p) {
  const out = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); else out.push('..'); }
    else out.push(seg);
  }
  return out.join('/');
}
function posixJoin(a, b) { return posixNormalize((a ? a + '/' : '') + b); }
function topDir(p) { const i = p.indexOf('/'); return i < 0 ? p : p.slice(0, i); }

// ── glob ───────────────────────────────────────────────────────────────────
export function globToRegExp(glob) {
  const g = String(glob).replace(/\\/g, '/');
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if ('+?.()|[]{}^$\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$');
}
function globSpecificity(glob) { const i = String(glob).indexOf('*'); return i < 0 ? glob.length : i; }

// ── contract ───────────────────────────────────────────────────────────────
export function validateContract(contract, where = 'architecture.json') {
  if (!contract || typeof contract !== 'object') throw new ArchitectureConfigError(`${where}: not an object`);
  if (contract.schemaVersion !== 1) throw new ArchitectureConfigError(`${where}: must declare schemaVersion 1`);
  if (!Array.isArray(contract.modules) || contract.modules.length === 0) throw new ArchitectureConfigError(`${where}: modules must be a non-empty array`);
  const names = new Set();
  for (const m of contract.modules) {
    if (!m || typeof m.name !== 'string' || !m.name.trim()) throw new ArchitectureConfigError(`${where}: every module needs a name`);
    if (names.has(m.name)) throw new ArchitectureConfigError(`${where}: duplicate module "${m.name}"`);
    names.add(m.name);
    if (!Array.isArray(m.paths) || m.paths.some((p) => typeof p !== 'string')) throw new ArchitectureConfigError(`${where}: module "${m.name}" paths must be an array of strings`);
  }
  const rules = contract.rules || [];
  if (!Array.isArray(rules)) throw new ArchitectureConfigError(`${where}: rules must be an array`);
  for (const r of rules) {
    if (r.allow !== undefined) {
      if (typeof r.from !== 'string') throw new ArchitectureConfigError(`${where}: an allow rule needs a "from"`);
      if (!Array.isArray(r.allow)) throw new ArchitectureConfigError(`${where}: rule from "${r.from}" allow must be an array`);
    } else if (r.forbid !== undefined) {
      if (!Array.isArray(r.forbid)) throw new ArchitectureConfigError(`${where}: forbid must be an array`);
    } else {
      throw new ArchitectureConfigError(`${where}: each rule must have "allow" or "forbid"`);
    }
  }
  const opts = contract.options || {};
  if (opts.failOn !== undefined && !FAIL_ON.has(opts.failOn)) throw new ArchitectureConfigError(`${where}: options.failOn must be none|new|any`);
  return contract;
}

export async function loadContract(repoRoot) {
  const path = join(repoRoot, '.maddu', 'config', 'architecture.json');
  let raw;
  try { raw = await readFile(path, 'utf8'); } catch { return { contract: null, path }; }
  let contract;
  try { contract = JSON.parse(raw); } catch (err) { throw new ArchitectureConfigError(`${path} is not valid JSON: ${err.message}`); }
  validateContract(contract, path);
  return { contract, path };
}

export function contractOptions(contract) {
  const o = contract.options || {};
  return {
    failOn: FAIL_ON.has(o.failOn) ? o.failOn : 'none',
    allowCycles: o.allowCycles === true,
    onUndeclared: o.onUndeclared === 'ignore' ? 'ignore' : 'warn',
    ignore: Array.isArray(o.ignore) ? o.ignore.map((g) => globToRegExp(g)) : [],
  };
}

// ── scan ───────────────────────────────────────────────────────────────────
// `errors` (v1.162.0) is an optional collector for folders the walk could not
// read. The architecture scans keep ignoring them (they pass none); the
// declared-checks scanner passes one, because a check must not report a pass
// over a folder it never looked in.
async function* walk(dir, rel = '', errors = null) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (err) { if (errors) errors.push({ path: rel || '.', code: err.code || 'EREAD' }); return; }
  for (const e of entries) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (SKIP_DIRS.has(e.name)) continue; yield* walk(join(dir, e.name), childRel, errors); }
    else if (e.isFile()) yield childRel;
  }
}

// The set of paths git considers part of this working tree: TRACKED (`--cached`)
// plus UNTRACKED-BUT-NOT-IGNORED (`--others --exclude-standard`). Returns null
// when git cannot answer, and the caller then falls back to the raw walk.
//
// WHY THIS EXISTS (v1.120.0). The walker below honours SKIP_DIRS and the
// contract's own `ignore` globs but knows nothing about `.gitignore`, so it
// scanned files that are not in the repository at all. Concretely: a local,
// gitignored analysis script under `docs/audit/` imported three runtime libs
// and produced a permanent `forbidden: docs -> runtime-libs` violation. The
// operator's `maddu audit` was red on a file no commit could fix and that CI
// would never see — a local scratch file silently degrading a governance
// signal into noise.
//
// Untracked-but-not-ignored files are deliberately KEPT: a forbidden import in
// a file you just created must be caught before you commit it, not after.
// Only what git is explicitly told to ignore is dropped.
//
// Since the mass scan reads this listing too (v1.155.0), a file it misses is a
// monolith that can grow unnoticed, so it has to name every file git can see:
//   - only empty NUL-separated records are dropped; a name can start or end
//     with a space;
//   - a submodule (a gitlink) or an untracked nested repository (`dir/`) is a
//     single entry, so its own listing is read and added under its prefix,
//     keeping its own ignore rules. With no repository inside, or when that
//     listing fails, everything under the prefix counts;
//   - names are compared the way git compares them here (visibilitySet).
const NESTED_REPO_DEPTH = 4;

// The scan always discovers each repository from its own cwd, never from an
// inherited repository selection. A git hook runs with GIT_DIR, GIT_WORK_TREE
// and GIT_INDEX_FILE pointing at the repo that invoked it; left in place, a
// nested `git ls-files` (or the config read) would answer about THAT repo, not
// the submodule under cwd, and silently drop its files. Clear them for every
// scan subprocess so discovery follows cwd. (v1.155.0, Codex R2 finding 5.)
function scanGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return env;
}

async function listVisible(root, depth) {
  const env = scanGitEnv();
  const staged = await gitRun(['ls-files', '-z', '--stage'], root, 10000, { env });
  const others = await gitRun(['ls-files', '-z', '--others', '--exclude-standard'], root, 10000, { env });
  if (!staged || staged.code !== 0 || !others || others.code !== 0) return null;
  const out = { paths: [], prefixes: [] };
  const nested = [];
  for (const rec of staged.stdout.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    (rec.startsWith('160000 ') ? nested : out.paths).push(rec.slice(tab + 1));
  }
  for (const p of others.stdout.split('\0')) {
    if (!p) continue;
    if (p.endsWith('/')) nested.push(p.slice(0, -1));
    else out.paths.push(p);
  }
  for (const n of nested) {
    const inner = join(root, n);
    const isRepo = depth < NESTED_REPO_DEPTH && await stat(join(inner, '.git')).then(() => true, () => false);
    const sub = isRepo ? await listVisible(inner, depth + 1) : null;
    if (!sub) { out.prefixes.push(`${n}/`); continue; }
    for (const q of sub.paths) out.paths.push(`${n}/${q}`);
    for (const q of sub.prefixes) out.prefixes.push(`${n}/${q}`);
  }
  return out;
}

async function gitVisibleFiles(repoRoot) {
  const listed = await listVisible(repoRoot, 0);
  if (!listed) return null;
  // An EMPTY listing from a successful call means "this directory holds no
  // files git can see". Treating that as "git could not answer" would silently
  // reinstate the bug in exactly the repo shape it matters least to guess in,
  // so it is returned as an empty set, not as null.
  // Names compare the way git does on this checkout. core.ignoreCase and
  // core.precomposeUnicode are read with git's own precedence (`--get` returns
  // the last/effective value, not every scoped entry). A query that FAILS
  // (spawn error, timeout, unexpected exit) is not "unset": we cannot know how
  // git folds names here, so fall back to the raw walk rather than silently
  // assuming exact matching. (v1.155.0, Codex R2 findings 2 and 4.)
  const env = scanGitEnv();
  const ignoreCase = await gitBoolConfig(repoRoot, 'core.ignoreCase', { env });
  const unicode = await gitBoolConfig(repoRoot, 'core.precomposeUnicode', { env });
  if (ignoreCase === null || unicode === null) return null;
  return visibilitySet(listed.paths, { prefixes: listed.prefixes, ignoreCase, unicode });
}

// Read one boolean git config key with git's own precedence. Returns true/false
// when set (`--bool --get` yields the effective value), false when the key is
// unset (git exits 1 with no output), and null when the query itself failed
// (spawn error, timeout, unexpected nonzero), so the caller can fall back to the
// raw walk instead of assuming exact matching. `opts` flows to gitRun
// (spawnImpl/env injectable for tests).
export async function gitBoolConfig(repoRoot, key, opts = {}) {
  const r = await gitRun(['config', '--bool', '--get', key], repoRoot, 10000, opts);
  if (r && r.code === 0) return r.stdout.trim() === 'true';
  if (r && r.code === 1 && !r.error && r.stdout.trim() === '') return false; // unset
  return null; // query failed
}

// Membership by the rules git applies to names on this checkout. Under
// core.ignoreCase (a case-insensitive filesystem) git can keep `src/Big.mjs` in
// its index while the disk says `src/big.mjs`; under core.precomposeUnicode
// (macOS) git lists precomposed names while the disk can hand back decomposed
// ones. Each fold applies only when the checkout says so, so a case-sensitive
// checkout keeps names exact. Callers report the walk's own path.
export function visibilitySet(paths, { prefixes = [], ignoreCase = false, unicode = false } = {}) {
  const key = (p) => {
    const k = unicode ? p.normalize('NFC') : p;
    return ignoreCase ? k.toLowerCase() : k;
  };
  const keys = new Set(paths.map(key));
  const under = prefixes.map(key);
  return { size: keys.size, has: (rel) => { const k = key(rel); return keys.has(k) || under.some((pre) => k.startsWith(pre)); } };
}

// Every file git can see in this tree (tracked + untracked-not-ignored; the raw
// walk when git cannot answer), any extension, SKIP_DIRS honoured, symlinks not
// followed. Forward-slash repo-relative paths, sorted. `errors` lists folders
// the walk could not read. Used by declared-checks (v1.162.0), whose pattern
// checks are not limited to source files.
export async function listVisibleFiles(repoRoot) {
  const visible = await gitVisibleFiles(repoRoot);
  const files = [];
  const errors = [];
  for await (const rel of walk(repoRoot, '', errors)) {
    if (visible && !visible.has(rel)) continue;
    files.push(rel);
  }
  return { files: files.sort(), errors };
}

export async function scanFiles(repoRoot, ignore = []) {
  const visible = await gitVisibleFiles(repoRoot);
  const files = [];
  for await (const rel of walk(repoRoot)) {
    const dot = rel.lastIndexOf('.');
    const ext = dot < 0 ? '' : rel.slice(dot);
    if (!SOURCE_EXTS.includes(ext)) continue;
    if (ignore.some((re) => re.test(rel))) continue;
    if (visible && !visible.has(rel)) continue; // gitignored — not part of the repo
    files.push(rel);
  }
  return files.sort();
}

// ── module assignment (most-specific glob wins) ──────────────────────────────
function buildModuleMatchers(contract) {
  return contract.modules.map((m) => ({
    name: m.name,
    matchers: (m.paths || []).map((p) => ({ re: globToRegExp(p), spec: globSpecificity(p) })),
  }));
}
function assignModule(relPath, matchers) {
  let best = null;
  let bestSpec = -1;
  for (const m of matchers) {
    for (const mm of m.matchers) {
      if (mm.re.test(relPath) && mm.spec > bestSpec) { best = m.name; bestSpec = mm.spec; }
    }
  }
  return best;
}

// ── import extraction ────────────────────────────────────────────────────────
const JS_PATTERNS = [
  /import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
  /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  /export\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"]/g,
];
const PY_FROM = /^[ \t]*from[ \t]+([.\w]+)[ \t]+import\b/gm;
const PY_IMPORT = /^[ \t]*import[ \t]+([.\w][.\w ,]*)/gm;

function lineOf(body, index) { let n = 1; for (let i = 0; i < index && i < body.length; i++) if (body[i] === '\n') n++; return n; }

export function extractImports(body, ext) {
  const out = [];
  const isPy = ext === '.py';
  if (isPy) {
    let m;
    PY_FROM.lastIndex = 0;
    while ((m = PY_FROM.exec(body))) out.push({ spec: m[1], line: lineOf(body, m.index), kind: 'py' });
    PY_IMPORT.lastIndex = 0;
    while ((m = PY_IMPORT.exec(body))) {
      const line = lineOf(body, m.index);
      for (const part of m[1].split(',')) { const s = part.trim().split(/\s+as\s+/)[0].trim(); if (s) out.push({ spec: s, line, kind: 'py' }); }
    }
  } else {
    for (const re of JS_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(body))) out.push({ spec: m[1], line: lineOf(body, m.index), kind: 'js' });
    }
  }
  return out;
}

// ── resolution ───────────────────────────────────────────────────────────────
const RESOLVE_EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py'];
function tryResolve(target, fileSet) {
  for (const e of RESOLVE_EXTS) { if (e === '' ? fileSet.has(target) : fileSet.has(target + e)) return e === '' ? target : target + e; }
  for (const e of RESOLVE_EXTS) { if (e && fileSet.has(posixJoin(target, 'index' + e))) return posixJoin(target, 'index' + e); }
  if (fileSet.has(posixJoin(target, '__init__.py'))) return posixJoin(target, '__init__.py');
  return null;
}

function resolveImport(fromFileRel, imp, fileSet) {
  const spec = imp.spec;
  if (imp.kind === 'js') {
    if (!spec.startsWith('.')) return null; // package/external — ignored in MVP
    return tryResolve(posixJoin(posixDir(fromFileRel), spec), fileSet);
  }
  // python
  if (spec.startsWith('.')) {
    let i = 0; while (spec[i] === '.') i++;
    let dir = posixDir(fromFileRel);
    for (let up = 1; up < i; up++) dir = posixDir(dir);
    const rest = spec.slice(i).replace(/\./g, '/');
    return tryResolve(rest ? posixJoin(dir, rest) : dir, fileSet);
  }
  // absolute dotted python: best-effort literal, then endsWith match
  const asPath = spec.replace(/\./g, '/');
  const direct = tryResolve(asPath, fileSet);
  if (direct) return direct;
  for (const f of fileSet) {
    if (f === `${asPath}.py` || f.endsWith(`/${asPath}.py`) || f.endsWith(`/${asPath}/__init__.py`)) return f;
  }
  return null;
}

// ── graph + detection ────────────────────────────────────────────────────────
function buildRuleIndex(contract) {
  const allow = new Map();
  const forbid = [];
  for (const r of (contract.rules || [])) {
    if (r.allow !== undefined && r.from) allow.set(r.from, new Set(r.allow));
    if (r.forbid) for (const f of r.forbid) forbid.push({ from: f.from, to: f.to });
  }
  return { allow, forbid };
}
const wild = (pat, val) => pat === '*' || pat === val;
function isForbidden(from, to, ruleIndex) {
  if (from === to) return false;
  for (const f of ruleIndex.forbid) if (wild(f.from, from) && wild(f.to, to)) return true;
  if (ruleIndex.allow.has(from) && !ruleIndex.allow.get(from).has(to)) return true;
  return false;
}

// Tarjan SCC over module nodes.
function findCycles(moduleNames, edgeSet) {
  const adj = new Map(moduleNames.map((n) => [n, []]));
  for (const key of edgeSet) { const [from, to] = key.split('|'); if (from !== to && adj.has(from) && adj.has(to)) adj.get(from).push(to); }
  let idx = 0; const index = new Map(); const low = new Map(); const onStack = new Set(); const stack = []; const sccs = [];
  function strong(v) {
    index.set(v, idx); low.set(v, idx); idx++; stack.push(v); onStack.add(v);
    for (const w of adj.get(v)) {
      if (!index.has(w)) { strong(w); low.set(v, Math.min(low.get(v), low.get(w))); }
      else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) === index.get(v)) {
      const comp = []; let w;
      do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
      if (comp.length > 1) sccs.push(comp.sort());
    }
  }
  for (const n of moduleNames) if (!index.has(n)) strong(n);
  return sccs;
}

export async function assessDrift({ repoRoot, contract }) {
  const opts = contractOptions(contract);
  const matchers = buildModuleMatchers(contract);
  const ruleIndex = buildRuleIndex(contract);
  const files = await scanFiles(repoRoot, opts.ignore);
  const fileSet = new Set(files);

  const moduleFiles = new Map(contract.modules.map((m) => [m.name, 0]));
  const declaredAreas = new Set(); // top dirs that DO contain a matched file
  const unmatched = [];
  const fileModule = new Map();
  for (const f of files) {
    const mod = assignModule(f, matchers);
    fileModule.set(f, mod);
    if (mod) { moduleFiles.set(mod, (moduleFiles.get(mod) || 0) + 1); declaredAreas.add(topDir(f)); }
    else unmatched.push(f);
  }

  // edges from real imports between two known modules
  const edgeEvidence = new Map(); // 'fromto' -> [{file,line,spec}]
  for (const f of files) {
    const fromMod = fileModule.get(f);
    if (!fromMod) continue;
    let body;
    try { const st = await stat(join(repoRoot, f)); if (st.size > MAX_FILE_BYTES) continue; body = await readFile(join(repoRoot, f), 'utf8'); } catch { continue; }
    if (/\u0000/.test(body)) continue; // binary file — skip
    const ext = f.slice(f.lastIndexOf('.'));
    for (const imp of extractImports(body, ext)) {
      const target = resolveImport(f, imp, fileSet);
      if (!target) continue;
      const toMod = fileModule.get(target);
      if (!toMod || toMod === fromMod) continue;
      const key = `${fromMod}|${toMod}`;
      if (!edgeEvidence.has(key)) edgeEvidence.set(key, []);
      edgeEvidence.get(key).push({ file: f, line: imp.line, spec: imp.spec });
    }
  }

  const edges = [...edgeEvidence.entries()].map(([key, evidence]) => {
    const [from, to] = key.split('|');
    return { from, to, count: evidence.length, evidence };
  }).sort((a, b) => (a.from === b.from ? a.to.localeCompare(b.to) : a.from.localeCompare(b.from)));

  // forbidden edges
  const forbidden = edges.filter((e) => isForbidden(e.from, e.to, ruleIndex))
    .map((e) => ({ from: e.from, to: e.to, key: `forbidden:${e.from}->${e.to}`, count: e.count, evidence: e.evidence.slice(0, 5) }));

  // cycles
  const cycles = opts.allowCycles ? [] : findCycles(contract.modules.map((m) => m.name), new Set(edgeEvidence.keys()))
    .map((mods) => ({ modules: mods, key: `cycle:${mods.join('+')}` }));

  // undeclared areas (top dir with NO matched file) vs uncovered stray files
  const undeclaredMap = new Map();
  const uncoveredFiles = [];
  for (const f of unmatched) {
    const t = topDir(f);
    if (declaredAreas.has(t)) uncoveredFiles.push(f);
    else { if (!undeclaredMap.has(t)) undeclaredMap.set(t, []); undeclaredMap.get(t).push(f); }
  }
  const undeclared = opts.onUndeclared === 'ignore' ? [] : [...undeclaredMap.entries()]
    .map(([area, fs]) => ({ area, files: fs.length, key: `undeclared:${area}`, sample: fs.slice(0, 3) }))
    .sort((a, b) => a.area.localeCompare(b.area));

  const driftScore = Math.round((forbidden.length * 3 + cycles.length * 5 + undeclared.length * 2 + uncoveredFiles.length * 0.1) * 10) / 10;

  return {
    repo: repoRoot,
    options: opts,
    modules: contract.modules.map((m) => ({ name: m.name, files: moduleFiles.get(m.name) || 0 })),
    edges,
    violations: { forbidden, cycles, undeclared },
    uncoveredFiles,
    driftScore,
    counts: {
      modules: contract.modules.length, edges: edges.length,
      forbidden: forbidden.length, cycles: cycles.length,
      undeclared: undeclared.length, uncovered: uncoveredFiles.length,
    },
  };
}

export function violationList(result) {
  return [...result.violations.forbidden, ...result.violations.cycles, ...result.violations.undeclared];
}

// ── baseline + failOn ladder ─────────────────────────────────────────────────
export async function loadBaseline(repoRoot) {
  const path = join(repoRoot, '.maddu', 'state', 'architecture', 'baseline.json');
  try { const doc = JSON.parse(await readFile(path, 'utf8')); return { keys: new Set(doc.keys || []), ts: doc.ts || null, path }; }
  catch { return { keys: new Set(), ts: null, path }; }
}

export async function writeBaseline(repoRoot, result, ts) {
  const dir = join(repoRoot, '.maddu', 'state', 'architecture');
  await mkdir(dir, { recursive: true });
  const keys = violationList(result).map((v) => v.key).sort();
  const path = join(dir, 'baseline.json');
  await writeFile(path, JSON.stringify({ schemaVersion: 1, ts, count: keys.length, keys }, null, 2) + '\n');
  return { path, count: keys.length };
}

export function evaluateFailOn(result, baselineKeys, failOn) {
  const all = violationList(result);
  const fresh = all.filter((v) => !baselineKeys.has(v.key));
  let blocking = false;
  if (failOn === 'new') blocking = fresh.length > 0;
  else if (failOn === 'any') blocking = all.length > 0;
  return { failOn, total: all.length, new: fresh.length, freshViolations: fresh, blocking };
}

// ── render ───────────────────────────────────────────────────────────────────
export function renderMermaid(result) {
  const L = ['graph LR'];
  const id = (n) => n.replace(/[^A-Za-z0-9_]/g, '_');
  for (const m of result.modules) L.push(`  ${id(m.name)}["${m.name} (${m.files})"]`);
  const forbidEdges = new Set(result.violations.forbidden.map((f) => `${f.from}|${f.to}`));
  for (const e of result.edges) {
    if (forbidEdges.has(`${e.from}|${e.to}`)) L.push(`  ${id(e.from)} -.->|VIOLATION| ${id(e.to)}`);
    else L.push(`  ${id(e.from)} --> ${id(e.to)}`);
  }
  for (const c of result.violations.cycles) L.push(`  %% cycle: ${c.modules.join(' -> ')} -> ${c.modules[0]}`);
  L.push('  classDef bad stroke:#ff3b3b,stroke-width:2px;');
  const bad = result.violations.forbidden.flatMap((f) => [id(f.from), id(f.to)]);
  if (bad.length) L.push(`  class ${[...new Set(bad)].join(',')} bad;`);
  return L.join('\n') + '\n';
}

export function renderReport(result, { failEval } = {}) {
  const L = [`Architecture drift — ${result.repo}`, ''];
  const v = result.violations;
  if (v.forbidden.length) {
    L.push(`Forbidden dependencies (${v.forbidden.length}):`);
    for (const f of v.forbidden) {
      L.push(`  ${f.from} -> ${f.to}`);
      for (const e of f.evidence) L.push(`    ${e.file}:${e.line}  (import "${e.spec}")`);
    }
    L.push('');
  }
  if (v.cycles.length) { L.push(`Cycles (${v.cycles.length}):`); for (const c of v.cycles) L.push(`  ${c.modules.join(' -> ')} -> ${c.modules[0]}`); L.push(''); }
  if (v.undeclared.length) { L.push(`Undeclared areas (${v.undeclared.length}):`); for (const u of v.undeclared) L.push(`  ${u.area}/  (${u.files} file(s), e.g. ${u.sample.join(', ')})`); L.push(''); }
  if (result.uncoveredFiles.length) { L.push(`Uncovered files (${result.uncoveredFiles.length}): ${result.uncoveredFiles.slice(0, 5).join(', ')}${result.uncoveredFiles.length > 5 ? ' …' : ''}`); L.push(''); }
  if (!v.forbidden.length && !v.cycles.length && !v.undeclared.length) L.push('No architectural drift. Contract and reality agree.');
  const c = result.counts;
  L.push(`Summary: ${c.modules} modules · ${c.edges} edges · drift score ${result.driftScore}  (forbidden:${c.forbidden} cycles:${c.cycles} undeclared:${c.undeclared} uncovered:${c.uncovered})`);
  if (failEval) {
    L.push(`Enforcement: failOn:${failEval.failOn} — ${failEval.new} new / ${failEval.total} total vs baseline${failEval.blocking ? '  → BLOCKING' : ''}`);
    if (failEval.failOn === 'none' && failEval.total > 0) {
      L.push('');
      L.push('Recommended next step — harden enforcement:');
      L.push('  maddu architecture baseline');
      L.push('  set .maddu/config/architecture.json → options.failOn: "new"');
    }
  }
  return L.join('\n');
}

// ── init scaffold ────────────────────────────────────────────────────────────
export async function scaffoldContract(repoRoot) {
  const files = await scanFiles(repoRoot, []);
  const tops = new Map();
  for (const f of files) { const t = topDir(f); tops.set(t, (tops.get(t) || 0) + 1); }
  const dirs = [...tops.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([d]) => d);
  // If a src/ layout, prefer its children as modules.
  let modules;
  if (dirs.includes('src')) {
    const subs = new Set();
    for (const f of files) { if (f.startsWith('src/')) { const seg = f.slice(4).split('/')[0]; if (f.slice(4).includes('/')) subs.add(seg); } }
    modules = [...subs].sort().map((s) => ({ name: s, paths: [`src/${s}/**`] }));
  }
  if (!modules || modules.length === 0) modules = dirs.slice(0, 8).map((d) => ({ name: d, paths: [`${d}/**`] }));
  return {
    schemaVersion: 1,
    modules,
    rules: modules.map((m) => ({ from: m.name, allow: [] })),
    options: { failOn: 'none', allowCycles: false, onUndeclared: 'warn' },
  };
}

// ── structural mass ──────────────────────────────────────────────────────────
// A second dimension the import graph is blind to: file MASS (line count) and
// exact-duplicate code files. Scopes to SOURCE_EXTS (code) — scanning docs or
// the agent briefs would flag the intentional generated mirrors as duplicates.

export function massOptions(contract) {
  const m = (contract && contract.options && contract.options.mass) || {};
  return {
    maxLines: Number.isInteger(m.maxLines) && m.maxLines > 0 ? m.maxLines : MASS_MAX_LINES,
    failOn: FAIL_ON.has(m.failOn) ? m.failOn : 'none',
    ignore: Array.isArray(m.ignore) ? m.ignore.map((g) => globToRegExp(g)) : [],
  };
}

function countLines(body) {
  if (body.length === 0) return 0;
  let n = 1;
  for (let i = 0; i < body.length; i++) if (body[i] === '\n') n++;
  // A trailing newline shouldn't inflate the count by one phantom line.
  if (body[body.length - 1] === '\n') n--;
  return n;
}

// Scan code files for line/byte mass + exact duplicates. `ignore` is a list of
// RegExp (repo-relative path matchers). Returns files sorted largest-first.
//
// The file set is the dependency scan's (scanFiles): what git can see, tracked
// plus untracked-but-not-ignored, or the raw walk when git can't answer. Until
// v1.155.0 the mass scan walked the raw tree. From a checkout with worktrees
// under the excluded .claude/worktrees/, or a gitignored folder of copies,
// doctor counted those copies as new monoliths and duplicates: red on files no
// commit can fix and CI never sees.
export async function scanMass(repoRoot, { maxLines = MASS_MAX_LINES, ignore = [] } = {}) {
  const visible = await gitVisibleFiles(repoRoot);
  const files = [];
  const byHash = new Map();
  for await (const rel of walk(repoRoot)) {
    const dot = rel.lastIndexOf('.');
    const ext = dot < 0 ? '' : rel.slice(dot);
    if (!SOURCE_EXTS.includes(ext)) continue;
    if (ignore.some((re) => re.test(rel))) continue;
    if (visible && !visible.has(rel)) continue; // gitignored — not part of the repo
    let body;
    try { body = await readFile(join(repoRoot, rel), 'utf8'); } catch { continue; }
    const lines = countLines(body);
    const bytes = Buffer.byteLength(body, 'utf8');
    files.push({ path: rel, lines, bytes });
    const hash = createHash('sha256').update(body.replace(/\r\n/g, '\n')).digest('hex');
    if (!byHash.has(hash)) byHash.set(hash, []);
    byHash.get(hash).push(rel);
  }
  files.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
  const oversize = files.filter((f) => f.lines > maxLines);
  const duplicates = [...byHash.values()].filter((g) => g.length > 1).map((g) => g.sort());
  const totals = files.reduce((t, f) => ({ files: t.files + 1, lines: t.lines + f.lines, bytes: t.bytes + f.bytes }), { files: 0, lines: 0, bytes: 0 });
  return { files, oversize, duplicates, totals, maxLines };
}

export async function loadMassBaseline(repoRoot) {
  const path = join(repoRoot, '.maddu', 'state', 'architecture', 'mass-baseline.json');
  try { const doc = JSON.parse(await readFile(path, 'utf8')); return { files: doc.files || {}, ts: doc.ts || null, path }; }
  catch { return { files: {}, ts: null, path }; }
}

export async function writeMassBaseline(repoRoot, scan, ts) {
  const dir = join(repoRoot, '.maddu', 'state', 'architecture');
  await mkdir(dir, { recursive: true });
  const files = {};
  for (const f of scan.oversize) files[f.path] = f.lines;
  const path = join(dir, 'mass-baseline.json');
  await writeFile(path, JSON.stringify({ schemaVersion: 1, ts, maxLines: scan.maxLines, files }, null, 2) + '\n');
  return { path, count: scan.oversize.length };
}

// Ratchet: with failOn 'new', a NEW monolith (not baselined) OR a baselined
// monolith that GREW (more lines than its baseline) blocks — so monoliths may
// only shrink. 'any' blocks on any oversize file; 'none' is warn-only.
export function evaluateMass(scan, baseline, failOn) {
  const baseFiles = baseline.files || {};
  const fresh = scan.oversize.filter((f) => !(f.path in baseFiles));
  const grown = scan.oversize.filter((f) => f.path in baseFiles && f.lines > baseFiles[f.path]);
  let blocking = false;
  if (failOn === 'any') blocking = scan.oversize.length > 0;
  else if (failOn === 'new') blocking = fresh.length > 0 || grown.length > 0;
  return { failOn, oversize: scan.oversize.length, fresh, grown, duplicates: scan.duplicates.length, blocking };
}

export function renderMassReport(scan, massEval) {
  const L = [];
  const fmt = (f) => `  ${String(f.lines).padStart(6)}  ${f.path}`;
  if (scan.oversize.length) {
    L.push(`Monoliths (> ${scan.maxLines} lines), ${scan.oversize.length}:`);
    for (const f of scan.oversize) {
      const tag = massEval && massEval.fresh.includes(f) ? '  (new)' : (massEval && massEval.grown.includes(f) ? '  (grown)' : '');
      L.push(fmt(f) + tag);
    }
  } else {
    L.push(`No monoliths over ${scan.maxLines} lines.`);
  }
  if (scan.duplicates.length) {
    L.push('');
    L.push(`Exact-duplicate code files (${scan.duplicates.length} group(s)):`);
    for (const g of scan.duplicates) L.push(`  ${g.join('  ==  ')}`);
  }
  L.push('');
  L.push(`Totals: ${scan.totals.files} code file(s) · ${scan.totals.lines} lines · ${(scan.totals.bytes / 1024).toFixed(0)} KiB`);
  if (massEval) {
    L.push(`Enforcement: failOn:${massEval.failOn} — ${massEval.fresh.length} new / ${massEval.grown.length} grown vs baseline`);
  }
  return L.join('\n');
}

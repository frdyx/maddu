// Governance Phase 2 — Gate runner.
//
// Discovers gates from:
//   1. <runtime-root>/gates/builtin/*.mjs   (framework-shipped)
//   2. <repoRoot>/.maddu/gates/*.mjs        (operator-extensible)
//
// Each gate file exports default:
//   {
//     id: 'kebab-case-id',
//     severity: 'critical' | 'safety' | 'warn',
//     description: 'one-line description',
//     phase: 'pre-plan' | ['pre-plan', ...],   // optional (v1.157.0)
//     run: async (ctx) => ({ ok, message, evidence }),
//   }
//
// `phase` (v1.157.0, system1 U2) names a command a gate may REFUSE before it
// acts. `runGates({ phase })` runs only gates that declare that phase; today the
// one phase is 'pre-plan', which `plan new` runs before it mints a plan, with
// ctx.mode = 'plan' and the plan it is about to create. A phased gate is still an
// ordinary gate: with no `phase` filter (doctor, ci) it runs like any other, with
// no ctx.mode, so it can also catch a bypass after the fact. GATE_PHASES is the
// capability a caller checks first: a runner without it ignores `phase` and
// would run every gate.
//
// ctx = { repoRoot, roots, paths, spine, projections, project, verify, readMadduJson, frameworkVersion }
//
// `ctx.roots = { workRoot, stateRoot }` is ADDITIVE (v1.120.0): `repoRoot` is
// the STATE root, which inside an attached lane worktree is redirected to the
// primary checkout. A gate that hashes the working tree (acceptance-proven)
// needs the root the operator is actually editing, and would otherwise digest
// the wrong tree. Gates must tolerate its absence — a caller passing its own
// `ctx` override supplies whatever it knows.
//
// Runner emits one GATE_RAN event per gate run (unless emitEvents:false).
// Returns { runs:[{gateId, severity, ok, message, evidence, durationMs, ts, label, description}], summary }.
//
// Loading can't be hijacked (v1.160.0, system1 RT13-5 / RT14-1 / RT15-1 /
// RT16-3 / RT17-4):
//   - A gate folder holds only gates. Importing a file runs its top-level
//     code, so a file that exports no gate is a LOAD ERROR (it fails doctor),
//     never a silent skip.
//   - `runGates({ onlyId })` imports only `<id>.mjs` from each folder, never
//     the whole builtin folder. An operator gate whose file is named
//     otherwise is still found: with no builtin and no operator file of that
//     name, the operator folder alone is scanned.
//   - One id, one gate. Two files exporting the same id fail as a duplicate,
//     unless the pair is a builtin and an operator file AND maddu.json
//     `gates.overrides` pins that operator file by digest:
//       { "gates": { "overrides": { "<id>": "sha256:<hex of the file>" } } }
//     The pinned operator gate, named `<id>.mjs`, then replaces the builtin.
//     A phase run (`runGates({ phase })`) still imports every file.
//   - What runs is what was checked (Codex R1, 2027-01-01). Every builtin file
//     is named `<id>.mjs`, so an operator file with a builtin's name is hashed
//     and compared with its pin BEFORE it is imported: unpinned or mismatched,
//     its top-level code never runs. Operator files are imported through a
//     URL keyed by their digest, so a changed file is a new module (never a
//     cached one) and the bytes are re-hashed after import; a file that
//     changed while it loaded is refused. A file swapped by another process
//     between the hash and the read is outside this guard. Pins are read once,
//     before any operator file runs, and a never-imported override fails
//     every phase run (its phases are unknown).
//   - A run keeps the load error of every file it imported, `onlyId` or not.
//   - The runner never reads the cwd. Callers pass `roots`; without them the
//     pair is `repoRoot` for both legs.

import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUILTIN_DIR = join(__dirname, '..', 'gates', 'builtin');

// The phases this runner's `phase` filter understands (see the header).
export const GATE_PHASES = Object.freeze(['pre-plan']);

// A gate id that can name its file: `runGates({ onlyId })` imports `<id>.mjs`.
const GATE_FILE_ID = /^[a-z0-9][a-z0-9._-]*$/i;

// The loaded gate is a COPY: a later file importing this module can't change
// the `run` the runner already holds.
async function loadGate(absPath, href = null) {
  let mod;
  try { mod = await import(href || pathToFileURL(absPath).href); }
  catch (err) { return { __loadError: true, id: absPath, error: err }; }
  const g = mod.default || mod.gate || null;
  if (!g || typeof g.id !== 'string' || !g.id || typeof g.run !== 'function') {
    return { __loadError: true, id: absPath, error: new Error('exports no gate (a gate folder holds only gates: default export { id, run })') };
  }
  return { ...g, severity: g.severity || 'warn' };
}

async function listMjs(dir) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch { return []; }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.mjs'))
    .map((e) => join(dir, e.name))
    .sort();
}

// The ids the builtin gate DEFINITIONS export, before any operator override is
// resolved (audit 2026-09-07, finding A2). Two things this is not:
//   - not a regex over the file. `commands/audit.mjs` used to take the first
//     `id: '...'` it saw, which in can-read-old-state.mjs is fixture data
//     (`{ id: 'ses_x' }`), so the traceability set carried a session id and
//     lacked the gate. A defect in test data became a defect in the report.
//   - not discoverGates() filtered to builtins. Discovery dedupes by id with
//     the operator copy winning, so an overridden builtin would vanish from
//     the set and its rule reference would read as dangling.
// `dir` is a parameter so a regression fixture can put a gate beside the
// loader under test instead of writing into the shipped builtin directory.
export async function loadBuiltinGateIds(dir = BUILTIN_DIR) {
  const ids = new Set();
  for (const f of await listMjs(dir)) {
    const g = await loadGate(f);
    // A gate that failed to load reports its PATH as `id`; it has no exported
    // identity, so it contributes nothing rather than a phantom one.
    if (g && !g.__loadError && typeof g.id === 'string') ids.add(g.id);
  }
  return ids;
}

// `onlyId` narrows what is IMPORTED, not just what is returned (see the header).
export async function discoverGates(repoRoot, { onlyId = null } = {}) {
  let builtinFiles = await listMjs(BUILTIN_DIR);
  let operatorFiles = await listMjs(join(repoRoot, '.maddu', 'gates'));
  if (typeof onlyId === 'string' && onlyId) {
    const name = GATE_FILE_ID.test(onlyId) ? `${onlyId}.mjs` : null;
    builtinFiles = builtinFiles.filter((f) => basename(f) === name);
    const named = operatorFiles.filter((f) => basename(f) === name);
    if (named.length || builtinFiles.length) operatorFiles = named;
  }
  const loaded = [];
  for (const f of builtinFiles) loaded.push({ ...(await loadGate(f)), __file: f, __source: 'builtin' });
  // Builtin ids are their file names (every builtin is <id>.mjs), so an
  // operator file that would replace one is known before anything is imported.
  const builtinNames = new Set((await listMjs(BUILTIN_DIR)).map((p) => basename(p, '.mjs')));
  // Pins are read ONCE, before any operator file runs: an earlier operator
  // gate must not be able to re-pin a later override while it is imported.
  const overrides = operatorFiles.length ? await readGateOverrides(repoRoot) : {};
  for (const f of operatorFiles) {
    const name = basename(f, '.mjs');
    const digest = await fileDigest(f);
    if (builtinNames.has(name)) {
      const pin = typeof overrides[name] === 'string' ? overrides[name].trim().toLowerCase() : null;
      if (!digest || pin !== digest) {
        // Never imported: it carries the builtin's id so the duplicate rule
        // (and --gate <id>) reports it, with the digest to pin.
        loaded.push({ id: name, __notImported: true, __digest: digest, __file: f, __source: 'operator' });
        continue;
      }
    }
    if (!digest) { loaded.push({ __loadError: true, id: f, error: new Error('unreadable gate file'), __file: f, __source: 'operator' }); continue; }
    const g = await loadGate(f, `${pathToFileURL(f).href}?sha256=${digest.slice(7)}`);
    if (!g.__loadError && (await fileDigest(f)) !== digest) {
      loaded.push({ __loadError: true, id: f, error: new Error('gate file changed while it was loading'), __file: f, __source: 'operator' });
      continue;
    }
    loaded.push({ ...g, __digest: digest, __file: f, __source: 'operator' });
  }

  const out = [];
  const byId = new Map();
  for (const g of loaded) {
    if (g.__loadError) { out.push(g); continue; }
    if (!byId.has(g.id)) byId.set(g.id, []);
    byId.get(g.id).push(g);
  }
  for (const [id, copies] of byId) {
    if (copies.length === 1 && !copies[0].__notImported) { out.push(copies[0]); continue; }
    if (overrides === null) overrides = await readGateOverrides(repoRoot);
    out.push(await resolveDuplicate(id, copies, overrides));
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

// maddu.json `gates.overrides` — { "<builtin id>": "sha256:<hex>" }. Read from
// the root whose `.maddu/gates/` is being scanned. Unreadable → no overrides.
async function readGateOverrides(repoRoot) {
  try {
    const cfg = JSON.parse(await readFile(join(repoRoot, 'maddu.json'), 'utf8'));
    const o = cfg && cfg.gates && cfg.gates.overrides;
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch { return {}; }
}

async function fileDigest(absPath) {
  try { return 'sha256:' + createHash('sha256').update(await readFile(absPath)).digest('hex'); }
  catch { return null; }
}

// Two or more files export one id. The only accepted pair is a builtin and
// an operator file the operator pinned by digest; anything else is a failing
// entry under that id, so `--gate <id>` and every phase run see it too.
async function resolveDuplicate(id, copies, overrides) {
  const described = [];
  for (const c of copies) described.push({ file: c.__file, source: c.__source, digest: c.__digest || await fileDigest(c.__file) });
  const builtins = copies.filter((c) => c.__source === 'builtin');
  const operators = copies.filter((c) => c.__source === 'operator');
  const pin = typeof overrides[id] === 'string' ? overrides[id].trim().toLowerCase() : null;
  // The override must be named `<id>.mjs`: that is the only operator file a
  // `--gate <id>` run imports, so a full run and a one-gate run agree on it.
  const named = operators.length === 1 && basename(operators[0].__file) === `${id}.mjs`;
  if (builtins.length === 1 && operators.length === 1 && pin && named && !operators[0].__notImported) {
    const opDigest = described.find((d) => d.file === operators[0].__file).digest;
    if (opDigest && pin === opDigest) {
      return { ...operators[0], __overrides: builtins[0].__file };
    }
  }
  const phases = [...new Set(copies.flatMap((c) => gatePhases(c)))];
  // A copy that was never imported has phases nobody knows, so the failure
  // must reach every phase run (Codex R2): it may have declared that phase.
  const unknownPhase = copies.some((c) => c.__notImported);
  let why;
  if (builtins.length === 1 && operators.length === 1) {
    const opDigest = described.find((d) => d.source === 'operator').digest;
    if (!named) why = `an operator gate that replaces a builtin must be named ${id}.mjs and pinned in maddu.json gates.overrides["${id}"]`;
    else if (pin) why = `maddu.json gates.overrides["${id}"] is ${pin}, but the operator file is ${opDigest}`;
    else why = `an operator gate may replace a builtin only when maddu.json gates.overrides["${id}"] pins it: "${opDigest}"`;
  } else if (builtins.length === 0 && operators.length === 1 && operators[0].__notImported) {
    // Named after a builtin this run did not load (a narrowed --gate scan).
    why = `it is named after builtin gate "${id}" and maddu.json gates.overrides["${id}"] does not pin it: "${described[0].digest}"`;
  } else {
    why = 'one id, one gate: rename or remove all but one';
  }
  return {
    __dupError: true,
    __unknownPhase: unknownPhase,
    id,
    severity: 'critical',
    phase: phases,
    copies: described,
    message: `gate id "${id}" is defined by ${copies.length} files (${described.map((d) => `${d.source} ${d.file}`).join(', ')}); ${why}`,
    __file: described[described.length - 1].file,
    __source: 'operator',
  };
}

export async function runGates(repoRoot, opts = {}) {
  // opts.attribution (v1.92.0, earned autonomy): forward-only GATE_RAN
  // enrichment — { actor?, lane?, sliceId? }. Callers that know which session
  // is running the gates (slice-stop does) stamp it so the autonomy scorer can
  // bind gate runs exactly instead of by time window. Absent → legacy shape.
  // opts.roots (gate funnel r4 #2/#3) — an EXPLICIT {workRoot, stateRoot}
  // pair from a caller that already resolved both. Since v1.160.0 it is the
  // ONLY way to get a split pair: the runner no longer pairs `repoRoot` with
  // whatever the cwd resolves to, so a library caller standing in another
  // folder can't have that folder judged and the verdict recorded here.
  // Commands that judge the checkout they stand in resolve the pair
  // themselves (commands/_spine.mjs gateRootsFor).
  // opts.phase (v1.157.0) — run only gates that declare this phase (see the
  // header). opts.ctxExtra — keys a phase caller adds on top of the built
  // context (`plan new` passes { mode, goal, plan }); it can add keys, never
  // replace one the runner set, so a caller can't hand gates a different
  // repoRoot or spine than the one the receipts are written against.
  // opts.spawn (v1.162.0) — the ONE grant that lets a gate start a process on
  // the operator's behalf (today: declared-checks' `cmd` kind). The callers that
  // may run commands pass their own name ('ci', 'doctor', 'done', 'trust',
  // 'check'); everything else, the bridge and every library caller included,
  // passes nothing. It reaches a gate as a SECOND argument built fresh for this
  // call and frozen, never through ctx: ctx can be a caller's reused object
  // (ctxOverride), gets ctxExtra keys, and is shared by every gate in the loop,
  // so a grant kept there could outlive the call that gave it.
  const { onlyId, severity, phase = null, ctxExtra = null, emitEvents = true, ctx: ctxOverride = null, attribution = null, roots: rootsOverride = null, spawn = null } = opts;
  const grant = Object.freeze({ spawn: typeof spawn === 'string' && spawn ? spawn : null });

  // Build the gate execution context. Lazy-load spine/projections/verify
  // (matches commands/_spine.mjs:loadSpineLib resolution).
  const ctx = ctxOverride || (await buildCtx(repoRoot, rootsOverride));
  if (ctxExtra && typeof ctxExtra === 'object') {
    for (const [k, v] of Object.entries(ctxExtra)) if (!(k in ctx)) ctx[k] = v;
  }
  // HYDRATE roots on custom contexts (funnel r9 #1): ctxOverride callers
  // (slice-stop's completion gates) predate the pair. They pass `roots` with
  // it; without either, the equal pair (never the cwd, see opts.roots).
  if (!validRootsPair(ctx.roots)) {
    ctx.roots = validRootsPair(rootsOverride)
      ? { workRoot: rootsOverride.workRoot, stateRoot: rootsOverride.stateRoot }
      : { workRoot: repoRoot, stateRoot: repoRoot };
  }

  // A phase run loads every file: a gate's phases are known only once it is
  // imported, and one that won't load must still fail the phase (v1.157.0).
  const all = await discoverGates(repoRoot, { onlyId: phase ? null : onlyId });
  const gates = all.filter((g) => {
    // A file that failed to load has no declared phase, and it may have been a
    // gate OF this phase: keep it so it fails the phase, rather than letting a
    // syntax error turn a refusal into a pass. Checked before the other
    // filters, which it can't satisfy either (no severity; its id is a path).
    // The same holds for a --gate run (Codex R1 #2): discovery imported only
    // files that could be that gate, so a load error among them is reported.
    // A duplicate id carries the union of its copies' phases, so it is kept
    // by the phase filter below whenever any copy declared this phase.
    if (g.__loadError) return true;
    if (phase && g.__unknownPhase) return true;
    if (onlyId && g.id !== onlyId) return false;
    if (severity && g.severity !== severity) return false;
    if (phase && !gatePhases(g).includes(phase)) return false;
    return true;
  });

  const runs = [];
  let okCount = 0, failCount = 0, warnCount = 0;
  for (const g of gates) {
    const startedAt = Date.now();
    let result;
    if (g.__loadError) {
      result = { ok: false, message: `could not load gate file ${g.id}: ${g.error?.message || g.error}`, evidence: { error: g.error?.stack || String(g.error) } };
    } else if (g.__dupError) {
      result = { ok: false, message: g.message, evidence: { duplicate: g.copies } };
    } else {
      try {
        result = await g.run(ctx, grant);
      } catch (err) {
        result = { ok: false, message: `gate threw: ${err.message}`, evidence: { error: err.stack || String(err) } };
      }
    }
    const durationMs = Date.now() - startedAt;
    const ts = new Date().toISOString();
    const ok = !!result?.ok;
    const message = result?.message || (ok ? 'ok' : 'fail');
    const evidence = result?.evidence ?? null;
    // Gates may explicitly request WARN status via result.status='warn'
    // (e.g. install-integrity for locally-modified-but-present files).
    let status;
    if (result?.status === 'warn') status = 'warn';
    else if (ok) status = 'ok';
    else status = (g.severity === 'warn') ? 'warn' : 'fail';
    if (status === 'ok') okCount++;
    else if (status === 'warn') warnCount++;
    else failCount++;
    runs.push({
      gateId: g.id,
      severity: g.severity,
      description: g.description || '',
      label: g.label || g.id,
      ok,
      status,
      message,
      evidence,
      durationMs,
      ts,
      source: g.__source,
    });
    if (emitEvents) {
      try {
        // The STATE root, like every other receipt (funnel r6 #2): under a
        // split pair the authoritative spine is the one readers consult, and
        // a work-rooted append would leave orient/cockpit showing stale gate
        // results beside a worktree-local record nobody reads.
        await ctx.spine.append(ctx.roots?.stateRoot || repoRoot, {
          type: ctx.spine.EVENT_TYPES.GATE_RAN,
          actor: attribution?.actor || null,
          lane: attribution?.lane || null,
          // Persist the resolved `status` too: the ok/severity pair can't
          // reconstruct an explicit status='warn' (e.g. install-integrity's
          // locally-modified soft pass), so the verdict ledger + projection read
          // it back exactly instead of re-deriving and mislabelling a soft warn
          // as a hard fail.
          data: {
            gateId: g.id, ok, status, severity: g.severity, durationMs, evidence,
            // The CHECKOUT this verdict describes (funnel r7 #1): receipts on
            // a SHARED spine from two checkouts would otherwise collapse in
            // latest-per-gate readouts, letting a worktree's green mask the
            // primary's red. Readers filter by scope; legacy receipts without
            // it stay visible everywhere.
            workRoot: ctx.roots?.workRoot || repoRoot,
            ...(attribution?.sliceId ? { sliceId: attribution.sliceId } : {}),
          },
        });
      } catch {} // gate-run reporting is best-effort
    }
  }

  return {
    runs,
    summary: { ok: okCount, fail: failCount, warn: warnCount, total: runs.length },
  };
}

// A gate's declared phases: a string or an array of strings; anything else is
// no phase at all.
function gatePhases(g) {
  if (typeof g.phase === 'string') return [g.phase];
  if (Array.isArray(g.phase)) return g.phase.filter((p) => typeof p === 'string');
  return [];
}

function validRootsPair(p) {
  return !!(p && typeof p === 'object'
    && typeof p.workRoot === 'string' && p.workRoot
    && typeof p.stateRoot === 'string' && p.stateRoot);
}

async function buildCtx(repoRoot, rootsOverride = null) {
  const paths = await import(pathToFileURL(join(__dirname, 'paths.mjs')).href);
  const spine = await import(pathToFileURL(join(__dirname, 'spine.mjs')).href);
  const projections = await import(pathToFileURL(join(__dirname, 'projections.mjs')).href);
  let verify = null;
  try { verify = await import(pathToFileURL(join(__dirname, 'verify.mjs')).href); } catch {}
  return {
    repoRoot,
    roots: validRootsPair(rootsOverride)
      ? { workRoot: rootsOverride.workRoot, stateRoot: rootsOverride.stateRoot }
      : { workRoot: repoRoot, stateRoot: repoRoot },
    paths,
    spine,
    projections,
    project: (root) => projections.project(root || repoRoot),
    verify,
  };
}

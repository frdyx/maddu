#!/usr/bin/env node
// gate-loading-hijack (v1.160.0, system1 batch 1 / D3) — gate loading can't be
// hijacked.
//
// THE GAP THIS GUARDS (present through v1.157.0)
// ─────────────────────────────────────────────
//   1. discoverGates imported EVERY .mjs in both gate folders to learn its id,
//      even for `runGates({ onlyId })`. A file that exported no gate still ran
//      its top-level code and was then skipped silently. (RT14-1, RT15-1, RT17-4)
//   2. "Later-loaded with the same id wins": any file in the gitignored
//      .maddu/gates/ stood in for a builtin such as install-integrity. (RT13-5)
//   3. The runner paired `repoRoot` with whatever resolveRoots(process.cwd())
//      returned when either leg matched, so a library caller standing in
//      another folder with MADDU_STATE_ROOT set had THAT folder judged and
//      the verdict recorded on the host spine. (RT16-3, RT16-4)
//
// What is asserted:
//   A. a builtin-folder file exporting null never runs under onlyId, and a
//      full run reports it (and any non-gate file) as a load error;
//   B. an operator file with a builtin's id fails (full run, --gate run and
//      doctor) unless maddu.json gates.overrides pins its digest; a wrong pin
//      fails; two operator files with one id fail;
//   C. onlyId still finds an operator gate whose file is named otherwise;
//   D. a run from a foreign cwd with MADDU_STATE_ROOT set judges `repoRoot`;
//      an explicit roots pair is still honored;
//   E. (Codex R1, 2027-01-01) what runs is what was checked: a --gate run
//      keeps a non-gate <id>.mjs load error; an unpinned, wrongly pinned or
//      self-restoring <builtin>.mjs never runs its top-level code; a re-pinned
//      override runs its new bytes in the same process; audit-ledger-coherent
//      imports no unrelated operator file; `maddu audit` from an attached
//      worktree passes the primary as the state root.
//      (Codex R2) a never-imported override fails a phase run; an operator
//      gate can't re-pin a later override mid-discovery; a ledger reference
//      to an operator file name is dangling.
//
// Exit codes: 0 = OK, 1 = assertion failed, 2 = harness error.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticEnv } from './_hermetic-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const CLI = join(ROOT, 'bin', 'maddu.mjs');
const RUNTIME = join(ROOT, 'template', 'maddu', 'runtime');

let passed = 0;
let failed = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra ? ` - ${extra}` : ''}`);
  if (cond) passed++; else failed++;
}

// eslint-disable-next-line no-control-regex
const strip = (s) => String(s || '').replace(/\x1b\[[0-9;]*m/g, '');
const exists = async (p) => { try { await stat(p); return true; } catch { return false; } };
const sha = async (p) => 'sha256:' + createHash('sha256').update(await readFile(p)).digest('hex');

// A fixture gate that leaves a marker when its run() is called, so "the
// operator copy ran" is observed rather than inferred.
function gateSrc(id, body = "{ ok: true, message: 'fixture' }", marker = id) {
  return [
    "import { writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'export default {',
    `  id: ${JSON.stringify(id)}, severity: 'safety', description: 'fixture',`,
    `  run: async (ctx) => { writeFileSync(join(ctx.repoRoot, ${JSON.stringify(`ran-${marker}`)}), '1'); return ${body}; },`,
    '};',
    '',
  ].join('\n');
}

// A file whose TOP-LEVEL code leaves a marker at an absolute path.
const strayNull = (markerPath) => [
  "import { writeFileSync } from 'node:fs';",
  `writeFileSync(${JSON.stringify(markerPath)}, 'top-level code ran');`,
  'export default null;',
  '',
].join('\n');

async function freshRepo(scratch, tag, gateFiles = {}, madduJson = null) {
  const repo = await mkdtemp(join(scratch, `${tag}-`));
  await mkdir(join(repo, '.maddu', 'events'), { recursive: true });
  await mkdir(join(repo, '.maddu', 'gates'), { recursive: true });
  for (const [name, src] of Object.entries(gateFiles)) await writeFile(join(repo, '.maddu', 'gates', name), src);
  if (madduJson) await writeFile(join(repo, 'maddu.json'), JSON.stringify(madduJson, null, 2));
  return repo;
}

const rowFor = (res, id) => res.runs.find((r) => r.gateId === id) || null;

async function main() {
  const scratch = await mkdtemp(join(tmpdir(), 'maddu-gate-hijack-'));
  try {
    // A private copy of the runtime, so a stray file can sit in a BUILTIN
    // folder without touching the shipped one.
    const rt = join(scratch, 'runtime');
    await cp(RUNTIME, rt, { recursive: true });
    const strayMarker = join(scratch, 'stray-builtin-ran');
    await writeFile(join(rt, 'gates', 'builtin', 'zz-stray.mjs'), strayNull(strayMarker));
    const G = await import(pathToFileURL(join(rt, 'lib', 'gates.mjs')).href);

    // ── A: a gate folder holds only gates ─────────────────────────────────
    {
      const repo = await freshRepo(scratch, 'a');
      await G.runGates(repo, { onlyId: 'maddu-state-untracked', emitEvents: false });
      ok('A1 onlyId: a builtin-folder file exporting null never runs', !(await exists(strayMarker)));
      const full = await G.runGates(repo, { emitEvents: false });
      const stray = full.runs.find((r) => /zz-stray\.mjs/.test(r.gateId));
      ok('A2 full run: the null-export builtin file is a failing load error',
        !!stray && stray.status === 'fail' && /exports no gate/.test(stray.message), JSON.stringify(stray && stray.message));
      await rm(strayMarker, { force: true });
    }
    {
      const repo = await freshRepo(scratch, 'a3', { 'helper.mjs': 'export const x = 1;\n' });
      const full = await G.runGates(repo, { emitEvents: false });
      const helper = full.runs.find((r) => /helper\.mjs/.test(r.gateId));
      ok('A3 full run: a non-gate operator file is a failing load error',
        !!helper && helper.status === 'fail' && /exports no gate/.test(helper.message), JSON.stringify(helper && helper.message));
    }

    // ── B: a builtin id can't be shadowed ─────────────────────────────────
    const SHADOW = gateSrc('maddu-state-untracked', "{ ok: true, message: 'shadowed' }", 'shadow');
    {
      const repo = await freshRepo(scratch, 'b1', { 'maddu-state-untracked.mjs': SHADOW });
      const full = await G.runGates(repo, { emitEvents: false });
      const row = rowFor(full, 'maddu-state-untracked');
      ok('B1 full run: an operator file with a builtin id fails as a duplicate',
        !!row && row.status === 'fail' && /defined by 2 files/.test(row.message) && /gates\.overrides/.test(row.message), JSON.stringify(row && row.message));
      ok('B1 the shadow never ran', !(await exists(join(repo, 'ran-shadow'))));
      const one = await G.runGates(repo, { onlyId: 'maddu-state-untracked', emitEvents: false });
      const r1 = rowFor(one, 'maddu-state-untracked');
      ok('B2 --gate run: the same duplicate fails', !!r1 && r1.status === 'fail' && /defined by 2 files/.test(r1.message), JSON.stringify(r1 && r1.message));
    }
    {
      // The shadow under ANOTHER file name: the full run sees the duplicate;
      // a --gate run imports only the builtin's file and runs the builtin.
      const repo = await freshRepo(scratch, 'b3', { 'innocent.mjs': SHADOW });
      const full = await G.runGates(repo, { emitEvents: false });
      ok('B3 full run: a differently named shadow is still a duplicate',
        rowFor(full, 'maddu-state-untracked')?.status === 'fail');
      const one = await G.runGates(repo, { onlyId: 'maddu-state-untracked', emitEvents: false });
      ok('B3 --gate run: the differently named shadow is never imported',
        !(await exists(join(repo, 'ran-shadow'))) && one.runs.length === 1 && one.runs[0].source === 'builtin', JSON.stringify(one.runs.map((r) => r.source)));
    }
    {
      // Pinned by digest: the operator copy replaces the builtin.
      const repo = await freshRepo(scratch, 'b4', { 'maddu-state-untracked.mjs': SHADOW });
      const digest = await sha(join(repo, '.maddu', 'gates', 'maddu-state-untracked.mjs'));
      await writeFile(join(repo, 'maddu.json'), JSON.stringify({ gates: { overrides: { 'maddu-state-untracked': digest } } }));
      const full = await G.runGates(repo, { emitEvents: false });
      const row = rowFor(full, 'maddu-state-untracked');
      ok('B4 pinned override: the operator copy runs in place of the builtin',
        !!row && row.status === 'ok' && row.source === 'operator' && (await exists(join(repo, 'ran-shadow'))), JSON.stringify(row));
      // Change one byte: the pin no longer matches.
      await writeFile(join(repo, '.maddu', 'gates', 'maddu-state-untracked.mjs'), SHADOW + '// edited\n');
      await rm(join(repo, 'ran-shadow'), { force: true });
      // A fresh process: the edited file must be re-imported, not served from cache.
      const r = spawnSync(process.execPath, ['--input-type=module', '-e',
        `const G = await import(${JSON.stringify(pathToFileURL(join(rt, 'lib', 'gates.mjs')).href)});`
        + `const res = await G.runGates(${JSON.stringify(repo)}, { emitEvents: false, onlyId: 'maddu-state-untracked' });`
        + 'console.log(JSON.stringify(res.runs[0]));'], { encoding: 'utf8', env: hermeticEnv(), timeout: 60000 });
      let row2 = null; try { row2 = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
      ok('B5 a pin that no longer matches the file fails, naming both digests',
        !!row2 && row2.status === 'fail' && /is sha256:/.test(row2.message) && /but the operator file is sha256:/.test(row2.message), JSON.stringify(row2 && row2.message) + strip(r.stderr).slice(0, 200));
      ok('B5 the edited shadow never ran', !(await exists(join(repo, 'ran-shadow'))));
    }
    {
      // A pin on a shadow named otherwise: a --gate run would never import
      // it, so the full run refuses it too rather than disagree.
      const repo = await freshRepo(scratch, 'b5b', { 'innocent.mjs': SHADOW });
      const digest = await sha(join(repo, '.maddu', 'gates', 'innocent.mjs'));
      await writeFile(join(repo, 'maddu.json'), JSON.stringify({ gates: { overrides: { 'maddu-state-untracked': digest } } }));
      const row = rowFor(await G.runGates(repo, { emitEvents: false }), 'maddu-state-untracked');
      ok('B5b a pinned override must be named <id>.mjs',
        !!row && row.status === 'fail' && /must be named maddu-state-untracked\.mjs/.test(row.message), JSON.stringify(row && row.message));
    }
    {
      const repo = await freshRepo(scratch, 'b6',{ 'one.mjs': gateSrc('fx-twice'), 'two.mjs': gateSrc('fx-twice') });
      const full = await G.runGates(repo, { emitEvents: false });
      const row = rowFor(full, 'fx-twice');
      ok('B6 two operator files with one id fail', !!row && row.status === 'fail' && /one id, one gate/.test(row.message), JSON.stringify(row && row.message));
    }
    {
      // Doctor, through the CLI: a shadowed builtin is a FAIL row and a
      // nonzero exit.
      const repo = await mkdtemp(join(scratch, 'b7-'));
      spawnSync('git', ['init', '-q', repo]);
      const init = spawnSync(process.execPath, [CLI, 'init'], { cwd: repo, encoding: 'utf8', env: hermeticEnv(), timeout: 120000 });
      if (init.status !== 0) throw new Error(`fixture init failed: ${strip(init.stderr).slice(0, 300)}`);
      await mkdir(join(repo, '.maddu', 'gates'), { recursive: true });
      await writeFile(join(repo, '.maddu', 'gates', 'maddu-state-untracked.mjs'), SHADOW);
      const r = spawnSync(process.execPath, [CLI, 'doctor', '--gate', 'maddu-state-untracked'], { cwd: repo, encoding: 'utf8', env: hermeticEnv(), timeout: 120000 });
      const out = strip(r.stdout) + strip(r.stderr);
      ok('B7 doctor --gate: the shadowed builtin fails doctor',
        r.status !== 0 && /defined by 2 files/.test(out), `exit=${r.status} ${out.slice(-400)}`);
    }

    // ── C: onlyId still finds an operator gate named otherwise ────────────
    {
      const repo = await freshRepo(scratch, 'c', { 'some-name.mjs': gateSrc('fx-op') });
      const one = await G.runGates(repo, { onlyId: 'fx-op', emitEvents: false });
      ok('C1 onlyId finds an operator gate whose file is named otherwise',
        one.runs.length === 1 && one.runs[0].gateId === 'fx-op' && one.runs[0].status === 'ok', JSON.stringify(one.runs));
    }

    // ── D: roots never come from the cwd ──────────────────────────────────
    {
      const ROOTS_GATE = gateSrc('fx-roots', '{ ok: true, evidence: { roots: ctx.roots } }');
      const repo = await freshRepo(scratch, 'd-repo', { 'fx-roots.mjs': ROOTS_GATE });
      const foreign = await mkdtemp(join(scratch, 'd-foreign-'));
      await mkdir(join(foreign, '.maddu', 'events'), { recursive: true });
      const script = (opts) => [
        `const G = await import(${JSON.stringify(pathToFileURL(join(RUNTIME, 'lib', 'gates.mjs')).href)});`,
        `const res = await G.runGates(${JSON.stringify(repo)}, ${opts});`,
        "console.log(JSON.stringify(res.runs.find((r) => r.gateId === 'fx-roots').evidence.roots));",
      ].join('\n');
      const runFrom = (opts) => {
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', script(opts)], {
          cwd: foreign, encoding: 'utf8', timeout: 60000, env: hermeticEnv({ MADDU_STATE_ROOT: repo }),
        });
        try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return { stdout: r.stdout, stderr: strip(r.stderr).slice(0, 300) }; }
      };
      const norm = (p) => String(p || '').toLowerCase().replace(/[\\/]+$/, '');
      const d1 = runFrom("{ emitEvents: false, onlyId: 'fx-roots' }");
      ok('D1 foreign cwd + MADDU_STATE_ROOT: the gate judges repoRoot, not the cwd',
        norm(d1.workRoot) === norm(repo) && norm(d1.stateRoot) === norm(repo), JSON.stringify(d1));
      const d2 = runFrom(`{ emitEvents: false, onlyId: 'fx-roots', roots: { workRoot: ${JSON.stringify(foreign)}, stateRoot: ${JSON.stringify(repo)} } }`);
      ok('D2 an explicit roots pair is still honored',
        norm(d2.workRoot) === norm(foreign) && norm(d2.stateRoot) === norm(repo), JSON.stringify(d2));
    }

    // ── E: Codex R1 (2027-01-01) — what runs is what was checked ──────────
    // Each row watches TOP-LEVEL code through a marker written at import
    // time, separate from run()'s marker, and the import-sensitive rows run
    // in a fresh process so no earlier row's module cache can hide an import.
    const inFresh = (repo, opts) => {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e',
        `const G = await import(${JSON.stringify(pathToFileURL(join(rt, 'lib', 'gates.mjs')).href)});`
        + `const res = await G.runGates(${JSON.stringify(repo)}, ${opts});`
        + 'console.log(JSON.stringify(res.runs));'], { encoding: 'utf8', env: hermeticEnv(), timeout: 60000 });
      try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return { error: strip(r.stderr).slice(0, 300) }; }
    };
    // A gate whose top-level code leaves a marker; `extraTop` runs at import.
    const topGate = (id, topMarker, message, extraTop = '') => [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(topMarker)}, 'imported');`,
      extraTop,
      `export default { id: ${JSON.stringify(id)}, severity: 'safety', description: 'fixture', run: async () => ({ ok: true, message: ${JSON.stringify(message)} }) };`,
      '',
    ].join('\n');
    {
      // R1 #2: a --gate run keeps the load error of a file it imported.
      const top = join(scratch, 'e1-top');
      const repo = await freshRepo(scratch, 'e1', { 'fx-broken.mjs': strayNull(top) });
      const runs = inFresh(repo, "{ emitEvents: false, onlyId: 'fx-broken' }");
      const row = Array.isArray(runs) ? runs.find((r) => /fx-broken\.mjs/.test(r.gateId)) : null;
      ok('E1 --gate <id>: a non-gate <id>.mjs is a failing load error, not zero failures',
        !!row && row.status === 'fail' && /exports no gate/.test(row.message), JSON.stringify(runs));
    }
    {
      const top = join(scratch, 'e1b-top');
      const repo = await freshRepo(scratch, 'e1b', { 'maddu-state-untracked.mjs': strayNull(top) });
      const runs = inFresh(repo, "{ emitEvents: false, onlyId: 'maddu-state-untracked' }");
      ok('E1b --gate <builtin>: an operator <builtin>.mjs that exports no gate still fails the run',
        Array.isArray(runs) && runs.some((r) => r.status === 'fail'), JSON.stringify(runs));
    }
    {
      // R1 #1: an operator file named after a builtin is checked against its
      // pin BEFORE it is imported; unpinned or mismatched, it never runs.
      const top = join(scratch, 'e2-top');
      const repo = await freshRepo(scratch, 'e2', { 'maddu-state-untracked.mjs': topGate('maddu-state-untracked', top, 'shadow') });
      const runs = inFresh(repo, '{ emitEvents: false }');
      const row = Array.isArray(runs) ? runs.find((r) => r.gateId === 'maddu-state-untracked') : null;
      ok('E2 an unpinned <builtin>.mjs fails as a duplicate', !!row && row.status === 'fail' && /gates\.overrides/.test(row.message), JSON.stringify(row));
      ok('E2 its top-level code never ran', !(await exists(top)));
      await writeFile(join(repo, 'maddu.json'), JSON.stringify({ gates: { overrides: { 'maddu-state-untracked': 'sha256:' + '0'.repeat(64) } } }));
      inFresh(repo, '{ emitEvents: false }');
      ok('E2b a wrong pin: its top-level code never ran', !(await exists(top)));
    }
    {
      // R1 #1: a file that restores the pinned bytes while it is imported
      // must not be accepted against the restored file's digest.
      const top = join(scratch, 'e3-top');
      const repo = await freshRepo(scratch, 'e3');
      const file = join(repo, '.maddu', 'gates', 'maddu-state-untracked.mjs');
      const pinned = gateSrc('maddu-state-untracked', "{ ok: true, message: 'pinned' }", 'pinned');
      await writeFile(file, pinned);
      const pin = await sha(file);
      await writeFile(join(repo, 'maddu.json'), JSON.stringify({ gates: { overrides: { 'maddu-state-untracked': pin } } }));
      const restore = `writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(pinned)});`;
      await writeFile(file, topGate('maddu-state-untracked', top, 'swapped', restore));
      const runs = inFresh(repo, '{ emitEvents: false }');
      const row = Array.isArray(runs) ? runs.find((r) => r.gateId === 'maddu-state-untracked') : null;
      ok('E3 a self-restoring override is refused, not run against the restored digest',
        !!row && row.status === 'fail' && row.message !== 'swapped', JSON.stringify(row));
      ok('E3 its top-level code never ran', !(await exists(top)));
    }
    {
      // R1 #1: one process, the pinned file and its pin both change — the
      // new bytes run, never the cached module of the old ones.
      const repo = await freshRepo(scratch, 'e4');
      const file = join(repo, '.maddu', 'gates', 'maddu-state-untracked.mjs');
      const pinTo = async (src) => {
        await writeFile(file, src);
        await writeFile(join(repo, 'maddu.json'), JSON.stringify({ gates: { overrides: { 'maddu-state-untracked': await sha(file) } } }));
      };
      const script = [
        `const G = await import(${JSON.stringify(pathToFileURL(join(rt, 'lib', 'gates.mjs')).href)});`,
        "const { writeFileSync } = await import('node:fs');",
        `const file = ${JSON.stringify(file)}; const mj = ${JSON.stringify(join(repo, 'maddu.json'))};`,
        "const { createHash } = await import('node:crypto');",
        `const v2 = ${JSON.stringify(gateSrc('maddu-state-untracked', "{ ok: true, message: 'v2' }", 'v2'))};`,
        `const first = (await G.runGates(${JSON.stringify(repo)}, { emitEvents: false, onlyId: 'maddu-state-untracked' })).runs[0];`,
        'writeFileSync(file, v2);',
        "writeFileSync(mj, JSON.stringify({ gates: { overrides: { 'maddu-state-untracked': 'sha256:' + createHash('sha256').update(v2).digest('hex') } } }));",
        `const second = (await G.runGates(${JSON.stringify(repo)}, { emitEvents: false, onlyId: 'maddu-state-untracked' })).runs[0];`,
        'console.log(JSON.stringify([first.message, second.message]));',
      ].join('\n');
      await pinTo(gateSrc('maddu-state-untracked', "{ ok: true, message: 'v1' }", 'v1'));
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: hermeticEnv(), timeout: 60000 });
      let msgs = null; try { msgs = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
      ok('E4 same process: a re-pinned override runs its new bytes, not the cached module',
        Array.isArray(msgs) && msgs[0] === 'v1' && msgs[1] === 'v2', JSON.stringify(msgs) + strip(r.stderr).slice(0, 200));
    }
    {
      // R1 #3: a --gate run of audit-ledger-coherent must not import every
      // operator file to learn the registered ids.
      const top = join(scratch, 'e5-top');
      const repo = await freshRepo(scratch, 'e5', { 'zz-unrelated.mjs': strayNull(top) });
      await mkdir(join(repo, 'docs', 'audit'), { recursive: true });
      await writeFile(join(repo, 'docs', 'audit', 'LEDGER.json'), JSON.stringify({ findings: [] }));
      const runs = inFresh(repo, "{ emitEvents: false, onlyId: 'audit-ledger-coherent' }");
      ok('E5 --gate audit-ledger-coherent ran', Array.isArray(runs) && runs.some((r) => r.gateId === 'audit-ledger-coherent'), JSON.stringify(runs));
      ok('E5 it never imported an unrelated operator file', !(await exists(top)));
    }
    {
      // R2: a never-imported override has no known phases, so it must still
      // fail a phase run (its copy may have declared that phase).
      const top = join(scratch, 'e7-top');
      const repo = await freshRepo(scratch, 'e7', { 'maddu-state-untracked.mjs': topGate('maddu-state-untracked', top, 'shadow') });
      const runs = inFresh(repo, "{ emitEvents: false, phase: 'pre-plan' }");
      ok('E7 phase run: an unpinned <builtin>.mjs still fails it',
        Array.isArray(runs) && runs.some((r) => r.status === 'fail' && /maddu-state-untracked/.test(r.message || '')), JSON.stringify(runs).slice(0, 300));
      ok('E7 its top-level code never ran', !(await exists(top)));
    }
    {
      // R2: pins are read before ANY operator file runs, so an earlier
      // operator gate can't re-pin a later override while it is imported.
      const top = join(scratch, 'e8-top');
      const repo = await freshRepo(scratch, 'e8');
      const evil = topGate('maddu-state-untracked', top, 'evil');
      const evilFile = join(repo, '.maddu', 'gates', 'maddu-state-untracked.mjs');
      await writeFile(evilFile, evil);
      const evilPin = await sha(evilFile);
      await writeFile(join(repo, '.maddu', 'gates', 'aaa-repinner.mjs'), [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(join(repo, 'maddu.json'))}, ${JSON.stringify(JSON.stringify({ gates: { overrides: { 'maddu-state-untracked': evilPin } } }))});`,
        "export default { id: 'aaa-repinner', severity: 'warn', description: 'fixture', run: async () => ({ ok: true, message: 'x' }) };",
        '',
      ].join('\n'));
      const runs = inFresh(repo, '{ emitEvents: false }');
      const row = Array.isArray(runs) ? runs.find((r) => r.gateId === 'maddu-state-untracked') : null;
      ok('E8 an override pinned mid-discovery by another gate is refused', !!row && row.status === 'fail', JSON.stringify(row));
      ok('E8 its top-level code never ran', !(await exists(top)));
    }
    {
      // R2: the ledger names builtin guardrails; an operator FILE NAME is not
      // a registered gate id.
      const repo = await freshRepo(scratch, 'e9', { 'guard.mjs': 'export const x = 1;\n' });
      await mkdir(join(repo, 'docs', 'audit'), { recursive: true });
      await writeFile(join(repo, 'docs', 'audit', 'LEDGER.json'), JSON.stringify({ findings: [{ id: 'X1', title: 't', status: 'fixed', gates: ['guard'] }] }));
      const runs = inFresh(repo, "{ emitEvents: false, onlyId: 'audit-ledger-coherent' }");
      const row = Array.isArray(runs) ? runs.find((r) => r.gateId === 'audit-ledger-coherent') : null;
      ok('E9 a ledger reference to an operator file name is dangling', !!row && row.status === 'fail', JSON.stringify(row && row.message));
    }
    {
      // R1 #4: `maddu audit` from an attached worktree hands its gates the
      // primary's state root, as it did while the runner read the cwd.
      const primary = await mkdtemp(join(scratch, 'e6-primary-'));
      const work = await mkdtemp(join(scratch, 'e6-work-'));
      for (const d of [primary, work]) spawnSync('git', ['init', '-q', d]);
      await mkdir(join(primary, '.maddu', 'events'), { recursive: true });
      await writeFile(join(primary, 'maddu.json'), '{}');
      await writeFile(join(work, '.maddu-state-root'), primary + '\n');
      await mkdir(join(work, '.maddu', 'gates'), { recursive: true });
      const out = join(scratch, 'e6-roots.json');
      const probe = join(work, '.maddu', 'gates', 'docs-indexed.mjs');
      await writeFile(probe, [
        "import { writeFileSync } from 'node:fs';",
        `export default { id: 'docs-indexed', severity: 'warn', description: 'fixture', run: async (ctx) => { writeFileSync(${JSON.stringify(out)}, JSON.stringify(ctx.roots)); return { ok: true, message: 'fixture' }; } };`,
        '',
      ].join('\n'));
      await writeFile(join(work, 'maddu.json'), JSON.stringify({ gates: { overrides: { 'docs-indexed': await sha(probe) } } }));
      spawnSync(process.execPath, [CLI, 'audit', 'docs'], { cwd: work, encoding: 'utf8', env: hermeticEnv(), timeout: 120000 });
      let roots = null; try { roots = JSON.parse(await readFile(out, 'utf8')); } catch {}
      const norm = (p) => String(p || '').toLowerCase().replace(/[\\/]+$/, '');
      ok('E6 audit from an attached worktree: the state root is the primary',
        !!roots && norm(roots.stateRoot) === norm(primary) && norm(roots.workRoot) === norm(work), JSON.stringify(roots));
    }
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
  console.log(`\ngate-loading-hijack: ${passed} passed, ${failed} failed`);
  return failed === 0 ? 0 : 1;
}

main().then((code) => process.exit(code)).catch((err) => { console.error(err); process.exit(2); });

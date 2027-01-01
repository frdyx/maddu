#!/usr/bin/env node
// traceability (v1.163.0, corrections-become-checks slice C3) — every
// correction ends with one disposition, and "enforced" means proven.
//
// THE GAP THIS GUARDS (present through v1.162.0)
// ─────────────────────────────────────────────
// A check could name a correction in `sources`, but nothing showed the check
// actually catches the mistake, so nothing could count it as enforced. Stored
// reason text was trusted without re-hashing. Rule facts a correction had
// eliminated stayed searchable and approvable. Nothing warned about
// corrections left open, and `--prose` left no trace in the learn block.
//
// Rows (plan docs/rfc/2027-01-01-c3-traceability-plan.md §Done when):
//   0 surfaces · 1 proof (accepted + every refusal) · 2 currency (stale,
//   re-baseline, uncovered, --replace) · 3 integrity (unverifiable) · 4 gate
//   corrections-dispositioned · 5 learn bullets · 6 evolve --as-check ·
//   7 retired facts · 8 learn check-candidate · 9 flags.
//
// Exit codes: 0 = OK, 1 = assertion failed, 2 = harness error.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { hermeticEnv } from './_hermetic-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const CLI = join(ROOT, 'bin', 'maddu.mjs');
const LIB = join(ROOT, 'template', 'maddu', 'runtime', 'lib');
const GATE_FILE = join(ROOT, 'template', 'maddu', 'runtime', 'gates', 'builtin', 'corrections-dispositioned.mjs');
const NODE = process.execPath;
const lib = (name) => import(pathToFileURL(join(LIB, name)).href);

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra ? ` - ${String(extra).slice(0, 300)}` : ''}`);
  if (cond) passed++; else failed++;
}
const temps = [];
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
const DAY = 24 * 60 * 60 * 1000;

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

async function makeRepo(tag) {
  const repo = await mkdtemp(join(tmpdir(), `maddu-c3-${tag}-`));
  temps.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'fixture\n');
  await writeFile(join(repo, '.gitignore'), '.maddu/\n');
  git(repo, 'add', 'README.md', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'init');
  await mkdir(join(repo, '.maddu', 'events'), { recursive: true });
  await mkdir(join(repo, '.maddu', 'config'), { recursive: true });
  return repo;
}
async function put(repo, rel, content) {
  const p = join(repo, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
}
const writeChecks = (repo, checks) => put(repo, '.maddu/config/checks.json', JSON.stringify({ schemaVersion: 1, checks }, null, 2));

function cli(cwd, args, env = {}) {
  const r = spawnSync(NODE, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120000, env: hermeticEnv(env) });
  if (r.error) throw r.error;
  return { status: r.status, out: stripAnsi((r.stdout || '') + (r.stderr || '')), stdout: r.stdout || '' };
}
function record(repo, text, extra = []) {
  const r = cli(repo, ['correct', text, ...extra]);
  const m = /correction (evt_\S+)/.exec(r.out);
  return m ? m[1] : null;
}
function status(repo) {
  const r = cli(repo, ['correct', 'status', '--json', '--all']);
  try { return JSON.parse(r.stdout); } catch { return null; }
}
const itemOf = (st, id) => st?.items?.find((i) => i.id === id) || null;
// Disposition events for a correction, read from the spine itself (Codex diff
// review R1 #10: a failed status call must not read as "nothing appended").
async function dispEvents(repo, id) {
  const spine = await lib('spine.mjs');
  const evs = await spine.readAll(repo);
  if (!evs.some((e) => e.id === id && e.type === 'OPERATOR_FEEDBACK' && e.data?.kind === 'correction')) throw new Error(`fixture correction ${id} is not on the spine`);
  return evs.filter((e) => e.type === 'OPERATOR_FEEDBACK' && e.data?.kind === 'disposition' && e.data.target === id).length;
}

let gatesLib = null;
async function gate(repo, id, opts = {}) {
  gatesLib ||= await lib('gates.mjs');
  const res = await gatesLib.runGates(repo, { onlyId: id, emitEvents: false, ...opts });
  return res.runs.find((r) => r.gateId === id) || null;
}

async function fact(repo, id, text) {
  const line = JSON.stringify({ v: 1, id, ts: '2026-12-22T17:37:47.094Z', kind: 'rule', text, tags: ['lane:worker-kill'], source: { event: 'evt_src_' + id.slice(-8), lane: 'worker-kill', actor: 'ses_x' } });
  const p = join(repo, '.maddu', 'memory.ndjson');
  let prev = '';
  try { prev = await readFile(p, 'utf8'); } catch {}
  await writeFile(p, prev + line + '\n');
}

async function main() {
  // ── 0 surfaces ─────────────────────────────────────────────────────────
  const corr = await lib('corrections.mjs');
  const dc = await lib('declared-checks.mjs');
  ok('0 corrections: resolveCorrections, readTextVerified, retiredFactIds exported',
    typeof corr.resolveCorrections === 'function' && typeof corr.readTextVerified === 'function' && typeof corr.retiredFactIds === 'function');
  ok('0 corrections: VERDICTS includes check', Array.isArray(corr.VERDICTS) && corr.VERDICTS.includes('check'));
  ok('0 declared-checks: proveCheck, checkState, validateChecks exported',
    typeof dc.proveCheck === 'function' && typeof dc.checkState === 'function' && typeof dc.validateChecks === 'function');
  ok('0 gate corrections-dispositioned exists', existsSync(GATE_FILE));

  // ── 1 proof ────────────────────────────────────────────────────────────
  const repo1 = await makeRepo('1');
  await put(repo1, 'src/a.ts', '// SPDX-License-Identifier: MIT\nexport const a = 1;\n');
  await put(repo1, 'cfg.json', '{"a":1}');
  const c1 = record(repo1, 'no TODO markers in src');
  const c2 = record(repo1, 'every source file carries the SPDX header');
  const c3 = record(repo1, 'cfg.a must stay 1');
  ok('1 fixture corrections recorded', !!c1 && !!c2 && !!c3);
  const base1 = [
    { id: 'no-todo', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', fix: 'Resolve it or open an issue.', sources: [c1], example: { path: 'src/x.ts', text: '// TODO later\n' } },
    { id: 'spdx', kind: 'pattern-present', paths: ['src/**'], pattern: '^// SPDX-License-Identifier:', flags: 'm', fix: 'Add the header.', sources: [c2], example: { path: 'src/y.ts', text: 'export {};\n' } },
    { id: 'cfg-a', kind: 'json-path', file: 'cfg.json', path: 'a', equals: 1, fix: 'Set a back to 1.', sources: [c3], example: { text: '{"a":2}' } },
  ];
  await writeChecks(repo1, base1);
  for (const [cid, chk] of [[c1, 'no-todo'], [c2, 'spdx'], [c3, 'cfg-a']]) {
    const r = cli(repo1, ['correct', 'resolve', cid, '--check', chk]);
    ok(`1 ${chk}: proven on its example → check`, r.status === 0 && itemOf(status(repo1), cid)?.state === 'check', r.out);
  }
  const st1 = status(repo1);
  ok('1 counts.check is 3', st1?.counts?.check === 3, JSON.stringify(st1?.counts));
  const ex = cli(repo1, ['check', 'run', '--id', 'no-todo', '--example']);
  ok('1 check run --example shows the planted violation (read-only)', ex.status === 0 && /violation|fails on its example/i.test(ex.out), ex.out);

  // Refusals: one fresh correction each; nothing appended on refusal.
  async function refused(label, check, setup = null, expect = null) {
    const repo = await makeRepo('1r');
    await put(repo, 'src/a.ts', 'export const a = 1;\n');
    await put(repo, 'cfg.json', '{"a":1}');
    if (setup) await setup(repo);
    const cid = record(repo, `refusal fixture ${label}`);
    if (!cid) throw new Error(`refusal fixture "${label}": no correction recorded`);
    const entry = { ...check, sources: check.sources === undefined ? [cid] : check.sources };
    await writeChecks(repo, [entry]);
    const before = await dispEvents(repo, cid);
    const r = cli(repo, ['correct', 'resolve', cid, '--check', entry.id]);
    const after = await dispEvents(repo, cid);
    ok(`1 refused: ${label}`, r.status === 1 && before === 0 && after === 0 && /is not proven/.test(r.out) && (!expect || expect.test(r.out)), r.out);
  }
  await refused('example that does not violate', { id: 'x1', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', fix: 'f', example: { path: 'src/e.ts', text: 'clean\n' } }, null, /example/i);
  await refused('timeout is not a violation', { id: 'x2', kind: 'pattern-absent', paths: ['src/**'], pattern: '^(a+)+$', timeoutMs: 100, fix: 'f', example: { path: 'src/e.ts', text: 'a'.repeat(40) + '!\n' } }, null, /timeout/i);
  await refused('invalid JSON example', { id: 'x3', kind: 'json-path', file: 'cfg.json', path: 'a', equals: 1, fix: 'f', example: { text: '{nope' } });
  await refused('example path outside paths', { id: 'x4', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', fix: 'f', example: { path: 'lib/e.ts', text: 'TODO\n' } });
  await refused('example path ignored', { id: 'x5', kind: 'pattern-absent', paths: ['src/**'], ignore: ['src/gen/**'], pattern: 'TODO', fix: 'f', example: { path: 'src/gen/e.ts', text: 'TODO\n' } });
  await refused('warn severity', { id: 'x6', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', severity: 'warn', fix: 'f', example: { path: 'src/e.ts', text: 'TODO\n' } }, null, /severity/i);
  await refused('cmd kind', { id: 'x7', kind: 'cmd', run: 'node -e 0', fix: 'f' }, null, /cmd/i);
  await refused('check does not list the correction', { id: 'x8', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', fix: 'f', sources: [], example: { path: 'src/e.ts', text: 'TODO\n' } }, null, /sources/i);
  await refused('real tree matches no files', { id: 'x9', kind: 'pattern-absent', paths: ['nothing/**'], pattern: 'TODO', fix: 'f', example: { path: 'nothing/e.ts', text: 'TODO\n' } }, null, /tests nothing|no files/i);
  await refused('real tree has a skipped file', { id: 'x10', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', fix: 'f', example: { path: 'src/e.ts', text: 'TODO\n' } },
    (repo) => put(repo, 'src/bin.ts', Buffer.from([0, 1, 2, 3, 0])), /not read|not checked|skipped/i);
  await refused('real tree fails now', { id: 'x11', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', fix: 'f', example: { path: 'src/e.ts', text: 'TODO\n' } },
    (repo) => put(repo, 'src/now.ts', '// TODO\n'), /fails now|fails on the real/i);
  await refused('no example', { id: 'x12', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', fix: 'f' }, null, /example/i);

  // ── 1g the proof runs no git (R1 blocker) ──
  {
    const repo = await makeRepo('1g');
    await put(repo, 'src/a.ts', 'export {};\n');
    const gitDir = await mkdtemp(join(tmpdir(), 'maddu-c3-gitdir-'));
    temps.push(gitDir);
    const marker = join(gitDir, 'fsmonitor-ran');
    const cid = record(repo, 'no fsmonitor lines');
    const cfgText = `[core]\n\tfsmonitor = ${JSON.stringify(NODE + ' -e "require(\'fs\').writeFileSync(process.argv[1],\'x\')" ' + marker)}\n`;
    await writeChecks(repo, [{ id: 'no-fsmon', kind: 'pattern-absent', paths: ['**'], ignore: ['.maddu/**'], pattern: 'fsmonitor', fix: 'f', sources: [cid], example: { path: '.git/config', text: cfgText } }]);
    const r = cli(repo, ['correct', 'resolve', cid, '--check', 'no-fsmon'], { GIT_DIR: gitDir });
    const left = await readdir(gitDir);
    ok('1g a planted .git/config and an inherited GIT_DIR touch nothing outside the proof', !existsSync(marker) && left.length === 0, JSON.stringify({ st: r.status, left, out: r.out.slice(0, 200) }));
  }

  // ── 2 currency ─────────────────────────────────────────────────────────
  {
    const entries = JSON.parse(await readFile(join(repo1, '.maddu', 'config', 'checks.json'), 'utf8')).checks;
    entries[0].fix = 'Resolve it, or open an issue and link it.';
    await writeChecks(repo1, entries);
    const s = status(repo1);
    ok('2 editing the entry makes the disposition check-stale, counted open', itemOf(s, c1)?.state === 'check-stale' && s.counts.open >= 1 && s.counts.check === 2, JSON.stringify(s?.counts));
    const g = await gate(repo1, 'corrections-dispositioned');
    ok('2 the gate warns about the stale proof', g?.status === 'warn' && /stale/i.test(g?.message || ''), g?.message);
    const gOld = await gate(repo1, 'corrections-dispositioned', { ctxExtra: { now: Date.now() + 20 * DAY } });
    ok('2 a stale proof open 20 days is in the overdue list (R1 #8)', /open more than 14 days:[^;]*/.test(gOld?.message || '') && (gOld.message.match(/open more than 14 days:[^;]*/) || [''])[0].includes(c1), gOld?.message);
    const rr = cli(repo1, ['correct', 'resolve', c1, '--check', 'no-todo', '--replace']);
    ok('2 --replace re-proves it', rr.status === 0 && itemOf(status(repo1), c1)?.state === 'check', rr.out);
    const again = cli(repo1, ['correct', 'resolve', c1, '--check', 'no-todo']);
    ok('2 without --replace a second disposition is refused', again.status !== 0);
  }
  {
    const repo = await makeRepo('2r');
    await put(repo, 'src/r.ts', 'OLD\nOLD\n');
    const cid = record(repo, 'no new OLD lines');
    await writeChecks(repo, [{ id: 'rt', kind: 'pattern-absent', paths: ['src/**'], pattern: 'OLD', ratchet: true, fix: 'f', sources: [cid], example: { path: 'src/e.ts', text: 'OLD\n' } }]);
    cli(repo, ['check', 'baseline']);
    const r = cli(repo, ['correct', 'resolve', cid, '--check', 'rt']);
    ok('2 a ratcheted check is proven with its baseline', r.status === 0 && itemOf(status(repo), cid)?.state === 'check', r.out);
    await put(repo, 'src/r.ts', 'OLD\n');
    cli(repo, ['check', 'baseline']);
    ok('2 re-baselining that check makes the proof stale', itemOf(status(repo), cid)?.state === 'check-stale');
  }
  {
    await rm(join(repo1, 'src'), { recursive: true, force: true });
    await put(repo1, 'keep.txt', 'x\n');
    const s = status(repo1);
    ok('2 matched files removed → check-uncovered, counted open', itemOf(s, c1)?.state === 'check-uncovered' && itemOf(s, c3)?.state === 'check', JSON.stringify(s?.counts));
  }

  // ── 3 integrity ────────────────────────────────────────────────────────
  {
    const repo = await makeRepo('3');
    await put(repo, 'src/a.ts', 'export {};\n');
    const cid = record(repo, 'integrity fixture');
    await writeChecks(repo, [{ id: 'no-todo', kind: 'pattern-absent', paths: ['src/**'], pattern: 'TODO', fix: 'f', sources: [cid], example: { path: 'src/e.ts', text: 'TODO\n' } }]);
    cli(repo, ['correct', 'resolve', cid, '--check', 'no-todo']);
    const dir = join(repo, '.maddu', 'feedback');
    let proof = null;
    for (const n of await readdir(dir)) { const t = await readFile(join(dir, n), 'utf8').catch(() => ''); if (t.startsWith('check no-todo sha256:')) proof = n; }
    ok('3 the proof text is stored', !!proof);
    await writeFile(join(dir, proof), 'check no-todo sha256:' + '0'.repeat(64));
    const s = status(repo);
    ok('3 altered proof text → unverifiable, counted open', itemOf(s, cid)?.state === 'unverifiable' && s.counts.check === 0, JSON.stringify(itemOf(s, cid)));
    await unlink(join(dir, proof));
    ok('3 deleted proof text → unverifiable', itemOf(status(repo), cid)?.state === 'unverifiable');
    const or = cli(repo, ['orient', '--json']);
    let oj = null; try { oj = JSON.parse(or.stdout); } catch {}
    const oc = oj?.corrections || null;
    ok('3 orient counts it open, like correct status (R1 #3)', oc && oc.open === 1 && oc.check === 0, JSON.stringify(oc) || or.out.slice(0, 200));
    const v = cli(repo, ['correct', 'status', '--verify']);
    ok('3 status --verify reports it', v.status !== 0 && /missing/i.test(v.out), v.out);
  }

  // ── 4 gate corrections-dispositioned ───────────────────────────────────
  {
    const repo = await makeRepo('4');
    const cid = record(repo, 'an old correction');
    const ts = Date.parse(itemOf(status(repo), cid)?.ts || '');
    const at = async (ms) => gate(repo, 'corrections-dispositioned', { ctxExtra: { now: ts + ms } });
    const g1 = await at(13 * DAY + 23 * 60 * 60 * 1000);
    ok('4 13d23h open: no age warning', g1?.status === 'ok', g1?.message);
    const g2 = await at(14 * DAY);
    ok('4 exactly 14d open: no age warning', g2?.status === 'ok', g2?.message);
    const g3 = await at(14 * DAY + 60 * 60 * 1000);
    ok('4 14d1h open: warns and names it', g3?.status === 'warn' && (g3?.message || '').includes(cid), g3?.message);
    await put(repo, '.maddu/config/checks.json', '{ not json');
    const g4 = await at(20 * DAY);
    ok('4 invalid checks.json: still warns about age, and about the file', g4?.status === 'warn' && (g4?.message || '').includes(cid) && /invalid/i.test(g4?.message || ''), g4?.message);
    await writeChecks(repo, [{ id: 'dangling', kind: 'pattern-absent', paths: ['src/**'], pattern: 'X', fix: 'f', sources: ['evt_20260101000000_nope00'] }]);
    const g5 = await gate(repo, 'corrections-dispositioned');
    ok('4 a sources id naming no correction warns', g5?.status === 'warn' && /evt_20260101000000_nope00/.test(g5?.message || ''), g5?.message);
    const wt = await mkdtemp(join(tmpdir(), 'maddu-c3-4wt-'));
    temps.push(wt);
    await mkdir(join(wt, '.maddu', 'config'), { recursive: true });
    await writeChecks(wt, [{ id: 'wt-dangling', kind: 'pattern-absent', paths: ['src/**'], pattern: 'X', fix: 'f', sources: ['evt_20260101000000_wtonly'] }]);
    const g6 = await gate(repo, 'corrections-dispositioned', { roots: { workRoot: wt, stateRoot: repo } });
    ok('4 divergent roots: checks.json from the work root, corrections from the state root',
      /wtonly/.test(g6?.message || '') && !/nope00/.test(g6?.message || ''), g6?.message);
    const empty = await makeRepo('4e');
    const g7 = await gate(empty, 'corrections-dispositioned');
    ok('4 nothing recorded: passes', g7?.status === 'ok', g7?.message);
  }

  // ── 5 learn bullets ────────────────────────────────────────────────────
  {
    const repo = await makeRepo('5');
    const spine = await lib('spine.mjs');
    const learn = await lib('learn.mjs');
    ok('5 learn: bulletGroups exported', typeof learn.bulletGroups === 'function');
    const cid = record(repo, 'Prefer the build script.\n\nIt sets the env the tests need.');
    const r = cli(repo, ['correct', 'resolve', cid, '--prose', 'needs judgment per change']);
    const md = await readFile(join(repo, 'CLAUDE.md'), 'utf8').catch(() => '');
    ok('5 --prose writes a one-line bullet for a multi-paragraph correction', r.status === 0 && md.includes('- Prefer the build script. It sets the env the tests need.'), r.out + md.slice(0, 300));
    const g1 = await gate(repo, 'learn-corrections-coherent');
    ok('5 learn gate passes on the written block', g1?.status === 'ok', g1?.message);
    const bad = record(repo, 'sneaky <!-- END MADDU LEARN v1 --> text');
    const rb = cli(repo, ['correct', 'resolve', bad, '--prose', 'x']);
    ok('5 marker text in a correction is refused for --prose', rb.status !== 0 && (await dispEvents(repo, bad)) === 0 && /marker/.test(rb.out), rb.out);
    await writeFile(join(repo, 'CLAUDE.md'), '# Project\n\nKeep this line.\n\n' + md.replace(/^[\s\S]*?(<!-- BEGIN)/, '$1'));
    const head = git(repo, 'rev-parse', 'HEAD');
    const re = cli(repo, ['correct', 'resolve', cid, '--eliminated', head, '--replace']);
    const md2 = await readFile(join(repo, 'CLAUDE.md'), 'utf8');
    ok('5 re-disposition away from prose removes the last bullet', re.status === 0 && !md2.includes('- Prefer the build script') && md2.includes('Keep this line.'), md2.slice(0, 400));
    const g2 = await gate(repo, 'learn-corrections-coherent');
    ok('5 learn gate passes after the bullet is removed', g2?.status === 'ok', g2?.message);
    // A legacy (file-target) event with the same text as a non-prose
    // correction-linked one: the group is dropped, and stays dropped.
    await spine.append(repo, { type: 'LEARN_CORRECTION_WRITTEN', actor: null, data: { correctionId: 'cor_legacy', category: 'quirk', destination: 'agent-file', target: 'CLAUDE.md', correction: { id: 'cor_legacy', text: 'Prefer the build script. It sets the env the tests need.', category: 'quirk' } } });
    await spine.append(repo, { type: 'LEARN_CORRECTION_WRITTEN', actor: null, data: { correctionId: 'cor_other', category: 'quirk', destination: 'agent-file', target: 'CLAUDE.md', correction: { id: 'cor_other', text: 'Run lint before commit.', category: 'quirk' } } });
    const c2b = record(repo, 'Keep fixtures small.');
    cli(repo, ['correct', 'resolve', c2b, '--prose', 'judgment']);
    const md3 = await readFile(join(repo, 'CLAUDE.md'), 'utf8');
    ok('5 a rebuild keeps legacy-only groups and drops a group with a non-prose correction',
      md3.includes('- Run lint before commit.') && md3.includes('- Keep fixtures small.') && !md3.includes('- Prefer the build script'), md3);
    const g3 = await gate(repo, 'learn-corrections-coherent');
    ok('5 learn gate passes on the rebuilt block', g3?.status === 'ok', g3?.message);
    // Hand-adding the dropped text back: the gate fails (its group is not kept).
    await writeFile(join(repo, 'CLAUDE.md'), md3.replace('- Run lint before commit.', '- Run lint before commit.\n- Prefer the build script. It sets the env the tests need.'));
    const g4 = await gate(repo, 'learn-corrections-coherent');
    ok('5 a bullet whose group is dropped fails the gate', g4?.status === 'fail', g4?.message);
    // Fabricated correction target.
    await spine.append(repo, { type: 'LEARN_CORRECTION_WRITTEN', actor: null, data: { correctionId: 'cor_fake', category: 'quirk', destination: 'agent-file', target: 'evt_20260101000000_fake00', correction: { id: 'cor_fake', text: 'Fabricated line.', category: 'quirk' } } });
    await writeFile(join(repo, 'CLAUDE.md'), md3.replace('- Run lint before commit.', '- Run lint before commit.\n- Fabricated line.'));
    const g5 = await gate(repo, 'learn-corrections-coherent');
    ok('5 a target shaped like an event id that is not a correction fails', g5?.status === 'fail', g5?.message);
    const learnSrc = await readFile(join(ROOT, 'commands', 'learn.mjs'), 'utf8');
    const evolveSrc = await readFile(join(ROOT, 'commands', 'evolve.mjs'), 'utf8');
    const code = (src) => src.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const lc = code(learnSrc), ec = code(evolveSrc);
    const cc = code(await readFile(join(ROOT, 'commands', 'correct.mjs'), 'utf8'));
    const lockedCalls = (src) => (src.match(/rebuildAgentBlockLocked\(/g) || []).length;
    // federation adopt has no runnable fixture here: it is held to the same
    // single call by source (learn run, evolve and correct are run for real in 5w).
    ok('5 every block writer (learn run, federation, evolve, correct) goes through rebuildAgentBlockLocked',
      lockedCalls(lc) === 2 && lockedCalls(ec) === 1 && lockedCalls(cc) === 1
      && !/writeAgentFileBlock\(|rebuildAgentBlock\(/.test(lc + ec + cc), JSON.stringify([lockedCalls(lc), lockedCalls(ec), lockedCalls(cc)]));
  }

  // ── 5w every writer, run for real, on a disqualified text (R1 #5, #9) ──
  {
    const repo = await makeRepo('5w');
    const spine = await lib('spine.mjs');
    const X = 'Use the wrapper script.';
    const cid = record(repo, X);
    cli(repo, ['correct', 'resolve', cid, '--prose', 'judgment']);
    const head = git(repo, 'rev-parse', 'HEAD');
    cli(repo, ['correct', 'resolve', cid, '--eliminated', head, '--replace']);
    const linkedId = 'cor_c_' + createHash('sha256').update(cid).digest('hex').slice(0, 12);
    // a newer event on the SAME id with other text, and a legacy duplicate of X
    await spine.append(repo, { type: 'LEARN_CORRECTION_WRITTEN', actor: null, data: { correctionId: linkedId, category: 'quirk', destination: 'agent-file', target: 'CLAUDE.md', correction: { id: linkedId, text: 'Keep the wrapper fast.', category: 'quirk' } } });
    await spine.append(repo, { type: 'LEARN_CORRECTION_WRITTEN', actor: null, data: { correctionId: 'cor_dup', category: 'quirk', destination: 'agent-file', target: 'CLAUDE.md', correction: { id: 'cor_dup', text: X, category: 'quirk' } } });
    const blockOk = async (label) => {
      const md = await readFile(join(repo, 'CLAUDE.md'), 'utf8').catch(() => '');
      const g = await gate(repo, 'learn-corrections-coherent');
      ok(`5w ${label}: the disqualified text stays out and the gate passes`, md.includes('MADDU LEARN') && !md.includes('- ' + X) && g?.status === 'ok', (g?.message || '') + ' | ' + md.slice(0, 300));
    };
    // writer 1: evolve adopt --to agent-file
    for (const sid of ['ses_1', 'ses_2']) await spine.append(repo, { type: 'SESSION_AUTO_REGISTERED', actor: sid, data: { sessionId: sid, label: sid, role: 'implementer', source: 'cli' } });
    for (let i = 0; i < 3; i++) {
      const sid = i % 2 === 0 ? 'ses_1' : 'ses_2';
      await spine.append(repo, { type: 'TOOL_REFUSED', actor: sid, data: { tool: 'lint', argv: ['y'], reason: 'allowlist', detail: 'no' } });
      await spine.append(repo, { type: 'TOOL_COMPLETED', actor: sid, data: { tool: 'lint', argv: ['y', '--fix'], exitCode: 0, durationMs: 2 } });
    }
    const plan = JSON.parse(cli(repo, ['evolve', 'plan', '--json']).stdout || '{}');
    const trec = (plan.recommendations || []).find((r) => r.detector === 'tool-correction');
    const ev = trec ? cli(repo, ['evolve', 'adopt', trec.recId, '--to', 'agent-file']) : { status: -1, out: 'no rec' };
    ok('5w evolve --to agent-file ran', ev.status === 0, ev.out);
    await blockOk('after evolve');
    // writer 2: learn run with an agent-file judge
    await mkdir(join(repo, '.maddu', 'runtimes'), { recursive: true });
    const judge = join(repo, 'judge-af.mjs');
    await writeFile(judge, [
      'const p = process.argv[2] || "";',
      'const m = p.match(/<CANDIDATES>\\s*([\\s\\S]*?)\\s*<\\/CANDIDATES>/);',
      'let c = []; try { c = JSON.parse(m[1]); } catch {}',
      'process.stdout.write(JSON.stringify(c.slice(0, 1).map((x) => ({ id: x.id, verdict: "accept", destination: "agent-file", category: x.category, text: "prefer " + x.success }))));',
    ].join('\n'));
    await writeFile(join(repo, '.maddu', 'runtimes', 'afjudge.json'), JSON.stringify({ schemaVersion: 1, name: 'afjudge', binary: NODE, learnArgs: [judge, '${prompt}'], authProvider: 'afjudge' }));
    const lr = cli(repo, ['learn', 'run', '--runtime', 'afjudge', '--no-auth-check', '--root', join(HERE, 'fixtures', 'transcripts')]);
    ok('5w learn run ran', lr.status === 0, lr.out);
    await blockOk('after learn run');
    // writer 3: correct resolve --prose on another correction
    const other = record(repo, 'Keep commits small.');
    const pr = cli(repo, ['correct', 'resolve', other, '--prose', 'judgment']);
    ok('5w correct --prose ran', pr.status === 0, pr.out);
    await blockOk('after correct --prose');
    const learn = await lib('learn.mjs');
    const all = await spine.readAll(repo);
    const eff = await learn.linkedEffective(all, repo);
    const w = learn.bulletGroups(all, eff).kept.map((k) => k.text);
    const g = learn.bulletGroups(all, eff, { allEvents: true }).kept.map((k) => k.text);
    ok('5w writer selection ⊆ gate selection, and X in neither', w.every((t) => g.includes(t)) && !w.includes(X) && !g.includes(X) && w.includes('Keep the wrapper fast.'), JSON.stringify({ w, g }));
  }

  // ── 6 evolve adopt --as-check ──────────────────────────────────────────
  {
    const repo = await makeRepo('6');
    const spine = await lib('spine.mjs');
    for (const s of ['ses_1', 'ses_2']) await spine.append(repo, { type: 'SESSION_AUTO_REGISTERED', actor: s, data: { sessionId: s, label: s, role: 'implementer', source: 'cli' } });
    for (let i = 0; i < 3; i++) {
      const sid = i % 2 === 0 ? 'ses_1' : 'ses_2';
      await spine.append(repo, { type: 'GATE_RAN', actor: sid, data: { gateId: 'flappy', ok: false, severity: 'warn', durationMs: 1, status: 'fail' } });
      await spine.append(repo, { type: 'GATE_RAN', actor: sid, data: { gateId: 'flappy', ok: true, severity: 'warn', durationMs: 1, status: 'pass' } });
    }
    const plan = JSON.parse(cli(repo, ['evolve', 'plan', '--json']).stdout || '{}');
    const rec = (plan.recommendations || []).find((r) => r.detector === 'gate-flap');
    ok('6 fixture recommendation derivable', !!rec);
    await put(repo, 'src/a.ts', 'export {};\n');
    const badArgs = ['evolve', 'adopt', rec.recId, '--as-check', '--check-id', 'no-flap', '--kind', 'pattern-absent', '--pattern', '(', '--paths', 'src/**', '--fix', 'f'];
    const before = (await spine.readAll(repo)).length;
    const b = cli(repo, badArgs);
    ok('6 invalid pattern: nothing written, no event', b.status !== 0 && !existsSync(join(repo, '.maddu', 'config', 'checks.json')) && (await spine.readAll(repo)).length === before, b.out);
    const args = ['evolve', 'adopt', rec.recId, '--as-check', '--check-id', 'no-flap', '--kind', 'pattern-absent', '--pattern', 'FLAP', '--paths', 'src/**', '--fix', 'Run the check first.', '--example-path', 'src/e.ts', '--example-text', 'FLAP\n'];
    const crash = cli(repo, args, { __MADDU_TEST_CRASH_AFTER_APPEND__: '1' });
    const s1 = status(repo);
    const opened = (s1?.items || []).filter((i) => (i.tags || []).includes('evolve'));
    ok('6 crash after the append: correction open, no entry yet', opened.length === 1 && !existsSync(join(repo, '.maddu', 'config', 'checks.json')), crash.out);
    const a = cli(repo, args);
    const cfg = JSON.parse(await readFile(join(repo, '.maddu', 'config', 'checks.json'), 'utf8').catch(() => '{}'));
    const entry = (cfg.checks || []).find((c) => c.id === 'no-flap');
    const s2 = status(repo);
    ok('6 re-run writes the entry reusing the same correction', a.status === 0 && entry && entry.sources?.[0] === opened[0]?.id && (s2.items || []).filter((i) => (i.tags || []).includes('evolve')).length === 1, JSON.stringify({ st: a.status, src: entry?.sources, op: opened[0]?.id, n: (s2?.items || []).length }));
    ok('6 the correction shows as declared, not enforced', (itemOf(s2, opened[0]?.id)?.declaredBy || []).includes('no-flap') && itemOf(s2, opened[0]?.id)?.state === 'open');
    const cfg3 = await readFile(join(repo, '.maddu', 'config', 'checks.json'), 'utf8');
    const fbCount = async () => (await spine.readAll(repo)).filter((e) => e.type === 'OPERATOR_FEEDBACK' && e.data?.kind === 'correction').length;
    for (let i = 0; i < 3; i++) {
      const sid = i % 2 === 0 ? 'ses_1' : 'ses_2';
      await spine.append(repo, { type: 'GATE_RAN', actor: sid, data: { gateId: 'flappy-two', ok: false, severity: 'warn', durationMs: 1, status: 'fail' } });
      await spine.append(repo, { type: 'GATE_RAN', actor: sid, data: { gateId: 'flappy-two', ok: true, severity: 'warn', durationMs: 1, status: 'pass' } });
    }
    const rec2 = (JSON.parse(cli(repo, ['evolve', 'plan', '--json']).stdout || '{}').recommendations || []).find((r) => r.detector === 'gate-flap' && r.recId !== rec.recId);
    if (!rec2) throw new Error('second gate-flap recommendation not derived');
    const c0 = await fbCount();
    const other = cli(repo, ['evolve', 'adopt', rec2.recId, '--as-check', '--check-id', 'no-flap', '--kind', 'pattern-absent', '--pattern', 'X', '--paths', 'src/**', '--fix', 'g', '--example-path', 'src/e.ts', '--example-text', 'X']);
    ok('6 adopting into an occupied id with another adoption appends no correction (R1 #6)', other.status !== 0 && (await fbCount()) === c0, other.out);
    const again = cli(repo, args);
    ok('6 a third run reports already adopted and writes nothing', again.status === 0 && /already adopted/i.test(again.out) && (await fbCount()) === c0 && (await readFile(join(repo, '.maddu', 'config', 'checks.json'), 'utf8')) === cfg3, again.out);
  }

  // ── 7 retired facts ────────────────────────────────────────────────────
  {
    const repo = await makeRepo('7');
    const hindsight = await lib('hindsight.mjs');
    const search = await lib('search.mjs');
    const F = 'mem_20261222173747_397e39_rule_ab7f39be';
    const G = 'mem_20261222172506_70d19e_rule_07997e88';
    const H = 'mem_20261222180000_aaaaaa_rule_0badc0de';
    await fact(repo, F, 'never signal on a stale listing');
    await fact(repo, G, 'never signal a bare pid from the spine, match its launch record first');
    await fact(repo, H, 'never signal twice');
    for (const id of [F, G, H]) cli(repo, ['memory', 'approve', id]);
    const recallIds = () => (JSON.parse(cli(repo, ['memory', 'recall', '--json']).stdout || '{}').items || []).map((i) => i.id);
    const searchIds = async () => (await hindsight.searchMemory(repo, 'signal')).map((f) => f.id);
    const xIds = async () => (await search.search(repo, 'signal', { kinds: ['memory'] })).results?.map((r) => r.id) || [];
    const trustIds = async () => (await hindsight.factsWithTrust(repo)).map((f) => f.id);
    ok('7 precondition: the facts are approved, recalled and found', recallIds().includes(F) && (await searchIds()).includes(F) && (await trustIds()).includes(F), JSON.stringify(recallIds()));
    const xs0 = await xIds();
    ok('7 precondition: cross-corpus search finds it', xs0.includes(F), JSON.stringify(xs0));

    const cF = record(repo, 'the stale-listing rule is now enforced in code', ['--target', F]);
    ok('7 --target accepts a memory fact id', !!cF);
    const head = git(repo, 'rev-parse', 'HEAD');
    cli(repo, ['correct', 'resolve', cF, '--eliminated', head]);
    ok('7 eliminated: gone from recall', !recallIds().includes(F), JSON.stringify(recallIds()));
    ok('7 eliminated: gone from memory search and factsWithTrust', !(await searchIds()).includes(F) && !(await trustIds()).includes(F));
    ok('7 eliminated: gone from cross-corpus search', !(await xIds()).includes(F));
    const inc = await hindsight.searchMemory(repo, 'signal', { includeRetired: true });
    ok('7 includeRetired shows it, labelled', inc.some((f) => f.id === F && f.retired === true));
    const ms = cli(repo, ['memory', 'search', 'signal', '--include-retired']);
    ok('7 memory search --include-retired shows it', ms.status === 0 && ms.out.includes(F), ms.out);
    const ap = cli(repo, ['memory', 'approve', F]);
    const apf = cli(repo, ['memory', 'approve', F, '--force']);
    ok('7 approve is refused, with and without --force, naming the correction', ap.status !== 0 && apf.status !== 0 && ap.out.includes(cF) && apf.out.includes(cF), ap.out + apf.out);
    cli(repo, ['correct', 'resolve', cF, '--prose', 'needs judgment after all', '--replace']);
    ok('7 re-disposition to prose restores it', recallIds().includes(F) && (await searchIds()).includes(F));

    // check branch
    await put(repo, 'src/a.ts', 'export {};\n');
    const cG = record(repo, 'bare pid signals are checked', ['--target', G]);
    await writeChecks(repo, [{ id: 'no-bare-kill', kind: 'pattern-absent', paths: ['src/**'], pattern: 'process\\.kill\\(pid\\)', fix: 'Match the launch record first.', sources: [cG], example: { path: 'src/e.ts', text: 'process.kill(pid)\n' } }]);
    const rp = cli(repo, ['correct', 'resolve', cG, '--check', 'no-bare-kill']);
    ok('7 proven check: retired', rp.status === 0 && !recallIds().includes(G), rp.out);
    const bareWork = await mkdtemp(join(tmpdir(), 'maddu-c3-7wt-'));
    temps.push(bareWork);
    ok('7 a work root without that check does not retire it (R1 #2)',
      (await hindsight.factsWithTrust(repo, { workRoot: bareWork })).some((f) => f.id === G)
      && (await hindsight.searchMemory(repo, 'signal', { workRoot: bareWork })).some((f) => f.id === G)
      && (await search.search(repo, 'signal', { kinds: ['memory'], workRoot: bareWork })).results.some((r) => r.id === G));
    const cfgPath = join(repo, '.maddu', 'config', 'checks.json');
    const cfg = JSON.parse(await readFile(cfgPath, 'utf8'));
    cfg.checks[0].fix = 'changed';
    await writeFile(cfgPath, JSON.stringify(cfg));
    ok('7 edited check: restored', recallIds().includes(G));
    await writeFile(cfgPath, '{ broken');
    ok('7 invalid checks.json: restored', recallIds().includes(G));
    await unlink(cfgPath);
    ok('7 check deleted: restored', recallIds().includes(G));

    // two corrections on one fact
    const h1 = record(repo, 'twice rule A', ['--target', H]);
    const h2 = record(repo, 'twice rule B', ['--target', H]);
    cli(repo, ['correct', 'resolve', h1, '--eliminated', head]);
    ok('7 two corrections, one eliminated: retired', !recallIds().includes(H));
    cli(repo, ['correct', 'resolve', h1, '--rejected', 'wrong', '--replace']);
    ok('7 neither eliminated nor proven: restored', recallIds().includes(H));
    cli(repo, ['correct', 'resolve', h2, '--eliminated', head]);
    ok('7 the other one eliminated: retired again', !recallIds().includes(H));

    const bad = cli(repo, ['correct', 'x', '--target', 'mem_20990101000000_ffffff_rule_deadbeef']);
    ok('7 --target with an unknown memory id is refused', bad.status !== 0, bad.out);
  }

  // ── 8 learn check-candidate ────────────────────────────────────────────
  {
    const learn = await lib('learn.mjs');
    const p = learn.buildJudgePrompt({ candidates: [] });
    ok('8 judge prompt offers check-candidate', /check-candidate/.test(p));
    const js = learn.parseJudgments('[{"id":"c1","verdict":"accept","destination":"check-candidate","category":"command","text":"run npm test before commit"}]');
    ok('8 parseJudgments accepts check-candidate', js.length === 1 && js[0].destination === 'check-candidate');
    ok('8 candidate tag helper is stable and valid', typeof learn.candidateTag === 'function' && learn.candidateTag('c1') === learn.candidateTag('c1') && corr.TAG_RE.test(learn.candidateTag('c1')));
    // A real `learn run` with a fake judge routing every candidate to
    // check-candidate: correction opened, tagged, marked machine; a replay
    // opens nothing new; no prose, no memory.
    const repo = await makeRepo('8');
    await mkdir(join(repo, '.maddu', 'runtimes'), { recursive: true });
    const judge = join(repo, 'judge.mjs');
    await writeFile(judge, [
      'const p = process.argv[2] || "";',
      'const m = p.match(/<CANDIDATES>\\s*([\\s\\S]*?)\\s*<\\/CANDIDATES>/);',
      'let c = []; try { c = JSON.parse(m[1]); } catch {}',
      'process.stdout.write(JSON.stringify(c.map((x) => ({ id: x.id, verdict: "accept", destination: "check-candidate", category: x.category, text: "always " + x.success }))));',
    ].join('\n'));
    await writeFile(join(repo, '.maddu', 'runtimes', 'fakejudge.json'), JSON.stringify({ schemaVersion: 1, name: 'fakejudge', binary: NODE, learnArgs: [judge, '${prompt}'], authProvider: 'fakejudge' }));
    const fixtures = join(HERE, 'fixtures', 'transcripts');
    const run1 = cli(repo, ['learn', 'run', '--runtime', 'fakejudge', '--no-auth-check', '--root', fixtures]);
    const s1 = status(repo);
    const cands = (s1?.items || []).filter((i) => (i.tags || []).includes('check-candidate'));
    ok('8 learn run opens check-candidate corrections, tagged and marked machine', run1.status === 0 && cands.length >= 1 && cands.every((i) => i.fromLearn && i.tags.includes('learn') && i.tags.some((t) => t.startsWith('cand-'))), run1.out);
    ok('8 nothing is written as prose or memory', !existsSync(join(repo, 'CLAUDE.md')) && !existsSync(join(repo, '.maddu', 'memory.ndjson')));
    const run2 = cli(repo, ['learn', 'run', '--runtime', 'fakejudge', '--no-auth-check', '--root', fixtures]);
    const again = (status(repo)?.items || []).filter((i) => (i.tags || []).includes('check-candidate'));
    ok('8 a replayed judgment opens no second correction', run2.status === 0 && again.length === cands.length, run2.out);
  }

  // ── 9 flags ────────────────────────────────────────────────────────────
  {
    const repo = await makeRepo('9');
    const guard = /unknown flag|not allowed|unrecognized/i;
    for (const args of [
      ['correct', 'resolve', 'evt_20260101000000_abcdef', '--check', 'x'],
      ['check', 'run', '--id', 'x', '--example'],
      ['memory', 'search', 'q', '--include-retired'],
      ['search', 'q', '--include-retired'],
    ]) {
      const r = cli(repo, args);
      ok(`9 flag guard accepts: ${args.slice(0, 2).join(' ')} ${args.find((a) => a.startsWith('--'))}`, !guard.test(r.out), r.out);
    }
  }
}

main()
  .catch((err) => { console.error('traceability: harness error', err); failed++; process.exitCode = 2; })
  .finally(async () => {
    for (const t of temps) await rm(t, { recursive: true, force: true }).catch(() => {});
    console.log(`traceability: ${passed} passed, ${failed} failed`);
    if (failed && !process.exitCode) process.exitCode = 1;
  });

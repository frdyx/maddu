#!/usr/bin/env node
// declared-checks (v1.162.0, corrections-become-checks slice C2) — a
// correction can end in something that RUNS.
//
// THE GAP THIS GUARDS (present through v1.161.0)
// ─────────────────────────────────────────────
// A correction could be recorded (v1.161.0) but the only place to put the
// lesson was prose: nothing turned "don't do X" into a check that fails when
// X comes back. `.maddu/config/checks.json` holds checks as data; the builtin
// `declared-checks` gate runs them and puts each check's `fix` line in its
// failure message. A ratchet lets a check land before the cleanup. A `cmd`
// check spawns only when the runner explicitly grants it (a frozen second
// argument to the gate, never a context field), so no library caller, reused
// context or bridge GET can start one.
//
// Rows (plan docs/rfc/2027-01-01-c2-declared-checks-plan.md §Tests):
//   1 pattern-absent · 2 pattern-present (+CRLF) · 3 json-path · 4 cmd granted ·
//   5 cmd authority · 6 ratchet counts · 7/7b/7c matched-vs-evaluated, size
//   limits, paths · 8 validation · 9 severity · 10 gitignored · 11 worktree ·
//   12 regex time bound · 13 real dispatch · 14 corrections view · 15 tracking ·
//   16 bridge GET (regression) · 17 audit set (regression).
//
// Exit codes: 0 = OK, 1 = assertion failed, 2 = harness error.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticEnv } from './_hermetic-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const CLI = join(ROOT, 'bin', 'maddu.mjs');
const LIB = join(ROOT, 'template', 'maddu', 'runtime', 'lib');
const GATES_URL = pathToFileURL(join(LIB, 'gates.mjs')).href;
const DC_PATH = join(LIB, 'declared-checks.mjs');
const NODE = process.execPath;
const IS_WIN = process.platform === 'win32';

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra ? ` - ${extra}` : ''}`);
  if (cond) passed++; else failed++;
}
function note(msg) { console.log(`  [NOTE] ${msg}`); }

const temps = [];
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

async function makeRepo(tag = 'c2', gitignore = '.maddu/\nignored/\n') {
  const repo = await mkdtemp(join(tmpdir(), `maddu-${tag}-`));
  temps.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'fixture\n');
  await writeFile(join(repo, '.gitignore'), gitignore);
  git(repo, 'add', 'README.md', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'init');
  await mkdir(join(repo, '.maddu', 'events'), { recursive: true });
  await mkdir(join(repo, '.maddu', 'config'), { recursive: true });
  // Marker-writing and exit-code scripts for cmd checks (no shell quoting).
  await writeFile(join(repo, 'mk.cjs'), "require('fs').writeFileSync(process.argv[2], 'x');\n");
  await writeFile(join(repo, 'exit.cjs'), 'process.exit(Number(process.argv[2]) || 0);\n');
  return repo;
}

async function put(repo, rel, content) {
  const p = join(repo, rel);
  await mkdir(dirname(p), { recursive: true });
  await writeFile(p, content);
}

const writeChecks = (repo, checks, extra = {}) => put(repo, '.maddu/config/checks.json', JSON.stringify({ schemaVersion: 1, checks, ...extra }, null, 2));
const mkCmd = (marker) => `"${NODE}" mk.cjs ${marker}`;
const exitCmd = (code) => `"${NODE}" exit.cjs ${code}`;

function cli(cwd, args, env = {}) {
  const r = spawnSync(NODE, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120000, env: hermeticEnv(env) });
  if (r.error) throw r.error;
  return { status: r.status, out: stripAnsi((r.stdout || '') + (r.stderr || '')), stdout: r.stdout || '' };
}

function cliAsync(cwd, args, env = {}) {
  return new Promise((res) => {
    const p = spawn(NODE, [CLI, ...args], { cwd, env: hermeticEnv(env) });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (status) => res({ status, out: stripAnsi(out) }));
  });
}

let gatesLib = null;
async function gate(repo, opts = {}) {
  gatesLib ||= await import(GATES_URL);
  const res = await gatesLib.runGates(repo, { onlyId: 'declared-checks', emitEvents: false, ...opts });
  return res.runs.find((r) => r.gateId === 'declared-checks') || null;
}
const checkOf = (run, id) => run?.evidence?.checks?.find((c) => c.id === id) || null;

async function main() {
  const libExists = existsSync(DC_PATH);
  ok('0 lib/declared-checks.mjs exists', libExists);
  ok('0 gates/builtin/declared-checks.mjs exists', existsSync(join(ROOT, 'template', 'maddu', 'runtime', 'gates', 'builtin', 'declared-checks.mjs')));
  ok('0 commands/check.mjs exists', existsSync(join(ROOT, 'commands', 'check.mjs')));

  // ── 1 pattern-absent ───────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-1');
    await put(repo, 'src/a.ts', 'const x = 1;\nsetTimeout(tick, 0);\n');
    await writeChecks(repo, [{ id: 'no-raw-timers', kind: 'pattern-absent', paths: ['src/**'], pattern: '\\bset(Timeout|Interval)\\(', fix: 'Use scheduleFrame() instead.' }]);
    const r1 = await gate(repo);
    ok('1 planted match fails the gate', r1?.status === 'fail', r1?.message);
    ok('1 message names file:line', /src\/a\.ts:2/.test(r1?.message || ''), r1?.message);
    ok('1 message carries the fix line', /fix: Use scheduleFrame\(\) instead\./.test(r1?.message || ''), r1?.message);
    await put(repo, 'src/a.ts', 'const x = 1;\nscheduleFrame(tick);\n');
    const r2 = await gate(repo);
    ok('1 removing the match passes', r2?.status === 'ok', r2?.message);
  }

  // ── 2 pattern-present ──────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-2');
    await put(repo, 'src/a.ts', '// SPDX-License-Identifier: MIT\nexport {};\n');
    await put(repo, 'src/b.ts', 'export {};\n');
    await writeChecks(repo, [{ id: 'spdx', kind: 'pattern-present', paths: ['src/**/*.ts', 'src/*.ts'], pattern: '^// SPDX-License-Identifier:', flags: 'm', fix: 'Add the SPDX header.' }]);
    const r1 = await gate(repo);
    ok('2 a file without the pattern fails', r1?.status === 'fail' && /src\/b\.ts/.test(r1?.message || ''), r1?.message);
    await put(repo, 'src/b.ts', '// SPDX-License-Identifier: MIT\nexport {};\n');
    const r2 = await gate(repo);
    ok('2 adding it passes', r2?.status === 'ok', r2?.message);
    // CRLF: a pattern with an explicit newline matches a CRLF file as if LF.
    await put(repo, 'src/c.ts', '// header\r\n// SPDX-License-Identifier: MIT\r\n');
    await writeChecks(repo, [{ id: 'two-line', kind: 'pattern-present', paths: ['src/c.ts'], pattern: '// header\\n// SPDX', fix: 'x' }]);
    const r3 = await gate(repo);
    ok('2 CRLF file matches a pattern written with \\n', r3?.status === 'ok', r3?.message);
  }

  // ── 3 json-path ────────────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-3');
    await put(repo, 'tsconfig.json', JSON.stringify({ compilerOptions: { strict: false, paths: { a: ['x', 'y'] } } }));
    const chk = (path, equals, file = 'tsconfig.json') => writeChecks(repo, [{ id: 'jp', kind: 'json-path', file, path, equals, fix: 'Keep strict mode on.' }]);
    await chk('compilerOptions.strict', true);
    const r1 = await gate(repo);
    ok('3 wrong value fails', r1?.status === 'fail' && /fix: Keep strict mode on\./.test(r1?.message || ''), r1?.message);
    await chk('compilerOptions.paths.a[1]', 'y');
    const r2 = await gate(repo);
    ok('3 right value (with an index) passes', r2?.status === 'ok', r2?.message);
    await chk('compilerOptions.nope', true);
    const r3 = await gate(repo);
    ok('3 missing path fails "path not found"', r3?.status === 'fail' && /path not found/.test(r3?.message || ''), r3?.message);
    await chk('a', 1, '../outside.json');
    const r4 = await gate(repo);
    ok('3 a file outside the root is refused', r4?.status === 'fail' && /\.\./.test(r4?.message || ''), r4?.message);
    const outside = await mkdtemp(join(tmpdir(), 'maddu-c2-out-'));
    temps.push(outside);
    await writeFile(join(outside, 'o.json'), '{"a":1}');
    let linked = false;
    try { await symlink(join(outside, 'o.json'), join(repo, 'link.json')); linked = true; } catch (e) { note(`3 symlink row skipped: ${e.code}`); }
    if (linked) {
      await chk('a', 1, 'link.json');
      const r5 = await gate(repo);
      ok('3 a symlinked file is refused', r5?.status === 'fail' && /symlink|regular file/.test(r5?.message || ''), r5?.message);
    }
  }

  // ── 4 cmd, granted ─────────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-4');
    await writeChecks(repo, [{ id: 'fails', kind: 'cmd', run: exitCmd(1), runIn: ['ci'], fix: 'Read the log.' }]);
    const r1 = await gate(repo, { spawn: 'ci' });
    ok('4 exit 1 fails under spawn:ci', r1?.status === 'fail' && /fix: Read the log\./.test(r1?.message || ''), r1?.message);
    await writeChecks(repo, [{ id: 'marks', kind: 'cmd', run: mkCmd('marker4'), runIn: ['ci'], fix: 'x' }]);
    const r2 = await gate(repo, { spawn: 'ci' });
    ok('4 exit 0 passes under spawn:ci', r2?.status === 'ok', r2?.message);
    ok('4 positive control: the command really ran (marker created)', existsSync(join(repo, 'marker4')));
  }

  // ── 5 cmd authority ────────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-5');
    await writeChecks(repo, [{ id: 'marks', kind: 'cmd', run: mkCmd('marker5'), runIn: ['ci'], fix: 'x' }]);
    const expectSkipped = async (label, opts) => {
      const r = await gate(repo, opts);
      const c = checkOf(r, 'marks');
      ok(`5 ${label}: gate ran, check skipped, nothing spawned`, !!r && c?.status === 'skipped' && r.status !== 'ok' && !existsSync(join(repo, 'marker5')), `${r?.status} ${r?.message}`);
    };
    await expectSkipped('no spawn option', {});
    await expectSkipped('spawn:doctor with runIn [ci]', { spawn: 'doctor' });
    await expectSkipped('ctxExtra {spawn:ci}', { ctxExtra: { spawn: 'ci' } });
    gatesLib ||= await import(GATES_URL);
    const spineLib = await import(pathToFileURL(join(LIB, 'spine.mjs')).href);
    const projections = await import(pathToFileURL(join(LIB, 'projections.mjs')).href);
    const paths = await import(pathToFileURL(join(LIB, 'paths.mjs')).href);
    const custom = { repoRoot: repo, roots: { workRoot: repo, stateRoot: repo }, paths, spine: spineLib, projections, project: (r) => projections.project(r || repo), verify: null, spawn: 'ci', invoker: 'ci' };
    await expectSkipped('ctxOverride carrying spawn:ci', { ctx: custom });
    // A context reused from an authorized run must not carry the grant.
    const reused = { ...custom };
    delete reused.spawn; delete reused.invoker;
    const auth = await gatesLib.runGates(repo, { onlyId: 'declared-checks', emitEvents: false, ctx: reused, spawn: 'ci' });
    const authRun = auth.runs.find((r) => r.gateId === 'declared-checks');
    ok('5 control: the same ctx with spawn:ci does spawn', authRun?.status === 'ok' && existsSync(join(repo, 'marker5')), authRun?.message);
    await rm(join(repo, 'marker5'), { force: true });
    await expectSkipped('ctx object reused after an authorized run', { ctx: reused });
    // A phase run never runs an unphased gate at all.
    const ph = await gatesLib.runGates(repo, { phase: 'pre-plan', emitEvents: false, spawn: 'ci' });
    ok('5 phase run (pre-plan): no declared-checks run, no marker', !ph.runs.some((r) => r.gateId === 'declared-checks') && !existsSync(join(repo, 'marker5')));
  }

  // ── 6 ratchet (count semantics) ────────────────────────────────────────
  {
    const repo = await makeRepo('c2-6');
    const line = 'setTimeout(tick, 0);';
    const file = (pre, n) => pre + Array.from({ length: n }, () => line).join('\n') + '\n';
    await put(repo, 'src/a.ts', file('', 2));
    await writeChecks(repo, [{ id: 'rt', kind: 'pattern-absent', paths: ['src/**'], pattern: 'setTimeout\\(', fix: 'Use scheduleFrame().', ratchet: true }]);
    const b = cli(repo, ['check', 'baseline']);
    ok('6 check baseline writes the allowance', b.status === 0 && existsSync(join(repo, '.maddu', 'state', 'checks', 'baseline.json')), b.out.slice(0, 300));
    ok('6 check baseline says it loosens the check', /loosen/i.test(b.out), b.out.slice(0, 300));
    const r1 = await gate(repo);
    ok('6 baselined matches pass', r1?.status === 'ok', r1?.message);
    await put(repo, 'src/a.ts', file(line + '\n', 2));
    const r2 = await gate(repo);
    const c2 = checkOf(r2, 'rt');
    ok('6 a third identical line fails with "1 more"', r2?.status === 'fail' && /1 more/.test(r2?.message || ''), r2?.message);
    ok('6 the message lists every line of that pair', /lines 1, 2, 3/.test(r2?.message || '') || (c2?.hits || []).length === 3, r2?.message);
    await put(repo, 'src/a.ts', file('// a comment\n// another\n', 2));
    const r3 = await gate(repo);
    ok('6 editing lines above grandfathered ones passes', r3?.status === 'ok', r3?.message);
    await put(repo, 'src/a.ts', file('', 1));
    const r4 = await gate(repo);
    ok('6 deleting one shows a stale allowance', r4?.status === 'ok' && (checkOf(r4, 'rt')?.stale || []).length === 1, JSON.stringify(checkOf(r4, 'rt')?.stale));
    await put(repo, 'src/a.ts', file('', 2));
    const r5 = await gate(repo);
    ok('6 re-adding within the old allowance passes (documented limit)', r5?.status === 'ok', r5?.message);
    await put(repo, 'src/a.ts', file('', 1));
    cli(repo, ['check', 'baseline']);
    await put(repo, 'src/a.ts', file('', 2));
    const r6 = await gate(repo);
    ok('6 after tightening, re-adding fails', r6?.status === 'fail', r6?.message);
    await put(repo, 'src/b.ts', line + '\n');
    const r7 = await gate(repo);
    ok('6 the same line in a NEW file is new', r7?.status === 'fail' && /src\/b\.ts/.test(r7?.message || ''), r7?.message);
  }

  // ── 7 matched vs evaluated ─────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-7');
    await writeChecks(repo, [{ id: 'none', kind: 'pattern-absent', paths: ['nowhere/**'], pattern: 'x', fix: 'x' }]);
    const r1 = await gate(repo);
    ok('7 globs matching no file → warn, never ok', r1?.status === 'warn' && /tests nothing/.test(r1?.message || ''), r1?.message);
    await put(repo, 'bin/a.dat', Buffer.from([0x61, 0x00, 0x62]));
    await put(repo, 'bin/big.txt', 'y'.repeat(1024 * 1024 + 10));
    await writeChecks(repo, [{ id: 'skipall', kind: 'pattern-absent', paths: ['bin/**'], pattern: 'zzz', fix: 'x' }]);
    const r2 = await gate(repo);
    ok('7 every matched file skipped → warn', r2?.status === 'warn' && /nothing was checked/.test(r2?.message || ''), r2?.message);
    await put(repo, 'bin/ok.txt', 'fine\n');
    const r3 = await gate(repo);
    const c3 = checkOf(r3, 'skipall');
    ok('7 some skipped → warn with the count', r3?.status === 'warn' && /2 matched file\(s\) not checked/.test(r3?.message || '') && c3?.evaluated === 1 && c3?.matched === 3, r3?.message);
    if (!IS_WIN && process.getuid?.() !== 0) {
      await put(repo, 'lock/a.txt', 'x\n');
      await chmod(join(repo, 'lock', 'a.txt'), 0o000);
      await writeChecks(repo, [{ id: 'unread', kind: 'pattern-absent', paths: ['lock/**'], pattern: 'zzz', fix: 'x' }]);
      const r4 = await gate(repo);
      ok('7 an unreadable file counts as skipped', r4?.status === 'warn' && checkOf(r4, 'unread')?.evaluated === 0, r4?.message);
      await chmod(join(repo, 'lock', 'a.txt'), 0o644);
      await put(repo, 'sealed/inner/a.txt', 'x\n');
      await chmod(join(repo, 'sealed', 'inner'), 0o000);
      await writeChecks(repo, [{ id: 'dir', kind: 'pattern-absent', paths: ['sealed/**', 'README.md'], pattern: 'zzz', fix: 'x' }]);
      const r5 = await gate(repo);
      ok('7 an unreadable folder under paths → warn naming it', r5?.status === 'warn' && /sealed/.test(r5?.message || ''), r5?.message);
      await chmod(join(repo, 'sealed', 'inner'), 0o755);
    } else note('7 unreadable-file/folder rows skipped (win32 or root: permissions cannot be withheld)');
  }

  // ── 7b size limits ─────────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-7b');
    await put(repo, '.maddu/config/checks.json', JSON.stringify({ schemaVersion: 1, checks: [], pad: 'x'.repeat(256 * 1024) }));
    const r1 = await gate(repo);
    ok('7b checks.json over 256 KiB fails with a size message', r1?.status === 'fail' && /too large/.test(r1?.message || ''), r1?.message);
    await put(repo, 'big.json', JSON.stringify({ a: 1, pad: 'x'.repeat(4 * 1024 * 1024) }));
    await writeChecks(repo, [{ id: 'jp', kind: 'json-path', file: 'big.json', path: 'a', equals: 1, fix: 'x' }]);
    const r2 = await gate(repo);
    ok('7b a json-path target over 4 MiB fails with a size message', r2?.status === 'fail' && /too large/.test(r2?.message || ''), r2?.message);
    await put(repo, 'src/a.ts', 'ok\n');
    await writeChecks(repo, [{ id: 'rt', kind: 'pattern-absent', paths: ['src/**'], pattern: 'zzz', fix: 'x', ratchet: true }]);
    await put(repo, '.maddu/state/checks/baseline.json', JSON.stringify({ schemaVersion: 1, checks: {}, pad: 'x'.repeat(8 * 1024 * 1024) }));
    const r3 = await gate(repo);
    ok('7b a baseline over 8 MiB fails with a size message', r3?.status === 'fail' && /baseline.*too large|too large.*baseline/.test(r3?.message || ''), r3?.message);
  }

  // ── 7c paths ───────────────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-7c');
    await put(repo, 'src/deep/a.ts', 'BAD\n');
    await writeChecks(repo, [{ id: 'p', kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: 'x' }]);
    const r1 = await gate(repo);
    ok('7c hits are reported with forward slashes', /src\/deep\/a\.ts:1/.test(r1?.message || ''), r1?.message);
    await writeChecks(repo, [{ id: 'p', kind: 'pattern-absent', paths: ['src\\**'], pattern: 'BAD', fix: 'x' }]);
    const r2 = await gate(repo);
    ok('7c a backslash glob is refused by validation', r2?.status === 'fail' && /glob/.test(r2?.message || ''), r2?.message);
  }

  // ── 8 validation ───────────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-8');
    const base = { id: 'a', kind: 'pattern-absent', paths: ['src/**'], pattern: 'x', fix: 'x' };
    const guard = { id: 'guard', kind: 'cmd', run: mkCmd('marker8'), runIn: ['ci'], fix: 'x' };
    const cases = [
      ['unknown key', [{ ...base, ratchett: true }], /unknown key/],
      ['g flag', [{ ...base, flags: 'g' }], /flags/],
      ['missing fix', [{ ...base, fix: undefined }], /fix/],
      ['duplicate id', [base, { ...base }], /duplicate/],
      ['ratchet on pattern-present', [{ ...base, kind: 'pattern-present', ratchet: true }], /ratchet/],
      ['.. in a glob', [{ ...base, paths: ['../x/**'] }], /\.\./],
      ['? in a glob', [{ ...base, paths: ['src/?.ts'] }], /glob/],
      ['{ in a glob', [{ ...base, paths: ['src/{a,b}.ts'] }], /glob/],
      ['bad regex', [{ ...base, pattern: '(' }], /pattern/],
      ['bad runIn', [{ ...guard, id: 'g2', runIn: ['bridge'] }], /runIn/],
    ];
    for (const [label, checks, re] of cases) {
      await writeChecks(repo, [guard, ...checks]);
      const r = await gate(repo, { spawn: 'ci' });
      ok(`8 ${label} → gate fails with the reason`, r?.status === 'fail' && re.test(r?.message || ''), r?.message);
    }
    ok('8 an invalid file runs nothing (the cmd check never spawned)', !existsSync(join(repo, 'marker8')));
    await writeChecks(repo, [base], { extra: 1 });
    const r = await gate(repo);
    ok('8 an unknown top-level key is refused', r?.status === 'fail' && /unknown key/.test(r?.message || ''), r?.message);
  }

  // ── 9 severity ─────────────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-9');
    await put(repo, 'src/a.ts', 'BAD\n');
    await writeChecks(repo, [{ id: 'w', kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: 'x', severity: 'warn' }]);
    const r1 = await gate(repo);
    ok('9 a failing warn check → status warn', r1?.status === 'warn', r1?.message);
    await writeChecks(repo, [{ id: 'f', kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: 'x', severity: 'fail' }]);
    const r2 = await gate(repo);
    ok('9 a failing fail check → fail', r2?.status === 'fail', r2?.message);
  }

  // ── 10 gitignored files ────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-10');
    await put(repo, 'ignored/a.ts', 'BAD\n');
    await put(repo, 'fresh/a.ts', 'fine\n');
    await writeChecks(repo, [{ id: 'g', kind: 'pattern-absent', paths: ['ignored/**', 'fresh/**'], pattern: 'BAD', fix: 'x' }]);
    const r1 = await gate(repo);
    ok('10 a gitignored file is not scanned', r1?.status === 'ok', r1?.message);
    await put(repo, 'fresh/b.ts', 'BAD\n');
    const r2 = await gate(repo);
    ok('10 an untracked, not-ignored file is scanned', r2?.status === 'fail' && /fresh\/b\.ts/.test(r2?.message || ''), r2?.message);
  }

  // ── 11 worktree ────────────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-11');
    await writeChecks(repo, [{ id: 'primary-only', kind: 'pattern-absent', paths: ['README.md'], pattern: 'fixture', fix: 'x' }]);
    await put(repo, 'shared.ts', 'BAD\n');
    const wt = join(repo, '..', `${repo.split(/[\\/]/).pop()}-wt`);
    temps.push(wt);
    git(repo, 'worktree', 'add', '-q', wt, '-b', 'wt');
    await mkdir(join(wt, '.maddu', 'config'), { recursive: true });
    await writeChecks(wt, [{ id: 'wt-only', kind: 'pattern-absent', paths: ['README.md'], pattern: 'nomatch', fix: 'x' }]);
    const r = await gate(wt, { roots: { workRoot: wt, stateRoot: repo } });
    ok('11 a worktree judges by its own checks.json', r?.status === 'ok' && !!checkOf(r, 'wt-only') && !checkOf(r, 'primary-only'), r?.message);
    // Distinct baselines: the primary grandfathers BAD, the worktree does not.
    const rc = [{ id: 'rt', kind: 'pattern-absent', paths: ['shared.ts'], pattern: 'BAD', fix: 'x', ratchet: true }];
    await writeChecks(repo, rc);
    cli(repo, ['check', 'baseline']);
    await writeChecks(wt, rc);
    await put(wt, 'shared.ts', 'BAD\n');
    const rp = await gate(repo);
    const rw = await gate(wt, { roots: { workRoot: wt, stateRoot: repo } });
    ok('11 the primary passes on its own baseline', rp?.status === 'ok', rp?.message);
    ok('11 the worktree does not use the primary baseline', rw?.status === 'fail', rw?.message);
  }

  // ── 12 regex time bound (external watchdog) ────────────────────────────
  {
    const repo = await makeRepo('c2-12');
    await put(repo, 'src/a.txt', 'a'.repeat(40) + 'b\n');
    await writeChecks(repo, [{ id: 'redos', kind: 'pattern-absent', paths: ['src/**'], pattern: '(a+)+$', fix: 'x', timeoutMs: 500 }]);
    const script = `const g = await import(${JSON.stringify(GATES_URL)});
const t0 = Date.now();
const r = await g.runGates(${JSON.stringify(repo)}, { onlyId: 'declared-checks', emitEvents: false });
const run = r.runs.find((x) => x.gateId === 'declared-checks');
console.log(JSON.stringify({ ms: Date.now() - t0, status: run && run.status, message: run && run.message }));`;
    const t0 = Date.now();
    const child = spawnSync(NODE, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30000 });
    const elapsed = Date.now() - t0;
    let res = null;
    try { res = JSON.parse((child.stdout || '').trim().split('\n').pop()); } catch {}
    ok('12 a catastrophic pattern fails "timed out" (the watchdog did not fire)', !child.error && res?.status === 'fail' && /timed out/.test(res?.message || ''), `${child.error?.code || ''} ${elapsed}ms ${child.stdout?.slice(0, 200)} ${child.stderr?.slice(0, 200)}`);
    ok('12 within timeoutMs + 2 s', res?.status === 'fail' && /timed out/.test(res?.message || '') && res.ms < 2500, `${res?.ms}ms`);
  }

  // ── 13 real dispatch ───────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-13');
    await put(repo, 'src/a.ts', 'fine\n');
    await writeChecks(repo, [{ id: 'ok-check', kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: 'x', ratchet: true }]);
    const Z = { __MADDU_TEST_ZERO_CREDIT__: '1' };
    const spool = () => { try { return spawnSync(NODE, ['-e', `console.log(require('fs').readdirSync(${JSON.stringify(join(repo, '.maddu', 'state', 'mutation-breaches'))}).length)`], { encoding: 'utf8' }).stdout.trim() || '0'; } catch { return '0'; } };
    for (const args of [['check'], ['check', 'list'], ['check', 'run']]) {
      const r = cli(repo, args, Z);
      ok(`13 ${args.join(' ')} is read-shaped (exit 0, no breach)`, r.status === 0 && !/MUTATION_UNWITNESSED/.test(r.out) && spool() === '0', r.out.slice(0, 200));
    }
    const lj = cli(repo, ['check', 'list', '--json']);
    let parsed = null; try { parsed = JSON.parse(lj.stdout); } catch {}
    ok('13 check list --json lists the check', parsed?.checks?.[0]?.id === 'ok-check' && parsed.checks[0].kind === 'pattern-absent', lj.out.slice(0, 200));
    const bl = cli(repo, ['check', 'baseline'], Z);
    ok('13 check baseline writes, exits 0 and declares a no-op (no breach)', bl.status === 0 && existsSync(join(repo, '.maddu', 'state', 'checks', 'baseline.json')) && spool() === '0', bl.out.slice(0, 200));
    await put(repo, 'src/a.ts', 'BAD\n');
    const rf = cli(repo, ['check', 'run']);
    ok('13 check run exits 1 on a failing check', rf.status === 1 && /ok-check/.test(rf.out), rf.out.slice(0, 200));
    const uf = cli(repo, ['check', 'run', '--bogus']);
    ok('13 an unknown flag is refused', uf.status !== 0 && /bogus/.test(uf.out), uf.out.slice(0, 200));
    const tiers = (await import(pathToFileURL(join(ROOT, 'commands', '_tiers.mjs')).href)).default || {};
    const t = (tiers.COMMAND_TIERS || tiers).check || (await import(pathToFileURL(join(ROOT, 'commands', '_tiers.mjs')).href)).COMMAND_TIERS?.check;
    ok('13 _tiers: check is mutating with read shapes (bare)/list/run', t?.tier === 'mutating' && ['(bare)', 'list', 'run'].every((s) => t.readShapes?.includes(s)), JSON.stringify(t));
  }

  // ── 14 corrections view ────────────────────────────────────────────────
  {
    const repo = await makeRepo('c2-14');
    const rec = cli(repo, ['correct', 'never call setTimeout in the renderer']);
    const id = (rec.out.match(/correction (evt_\S+)/) || [])[1];
    ok('14 fixture: a correction was recorded', !!id, rec.out.slice(0, 200));
    await put(repo, 'src/a.ts', 'fine\n');
    await writeChecks(repo, [{ id: 'no-raw-timers', kind: 'pattern-absent', paths: ['src/**'], pattern: 'setTimeout\\(', fix: 'x', sources: [id] }]);
    const st = cli(repo, ['correct', 'status', '--json']);
    let j = null; try { j = JSON.parse(st.stdout); } catch {}
    const item = j?.items?.find((i) => i.id === id);
    ok('14 declaredBy names the check', Array.isArray(item?.declaredBy) && item.declaredBy.includes('no-raw-timers'), st.out.slice(0, 300));
    // v1.163.0: counts gained `check` (proven dispositions); a declaration alone
    // still counts as nothing.
    ok('14 the correction stays open and counts are unchanged', item?.state === 'open' && j?.counts?.open === 1 && (j?.counts?.check ?? 0) === 0, JSON.stringify(j?.counts));
    const txt = cli(repo, ['correct', 'status']);
    ok('14 status text shows "declared by"', /declared by: no-raw-timers/.test(txt.out), txt.out.slice(0, 300));
    const or = cli(repo, ['orient']);
    ok('14 orient shows "· 1 declared"', /Corrections:.*1 open.*· 1 declared/.test(or.out), (or.out.match(/Corrections:[^\n]*/) || [''])[0]);
    await put(repo, '.maddu/config/checks.json', '{ not json');
    const bad = cli(repo, ['correct', 'status', '--json']);
    let jb = null; try { jb = JSON.parse(bad.stdout); } catch {}
    const badItem = jb?.items?.find((i) => i.id === id);
    ok('14 an invalid checks.json shows no declaredBy', !!badItem && Array.isArray(badItem.declaredBy) && badItem.declaredBy.length === 0 && jb.checksInvalid === true, bad.out.slice(0, 200));
    const badTxt = cli(repo, ['correct', 'status']);
    ok('14 … and says so', /checks\.json is invalid/.test(badTxt.out), badTxt.out.slice(0, 300));
  }

  // ── 15 tracking ────────────────────────────────────────────────────────
  {
    const repo = await mkdtemp(join(tmpdir(), 'maddu-c2-15-'));
    temps.push(repo);
    git(repo, 'init', '-q', '-b', 'main');
    await writeFile(join(repo, 'README.md'), 'x\n');
    git(repo, 'add', 'README.md');
    git(repo, 'commit', '-q', '-m', 'init');
    const init = cli(repo, ['init']);
    ok('15 fixture: maddu init succeeded', init.status === 0, init.out.slice(-300));
    const ignored = (rel) => spawnSync('git', ['check-ignore', '-q', rel], { cwd: repo }).status === 0;
    ok('15 fresh install does not ignore .maddu/state/checks/baseline.json', !ignored('.maddu/state/checks/baseline.json'));
    ok('15 fresh install does not ignore .maddu/config/checks.json', !ignored('.maddu/config/checks.json'));
    ok('15 fresh install still ignores other state', ignored('.maddu/state/projection.json'));
    await put(repo, 'src/a.ts', 'fine\n');
    await writeChecks(repo, [{ id: 'rt', kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: 'x', ratchet: true }]);
    cli(repo, ['check', 'baseline']);
    let committed = false;
    try { git(repo, 'add', '.gitignore', 'src/a.ts', '.maddu/config/checks.json', '.maddu/state/checks/baseline.json'); git(repo, 'commit', '-q', '-m', 'checks'); committed = true; } catch (e) { note('15 commit failed: ' + String(e.message).split('\n')[0]); }
    ok('15 the baseline and checks.json can be committed', committed);
    const clone = `${repo}-clone`;
    temps.push(clone);
    spawnSync('git', ['clone', '-q', repo, clone]);
    ok('15 a clone carries checks.json and the baseline', existsSync(join(clone, '.maddu', 'config', 'checks.json')) && existsSync(join(clone, '.maddu', 'state', 'checks', 'baseline.json')));
    gatesLib ||= await import(GATES_URL);
    const su = await gatesLib.runGates(repo, { onlyId: 'maddu-state-untracked', emitEvents: false });
    const suRun = su.runs.find((r) => r.gateId === 'maddu-state-untracked');
    ok('15 maddu-state-untracked passes with the baseline tracked', suRun?.status === 'ok', suRun?.message);
    const old = await makeRepo('c2-15b', '.maddu/\n');
    await put(old, 'src/a.ts', 'fine\n');
    await writeChecks(old, [{ id: 'rt', kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: 'x', ratchet: true }]);
    const ob = cli(old, ['check', 'baseline']);
    ok('15 an ignored baseline: check baseline prints the lines to add', ob.status === 0 && /!\.maddu\/state\/checks\/baseline\.json/.test(ob.out), ob.out.slice(0, 400));
    ok('15 … and says to REPLACE the .maddu line (not append)', /Replace the \.gitignore line that ignores \.maddu/.test(ob.out) && !/NaN/.test(ob.out), ob.out.slice(0, 400));
    const advice = ob.out.split('\n').map((l) => l.trim()).filter((l) => /^!?\.maddu\//.test(l));
    await writeFile(join(old, '.gitignore'), advice.join('\n') + '\n');
    const oldIgnored = (rel) => spawnSync('git', ['check-ignore', '-q', rel], { cwd: old }).status === 0;
    ok('15 applying the printed lines un-ignores the baseline', advice.length >= 5 && !oldIgnored('.maddu/state/checks/baseline.json'), advice.join(' | '));
    ok('15 … and still ignores the rest of .maddu', oldIgnored('.maddu/state/projection.json') && oldIgnored('.maddu/events/x.ndjson'));
  }

  // ── 16 bridge GET never spawns (regression) ────────────────────────────
  {
    const repo = await makeRepo('c2-16');
    await writeChecks(repo, [{ id: 'marks', kind: 'cmd', run: mkCmd('marker16'), runIn: ['ci', 'doctor', 'done', 'trust', 'check'], fix: 'x' }]);
    const srv = await import(pathToFileURL(join(ROOT, 'template', 'maddu', 'runtime', 'server.js')).href);
    const fakeRes = () => ({ statusCode: 200, headers: null, body: null, writableEnded: false, writeHead(s, h) { this.statusCode = s; this.headers = h; return this; }, end(b) { this.body = b ?? null; this.writableEnded = true; }, setHeader() {}, on() {} });
    const fakeReq = (method, url) => ({ method, url, headers: { host: '127.0.0.1' }, socket: { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1', localPort: 4177 }, on() {}, async *[Symbol.asyncIterator]() {} });
    const ctx = { active: 'fix', workspaces: new Map([['fix', repo]]), legacy: false };
    const opts = { host: '127.0.0.1', port: 0, bridgeToken: 'a'.repeat(64), cockpitDir: ROOT };
    for (const [path, key] of [['/bridge/gates', 'runs'], ['/bridge/status', null]]) {
      const res = fakeRes();
      await srv.handleRequest(fakeReq('GET', path), res, ctx, opts);
      let body = null; try { body = JSON.parse(res.body); } catch {}
      ok(`16 GET ${path} → 200 with its shape, nothing spawned`, res.statusCode === 200 && body && typeof body === 'object' && (!key || Array.isArray(body[key])) && !existsSync(join(repo, 'marker16')), `${res.statusCode} ${String(res.body).slice(0, 120)}`);
    }
  }

  // ── 17 audit's gate set (regression) ───────────────────────────────────
  {
    const repo = await makeRepo('c2-17');
    await put(repo, 'src/a.ts', 'BAD\n');
    await writeChecks(repo, [{ id: 'audit-probe', kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: 'x' },
      { id: 'audit-marker', kind: 'cmd', run: mkCmd('marker17'), runIn: ['ci', 'doctor', 'done', 'trust', 'check'], fix: 'x' }]);
    const a = cli(repo, ['audit']);
    ok('17 audit runs without the declared-checks gate (no probe in its output, nothing spawned)', /Summary:/.test(a.out) && !/audit-probe|declared checks/.test(a.out) && !existsSync(join(repo, 'marker17')), a.out.slice(-300));
  }

  // ── R1 rows (Codex diff review round 1) ────────────────────────────────
  {
    const repo = await makeRepo('c2-r1');
    // R1.1 a NUL in a command is refused by validation; nothing runs.
    await writeChecks(repo, [{ id: 'first', kind: 'cmd', run: mkCmd('markerR1'), runIn: ['ci'], fix: 'x' }, { id: 'nul', kind: 'cmd', run: 'echo\u0000x', runIn: ['ci'], fix: 'x' }]);
    const r1 = await gate(repo, { spawn: 'ci' });
    ok('R1.1 a NUL in run is a validation failure and nothing spawns', r1?.status === 'fail' && /NUL/.test(r1?.message || '') && !existsSync(join(repo, 'markerR1')), r1?.message);
    // R1.2 deep JSON is a clean check result, not a crash.
    await put(repo, 'deep.json', '{"a":' + '['.repeat(8000) + '1' + ']'.repeat(8000) + '}');
    await writeChecks(repo, [{ id: 'deep', kind: 'json-path', file: 'deep.json', path: 'a', equals: 1, fix: 'x', severity: 'warn' }]);
    const r2 = await gate(repo);
    ok('R1.2 an over-deep json-path target is a clean warn (severity warn), not a crash', r2?.status === 'warn' && /deeper than/.test(r2?.message || ''), r2?.message);
    let deepEq = 1; for (let i = 0; i < 100; i++) deepEq = [deepEq];
    await writeChecks(repo, [{ id: 'deepeq', kind: 'json-path', file: 'deep.json', path: 'a', equals: deepEq, fix: 'x' }]);
    const r2b = await gate(repo);
    ok('R1.2 an over-deep "equals" is a validation failure', r2b?.status === 'fail' && /nested deeper/.test(r2b?.message || ''), r2b?.message);
    // R1.8 a file name starting with two dots is inside the root.
    await put(repo, '..settings.json', '{"a":1}');
    await writeChecks(repo, [{ id: 'dots', kind: 'json-path', file: '..settings.json', path: 'a', equals: 1, fix: 'x' }]);
    const r8 = await gate(repo);
    ok('R1.8 "..settings.json" is read, not refused as outside the root', r8?.status === 'ok', r8?.message);
    // R1.9 every evidence row carries its fix.
    await put(repo, 'src/a.ts', 'BAD\n');
    await writeChecks(repo, ['f1', 'f2', 'f3', 'f4'].map((id) => ({ id, kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: `fix for ${id}` })));
    const r9 = await gate(repo);
    ok('R1.9 the 4th failing check keeps its fix in the evidence', checkOf(r9, 'f4')?.fix === 'fix for f4', JSON.stringify(checkOf(r9, 'f4')));
    // R1.5 a ratcheted check whose files are all gone shows its allowance stale.
    await writeChecks(repo, [{ id: 'gone', kind: 'pattern-absent', paths: ['src/**'], pattern: 'BAD', fix: 'x', ratchet: true }]);
    cli(repo, ['check', 'baseline']);
    await rm(join(repo, 'src'), { recursive: true, force: true });
    const r5 = await gate(repo);
    ok('R1.5 deleting the last matched file leaves a visible stale allowance', (checkOf(r5, 'gone')?.stale || []).length === 1, JSON.stringify(checkOf(r5, 'gone')));
    // R1.6 flags before a subcommand are refused (nothing written).
    await put(repo, 'src/a.ts', 'BAD\n');
    await rm(join(repo, '.maddu', 'state', 'checks'), { recursive: true, force: true });
    const r6 = cli(repo, ['check', '--id', 'gone', 'baseline']);
    ok('R1.6 "check --id x baseline" is refused and writes nothing', r6.status === 2 && !existsSync(join(repo, '.maddu', 'state', 'checks', 'baseline.json')), r6.out.slice(0, 200));
    // R1.4 two concurrent baseline --id runs for different checks.
    await put(repo, 'src/a.ts', 'A1\nB1\n');
    await writeChecks(repo, [{ id: 'ca', kind: 'pattern-absent', paths: ['src/**'], pattern: 'A1', fix: 'x', ratchet: true },
      { id: 'cb', kind: 'pattern-absent', paths: ['src/**'], pattern: 'B1', fix: 'x', ratchet: true }]);
    cli(repo, ['check', 'baseline']);
    await put(repo, 'src/a.ts', 'clean\n');
    const [pa, pb] = await Promise.all([cliAsync(repo, ['check', 'baseline', '--id', 'ca']), cliAsync(repo, ['check', 'baseline', '--id', 'cb'])]);
    let bl = null; try { bl = JSON.parse(await readFile(join(repo, '.maddu', 'state', 'checks', 'baseline.json'), 'utf8')); } catch {}
    ok('R1.4 concurrent tightening of two checks keeps both tightened', pa.status === 0 && pb.status === 0 && bl && !bl.checks.ca && !bl.checks.cb, JSON.stringify(bl?.checks) + ' ' + pa.out.slice(0, 100) + pb.out.slice(0, 100));
    // R1.3 a folder that becomes a link to outside after the listing is not read.
    const outside = await mkdtemp(join(tmpdir(), 'maddu-c2-r1out-'));
    temps.push(outside);
    await writeFile(join(outside, 'a.ts'), 'SECRET\n');
    await put(repo, 'swap/a.ts', 'clean\n');
    await writeFile(join(repo, 'swap.cjs'), `const fs = require('fs'); fs.renameSync('swap', 'swap-old'); fs.symlinkSync(${JSON.stringify(outside)}, 'swap', 'junction');\n`);
    await writeChecks(repo, [{ id: 'swapper', kind: 'cmd', run: `"${NODE}" swap.cjs`, runIn: ['ci'], fix: 'x' },
      { id: 'leak', kind: 'pattern-absent', paths: ['swap/**'], pattern: 'SECRET', fix: 'x' }]);
    const r3 = await gate(repo, { spawn: 'ci' });
    const leak = checkOf(r3, 'leak');
    if (checkOf(r3, 'swapper')?.status !== 'pass') note(`R1.3 swap fixture did not run (${checkOf(r3, 'swapper')?.summary}) — row not meaningful here`);
    else ok('R1.3 a file reached through a folder that became an outside link is skipped, not read', leak?.status !== 'fail' && leak?.evaluated === 0, JSON.stringify(leak));
  }
}

const watchdog = setTimeout(() => { console.error('declared-checks: harness watchdog fired'); process.exit(2); }, 600000);
watchdog.unref();
try {
  await main();
} catch (e) {
  console.error('declared-checks: harness error', e);
  failed++;
} finally {
  for (const t of temps) await rm(t, { recursive: true, force: true }).catch(() => {});
}
console.log(`declared-checks: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

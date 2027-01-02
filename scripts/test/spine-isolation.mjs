#!/usr/bin/env node
// spine-isolation (v1.163.1) — a checkout's events land only in its own
// repository's spine, and the learn miners pair a gate's failure only with a
// pass in the same checkout.
//
// The defect: MADDU_STATE_ROOT won over everything in paths.resolveRoots, so a
// developer who exported it (the documented way to point a linked worktree at
// its primary spine) and then ran the test suites sent every fixture repo's
// events into the real spine: on Máddu's own spine 10,140 of 16,413 GATE_RAN
// events name a throwaway repo under the temp dir. The self-test runner spawned
// suites with the raw environment, so one exported variable reached all of
// them. learn-spine.mineGateArcs then paired a gate's failure in one checkout
// with its next pass in any other, so most "recoveries" `learn --spine` and
// `evolve` offered were a test repo's failure matched to a real run's pass.
//
// Rows:
//   1  MADDU_STATE_ROOT pointing at another repository is refused, and neither
//      spine is written (git fixture, non-git fixture, library call).
//   2  A linked worktree of the target — with or without its own .maddu/ — is
//      still redirected (the documented use), case-insensitive on Windows.
//   3  The self-test runner starts suites with the hermetic environment.
//   4  mineGateArcs pairs per checkout; ownRootPredicate admits only the state
//      root, folders inside it and live worktrees of the same repository.
//   5  learn digest --spine and evolve plan ignore a foreign checkout's gate
//      runs on the spine (run for real).

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticEnv } from './_hermetic-env.mjs';
import { selfTestSource, cleanupFixtures } from './_pr1-fixtures.mjs';
import { existsSync, statSync, symlinkSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const CLI = join(ROOT, 'bin', 'maddu.mjs');
const LIB = join(ROOT, 'template', 'maddu', 'runtime', 'lib');
const NODE = process.execPath;
const lib = (name) => import(pathToFileURL(join(LIB, name)).href);

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra ? ` - ${String(extra).slice(0, 300)}` : ''}`);
  if (cond) passed++; else failed++;
}
const temps = [];
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
async function makeRepo(tag, { withGit = true } = {}) {
  const repo = await mkdtemp(join(tmpdir(), `maddu-iso-${tag}-`));
  temps.push(repo);
  if (withGit) {
    git(repo, 'init', '-q', '-b', 'main');
    await writeFile(join(repo, 'README.md'), 'fixture\n');
    await writeFile(join(repo, '.gitignore'), '.maddu/\n');
    git(repo, 'add', 'README.md', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'init');
  }
  await mkdir(join(repo, '.maddu', 'events'), { recursive: true });
  await mkdir(join(repo, '.maddu', 'config'), { recursive: true });
  return repo;
}
function cli(cwd, args, env = {}) {
  const r = spawnSync(NODE, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120000, env: hermeticEnv(env) });
  if (r.error) throw r.error;
  return { status: r.status, out: stripAnsi((r.stdout || '') + (r.stderr || '')), stdout: r.stdout || '' };
}
async function allEvents(repo) {
  const spine = await lib('spine.mjs');
  return (await spine.readAll(repo)).length;
}
const receiptsState = (repo) => { const p = join(repo, '.maddu', 'state', 'invocation-receipts.ndjson'); return existsSync(p) ? statSync(p).size : -1; };
async function corrections(repo) {
  const spine = await lib('spine.mjs');
  return (await spine.readAll(repo)).filter((e) => e.type === 'OPERATOR_FEEDBACK' && e.data?.kind === 'correction').length;
}

async function main() {
  const paths = await lib('paths.mjs');

  // ── 1 a foreign MADDU_STATE_ROOT is refused ──
  {
    const real = await makeRepo('real');
    const fixture = await makeRepo('fixture');
    cli(real, ['correct', 'seed so the real spine and receipts exist']);
    const before = { ev: await allEvents(real), rc: receiptsState(real) };
    const r = cli(fixture, ['correct', 'a fixture correction'], { MADDU_STATE_ROOT: real });
    ok('1 a fixture repo with MADDU_STATE_ROOT pointing at another repository is refused',
      r.status !== 0 && /MADDU_STATE_ROOT/.test(r.out) && /different repository/i.test(r.out), r.out);
    ok('1 … and nothing reaches the other repository: no event of any type, no receipt (R1 #2)',
      (await allEvents(real)) === before.ev && receiptsState(real) === before.rc && (await corrections(fixture)) === 0,
      JSON.stringify({ before, ev: await allEvents(real), rc: receiptsState(real) }));
    const d = cli(fixture, ['doctor'], { MADDU_STATE_ROOT: real });
    ok('1 doctor from the fixture fails on it and writes no gate run into the other spine (R1 #1)',
      d.status !== 0 && /different repository/i.test(d.out) && (await allEvents(real)) === before.ev && receiptsState(real) === before.rc, d.out.slice(0, 300));

    const resolveMod = await import(pathToFileURL(join(ROOT, 'commands', '_resolve.mjs')).href);
    const receipts = await lib('invocation-receipts.mjs');
    let a = null, b = null;
    try { await paths.resolveRoots(fixture, { MADDU_STATE_ROOT: real }); } catch (e) { a = e.message; }
    try { await resolveMod.findStateRoot(fixture, { MADDU_STATE_ROOT: real }); } catch (e) { b = e.message; }
    const c = receipts.resolveStateRootSync(fixture, { MADDU_STATE_ROOT: real });
    ok('1 all three resolvers refuse the foreign target (paths, _resolve, receipts)', /different repository/.test(a || '') && /different repository/.test(b || '') && c === null, JSON.stringify({ a, b, c }));
    const kin = (await readFile(join(LIB, 'state-root-kinship.mjs'), 'utf8')).replace(/\r\n/g, '\n');
    const want = kin.slice(kin.indexOf('const isDirSync'), kin.indexOf('// The refusal every resolver throws')).replace(/^export /gm, '').trimEnd();
    const res = (await readFile(join(ROOT, 'commands', '_resolve.mjs'), 'utf8')).replace(/\r\n/g, '\n');
    const mark = res.indexOf('VERBATIM COPY');
    const copy = mark < 0 ? '' : res.slice(res.indexOf('\nconst isDirSync', mark) + 1, res.indexOf('// ── end of copy ──')).trimEnd();
    ok('1 commands/_resolve.mjs carries a byte-identical copy of the kinship check', copy === want && copy.length > 500, `${copy.length} vs ${want.length}`);

    const plain = await makeRepo('plain', { withGit: false });
    const r2 = cli(plain, ['correct', 'a non-git fixture correction'], { MADDU_STATE_ROOT: real });
    ok('1 a non-git folder with its own .maddu/ is refused too (kinship unprovable)',
      r2.status !== 0 && /different repository/i.test(r2.out) && (await allEvents(real)) === before.ev, r2.out);

    let threw = null;
    try { await paths.resolveRoots(fixture, { MADDU_STATE_ROOT: real }); } catch (e) { threw = e.message; }
    ok('1 resolveRoots throws for a foreign target', threw && /different repository/i.test(threw), threw);
    const own = await paths.resolveRoots(fixture, {});
    ok('1 without the variable the fixture resolves to itself', own?.workRoot === own?.stateRoot && own?.redirected === false, JSON.stringify(own));
  }

  // ── 2 the documented use still works ──
  {
    const primary = await makeRepo('primary');
    const wt = await mkdtemp(join(tmpdir(), 'maddu-iso-wt-'));
    temps.push(wt);
    await rm(wt, { recursive: true, force: true });
    git(primary, 'worktree', 'add', '-q', wt, '-b', 'side');
    // a worktree with no .maddu/ of its own needs a marker to be found; the
    // pointer file is how such a worktree names its primary
    await writeFile(join(wt, '.maddu-state-root'), primary + '\n');
    const r = cli(wt, ['correct', 'from a bare worktree'], { MADDU_STATE_ROOT: primary });
    ok('2 a linked worktree (pointer, no .maddu/) is redirected to its primary', r.status === 0 && (await corrections(primary)) === 1, r.out);

    const wt2 = await mkdtemp(join(tmpdir(), 'maddu-iso-wt2-'));
    temps.push(wt2);
    await rm(wt2, { recursive: true, force: true });
    git(primary, 'worktree', 'add', '-q', wt2, '-b', 'side2');
    await mkdir(join(wt2, '.maddu', 'events'), { recursive: true });
    const r2 = cli(wt2, ['correct', 'from a worktree with its own .maddu'], { MADDU_STATE_ROOT: primary });
    ok('2 a linked worktree with its own .maddu/ is redirected (the way a session works from a worktree)',
      r2.status === 0 && (await corrections(primary)) === 2 && (await corrections(wt2)) === 0, r2.out);
    const resolveMod = await import(pathToFileURL(join(ROOT, 'commands', '_resolve.mjs')).href);
    const receipts = await lib('invocation-receipts.mjs');
    const key = (p) => (p ? resolve(p).toLowerCase() : p);
    const three = [(await paths.resolveRoots(wt2, { MADDU_STATE_ROOT: primary }))?.stateRoot, await resolveMod.findStateRoot(wt2, { MADDU_STATE_ROOT: primary }), receipts.resolveStateRootSync(wt2, { MADDU_STATE_ROOT: primary })];
    ok('2 all three resolvers agree on the worktree\'s primary', three.every((p) => key(p) === key(primary)), JSON.stringify(three));

    if (process.platform === 'win32') {
      const swapped = primary.replace(/[a-z]/g, (c) => c.toUpperCase());
      const r3 = await paths.resolveRoots(wt2, { MADDU_STATE_ROOT: swapped });
      ok('2 the same target in other letter case is the same repository (Windows)', r3?.redirected === true, JSON.stringify(r3));
    }
  }

  // ── 3 the runner starts suites hermetically ──
  {
    const src3 = await selfTestSource();
    const seen = join(src3, 'env-seen.json');
    await writeFile(join(src3, 'scripts', 'test', 'pr1-pass.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify({ state: process.env.MADDU_STATE_ROOT ?? null, session: process.env.MADDU_SESSION_ID ?? null }));\n`);
    const st = spawnSync(NODE, [join(src3, 'bin', 'maddu.mjs'), 'self-test', '--profile', 'quick', '--only', 'pr1-pass', '--json'],
      { cwd: src3, encoding: 'utf8', timeout: 300000, env: hermeticEnv({ MADDU_STATE_ROOT: src3, MADDU_SESSION_ID: 'ses_20270102000000_abcdef' }) });
    let got = null; try { got = JSON.parse(await readFile(seen, 'utf8')); } catch {}
    ok('3 a suite started by maddu self-test sees neither MADDU_STATE_ROOT nor MADDU_SESSION_ID (run for real)',
      got && got.state === null && got.session === null, JSON.stringify(got) + ' ' + stripAnsi((st.stdout || '') + (st.stderr || '')).slice(0, 300));
    const src = await readFile(join(HERE, '_self-test-runner.mjs'), 'utf8');
    const spawnBlock = (src.match(/spawn\(process\.execPath, task\.args, \{[\s\S]*?\}\);/) || [''])[0];
    // No runnable fixture: a suite file added to scripts/test while the
    // harness reads that folder would change the tree under a running suite.
    ok('3 the self-test runner spawns each suite with hermeticEnv()',
      /import \{ hermeticEnv \} from '\.\/_hermetic-env\.mjs'/.test(src) && /env:\s*hermeticEnv\(\)/.test(spawnBlock) && !/\.\.\.process\.env/.test(spawnBlock), spawnBlock);
  }

  // ── 4 the miner ──
  {
    const ls = await lib('learn-spine.mjs');
    let n = 0;
    const ev = (gateId, okv, workRoot) => ({ id: `evt_20270102000000_${String(++n).padStart(6, '0')}`, ts: new Date(Date.now() + n * 1000).toISOString(), type: 'GATE_RAN', actor: null, data: { gateId, ok: okv, status: okv ? 'pass' : 'fail', severity: 'warn', ...(workRoot === undefined ? {} : { workRoot }) } });
    const A = resolve(tmpdir(), 'iso-own'), T = resolve(tmpdir(), 'iso-test');
    const cross = ls.mineGateArcs([ev('g1', false, T), ev('g1', true, A)]);
    ok('4 a failure in one checkout is not recovered by a pass in another', cross.arcs.length === 0 && cross.unresolvedFails === 1, JSON.stringify(cross.perGate));
    const same = ls.mineGateArcs([ev('g1', false, T), ev('g1', false, A), ev('g1', true, A)]);
    ok('4 a failure and a pass in the same checkout pair', same.arcs.length === 1 && same.arcs[0].fail.data.workRoot === A && same.unresolvedFails === 1, JSON.stringify(same.perGate));
    const legacy = ls.mineGateArcs([ev('g1', false), ev('g1', true)]);
    ok('4 events without a recorded root pair with each other (pre-field spines)', legacy.arcs.length === 1);
    const isOwn = (wr) => !wr || wr === A;
    const mixed = [ev('g2', false, T), ev('g2', true, T), ev('g3', false, A), ev('g3', true, A)];
    const c1 = ls.spineCandidates(mixed);
    const c2 = ls.spineCandidates(mixed, { isOwnRoot: isOwn });
    ok('4 spineCandidates with isOwnRoot drops a foreign checkout\'s arcs', c1.length === 2 && c2.length === 1 && c2[0].tool === 'gate:g3', JSON.stringify(c2.map((c) => c.tool)));
    const gOwn = ls.mineGateArcs(mixed, { isOwnRoot: isOwn });
    ok('4 mineGateArcs with isOwnRoot does not even see the foreign gate', gOwn.gatesSeen === 1 && !gOwn.perGate.g2, JSON.stringify(gOwn.perGate));

    const primary = await makeRepo('own');
    const other = await makeRepo('other');
    const wt = await mkdtemp(join(tmpdir(), 'maddu-iso-ownwt-'));
    temps.push(wt);
    await rm(wt, { recursive: true, force: true });
    git(primary, 'worktree', 'add', '-q', wt, '-b', 'ownwt');
    const inside = join(primary, '.claude', 'worktrees', 'gone-now');
    const events = [primary, inside, wt, other, join(tmpdir(), 'maddu-iso-missing-xyz'), undefined].map((w) => ev('g', false, w));
    const pred = await paths.ownRootPredicate(primary, events);
    ok('4 ownRootPredicate: the state root, a folder inside it, a live worktree and "no root" are own',
      pred(primary) && pred(inside) && pred(wt) && pred(undefined), JSON.stringify({ p: pred(primary), i: pred(inside), w: pred(wt) }));
    ok('4 ownRootPredicate: another repository and a vanished temp folder are not', !pred(other) && !pred(join(tmpdir(), 'maddu-iso-missing-xyz')));
    if (process.platform === 'win32') ok('4 ownRootPredicate ignores letter case (Windows)', pred(primary.toUpperCase()));
    ok('4 a child folder named ..cache is inside the state root (R1 #7)', pred(join(primary, '..cache', 'wt')));

    const proto = ls.mineGateArcs([ev('constructor', false, A), ev('constructor', true, A), ev('toString', false, A)]);
    ok('4 gate ids like constructor/toString are plain keys (R1 #5)',
      proto.gatesSeen === 2 && proto.perGate.constructor?.arcs === 1 && proto.perGate.toString?.unresolvedFails === 1 && JSON.stringify(proto.perGate).includes('constructor'), JSON.stringify(proto.perGate));

    const t0 = '2027-01-02T00:00:00.000Z';
    const order = [
      { id: 'evt_20270102000000_ffffff', ts: t0, type: 'GATE_RAN', data: { gateId: 'late', ok: false, workRoot: A } },
      { id: 'evt_20270102000000_eeeeee', ts: t0, type: 'GATE_RAN', data: { gateId: 'early', ok: false, workRoot: A } },
      { id: 'evt_20270102000000_dddddd', ts: t0, type: 'GATE_RAN', data: { gateId: 'early', ok: true, workRoot: A } },
      { id: 'evt_20270102000000_000001', ts: t0, type: 'GATE_RAN', data: { gateId: 'late', ok: true, workRoot: A } },
    ];
    const ord = ls.mineGateArcs(order).arcs.map((x) => x.gateId);
    ok('4 arcs keep the input order, not the id order, within one second (R1 #6)', JSON.stringify(ord) === JSON.stringify(['early', 'late']), JSON.stringify(ord));

    const physical = await makeRepo('phys');
    const alias = join(tmpdir(), `maddu-iso-alias-${process.pid}`);
    let aliased = false;
    try { symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir'); aliased = true; temps.push(alias); } catch {}
    if (aliased) {
      const evs = [ev('j', false, alias), ev('j', true, physical)];
      const keyed = ls.mineGateArcs(evs, { rootKey: paths.rootKeyFor(evs) });
      const own2 = await paths.ownRootPredicate(physical, evs);
      ok('4 one checkout reached through a junction/symlink pairs as one (R1 #4)', keyed.arcs.length === 1 && own2(alias), JSON.stringify(keyed.perGate));
    } else ok('4 (alias fixture could not be created here — skipped, not passed)', false, 'symlink/junction creation failed');
  }

  // ── 5 learn and evolve, run for real ──
  {
    const repo = await makeRepo('e2e');
    const foreign = await makeRepo('e2e-foreign');
    const spine = await lib('spine.mjs');
    for (const sid of ['ses_1', 'ses_2']) await spine.append(repo, { type: 'SESSION_AUTO_REGISTERED', actor: sid, data: { sessionId: sid, label: sid, role: 'implementer', source: 'cli' } });
    const run = async (gateId, okv, workRoot, sid) => spine.append(repo, { type: 'GATE_RAN', actor: sid, data: { gateId, ok: okv, severity: 'warn', durationMs: 1, status: okv ? 'pass' : 'fail', workRoot } });
    for (let i = 0; i < 3; i++) {
      const sid = i % 2 === 0 ? 'ses_1' : 'ses_2';
      await run('own-flappy', false, repo, sid); await run('own-flappy', true, repo, sid);
      await run('foreign-flappy', false, foreign, sid); await run('foreign-flappy', true, foreign, sid);
      await run('crossed', false, foreign, sid); await run('crossed', true, repo, sid);
    }
    const empty = await mkdtemp(join(tmpdir(), 'maddu-iso-notranscripts-'));
    temps.push(empty);
    const d = cli(repo, ['learn', 'digest', '--spine', '--root', empty]);
    const spineEvs = await spine.readAll(repo);
    const mined = spineEvs.filter((e) => e.type === 'LEARN_MINED').at(-1);
    const digestPath = spineEvs.filter((e) => e.type === 'LEARN_DIGEST_WRITTEN').at(-1)?.data?.digestPath;
    const md = digestPath ? await readFile(join(repo, digestPath), 'utf8').catch(() => '') : '';
    ok('5 learn digest --spine offers only the own checkout\'s recoveries',
      d.status === 0 && mined?.data?.paired === 3 && /own-flappy/.test(md) && !/foreign-flappy/.test(md) && !/crossed/.test(md), `${d.out.slice(0, 200)} | ${JSON.stringify(mined?.data)}`);
    const p = cli(repo, ['evolve', 'plan', '--json']);
    let plan = null; try { plan = JSON.parse(p.stdout); } catch {}
    const flaps = (plan?.recommendations || []).filter((r) => r.detector === 'gate-flap').map((r) => JSON.stringify(r));
    ok('5 evolve plan recommends only the own checkout\'s flapping gate',
      p.status === 0 && flaps.length === 1 && /own-flappy/.test(flaps[0]), p.out.slice(0, 300) + ' | ' + flaps.join(' ').slice(0, 300));
    for (let i = 0; i < 3; i++) await run('foreign-only-fails', false, foreign, i % 2 === 0 ? 'ses_1' : 'ses_2');
    const p2 = cli(repo, ['evolve', 'plan', '--json']);
    let plan2 = null; try { plan2 = JSON.parse(p2.stdout); } catch {}
    const all2 = JSON.stringify(plan2?.recommendations || []);
    ok('5 no evolve detector recommends anything about a foreign checkout\'s gates (R1 #3)',
      p2.status === 0 && !/foreign-only-fails|foreign-flappy|crossed/.test(all2) && /own-flappy/.test(all2), all2.slice(0, 400));
  }
}

main()
  .catch((err) => { console.error('spine-isolation: harness error', err); failed++; process.exitCode = 2; })
  .finally(async () => {
    for (const t of temps) await rm(t, { recursive: true, force: true }).catch(() => {});
    await cleanupFixtures().catch(() => {});
    console.log(`spine-isolation: ${passed} passed, ${failed} failed`);
    if (failed && !process.exitCode) process.exitCode = 1;
  });

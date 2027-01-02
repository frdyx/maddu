#!/usr/bin/env node
// slice-evidence (v1.164.0, C4) — `slice-stop --evidence <path>`.
//
// A slice-stop can name review artifacts (screenshots, videos, state charts,
// logs). Each is checked to be a regular file inside the checkout, hashed by
// descriptor, and recorded in SLICE_STOP `data.evidence` as
// { path, sha256, bytes, kind }. A recorded hash is version identity, never
// proof: evidence must not count as a deliverable for reflect, the
// completion-claim gate or the autonomy scorer.
//
// Rows 1–8 are new behaviour (red on v1.163.2). Rows 9–12 guard what already
// holds and are protected by mutation controls. Rows a platform cannot run
// say "not run" and count as neither pass nor fail.
//
// Exit codes: 0 = OK, 1 = assertion failed, 2 = harness error.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticEnv } from './_hermetic-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '..', '..');
const CLI = join(SRC, 'bin', 'maddu.mjs');
const LIB = join(SRC, 'template', 'maddu', 'runtime', 'lib');
const NODE = process.execPath;
const IS_WIN = process.platform === 'win32';
const lib = (name) => import(pathToFileURL(join(LIB, name)).href);
// SLICE_EVIDENCE_ROWS=2,5 runs only those row groups (mutation controls use it).
const ONLY = process.env.SLICE_EVIDENCE_ROWS ? new Set(process.env.SLICE_EVIDENCE_ROWS.split(',').map((x) => x.trim())) : null;
const want = (n) => !ONLY || ONLY.has(String(n));

let passed = 0, failed = 0, notRun = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra && !cond ? ` - ${String(extra).slice(0, 400)}` : ''}`);
  if (cond) passed++; else failed++;
}
function skip(name, why) { console.log(`  [NOT RUN] ${name} - ${why}`); notRun++; }

const temps = [];
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*m/g, '');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}
async function makeRepo(tag) {
  const repo = await mkdtemp(join(tmpdir(), `maddu-evd-${tag}-`));
  temps.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'fixture\n');
  await writeFile(join(repo, '.gitignore'), '.maddu/\n');
  git(repo, 'add', 'README.md', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'init');
  mkdirSync(join(repo, '.maddu', 'events'), { recursive: true });
  mkdirSync(join(repo, '.maddu', 'config'), { recursive: true });
  return repo;
}
function cli(cwd, args, env = {}) {
  const r = spawnSync(NODE, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 120000, env: hermeticEnv(env) });
  if (r.error) throw r.error;
  return { status: r.status, out: stripAnsi((r.stdout || '') + (r.stderr || '')) };
}
function register(repo, env = {}) {
  const r = cli(repo, ['session', 'register', '--runtime', 'claude-code', '--role', 'implementer', '--label', 'evidence fixture'], env);
  const m = r.out.match(/ses_\d{14}_[0-9a-f]{6}/);
  if (!m) throw new Error(`session register gave no id: ${r.out}`);
  return m[0];
}
async function events(repo) { return (await lib('spine.mjs')).readAll(repo); }
async function lastStop(repo) { return (await events(repo)).filter((e) => e.type === 'SLICE_STOP').pop() || null; }

// The keys a v1.163.2 slice-stop wrote. A stop without --evidence must keep
// exactly these, so spines and readers written before C4 see nothing new.
const V1632_KEYS = ['action', 'deliverables', 'gates', 'learnings', 'next', 'paths', 'reason', 'risk', 'summary', 'targets'];

async function main() {
  const evidenceLib = await lib('evidence.mjs').catch(() => null);

  // ── 1 recording ────────────────────────────────────────────────────────────
  const repo = await makeRepo('main');
  const sid = register(repo);
  mkdirSync(join(repo, 'shots'), { recursive: true });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
  const log = Buffer.from('run log line\n');
  writeFileSync(join(repo, 'shots', 'login-shot.png'), png);
  writeFileSync(join(repo, 'run.log'), log);
  if (want(1)) {
  {
    const r = cli(repo, ['slice-stop', '--session', sid, '--no-git-diff', '--summary', 'evidence fixture stop', '--evidence', 'shots/login-shot.png,run.log']);
    const ev = await lastStop(repo);
    const e = ev && ev.data && ev.data.evidence;
    ok('1 --evidence a,b records both files in data.evidence', r.status === 0 && Array.isArray(e) && e.length === 2, r.out);
    ok('1 each entry has the independently computed sha256, bytes and kind, in the order given',
      Array.isArray(e) && e[0].path === 'shots/login-shot.png' && e[0].sha256 === sha(png) && e[0].bytes === png.length && e[0].kind === 'image'
      && e[1].path === 'run.log' && e[1].sha256 === sha(log) && e[1].bytes === log.length && e[1].kind === 'text', JSON.stringify(e));
    const d = ev && ev.data && ev.data.deliverables;
    ok('1 evidence is not counted into deliverables (nothing declared, nothing verified)', d && d.declared === 0 && d.verified === 0, JSON.stringify(d));
  }
  {
    const r = cli(repo, ['slice-stop', '--session', sid, '--no-git-diff', '--summary', 'repeated flag', '--evidence', 'run.log', '--evidence', 'shots/login-shot.png', '--evidence', './run.log']);
    const e = (await lastStop(repo))?.data?.evidence;
    ok('1 the repeated form works and a duplicate (same real path) collapses',
      r.status === 0 && Array.isArray(e) && e.length === 2 && e[0].path === 'run.log' && e[1].path === 'shots/login-shot.png', r.out + JSON.stringify(e));
  }
  if (IS_WIN) {
    const r = cli(repo, ['slice-stop', '--session', sid, '--no-git-diff', '--summary', 'case variant', '--evidence', 'run.log,RUN.LOG']);
    const e = (await lastStop(repo))?.data?.evidence;
    ok('1 a case variant of the same file collapses (Windows)', r.status === 0 && Array.isArray(e) && e.length === 1 && e[0].path === 'run.log', r.out + JSON.stringify(e));
  } else skip('1 a case variant of the same file collapses', 'Windows only');
  {
    const r = cli(repo, ['slice-stop', '--session', sid, '--no-git-diff', '--summary', 'no evidence flag']);
    const ev = await lastStop(repo);
    ok('1 without the flag the event has no evidence key and exactly the v1.163.2 keys',
      r.status === 0 && ev && !('evidence' in ev.data) && JSON.stringify(Object.keys(ev.data).sort()) === JSON.stringify(V1632_KEYS), JSON.stringify(Object.keys(ev?.data || {})));
  }

  }

  // ── 2 refusals: specific reason, exit 2, nothing appended ──────────────────
  if (want(2)) {
  // --slice-id is set so both gate runs (slice-scope, completion-claim) would
  // otherwise emit GATE_RAN: validation must happen before them.
  const outside = await mkdtemp(join(tmpdir(), 'maddu-evd-outside-'));
  temps.push(outside);
  writeFileSync(join(outside, 'secret-shot.png'), png);
  const sibling = repo + '2';
  mkdirSync(sibling, { recursive: true });
  temps.push(sibling);
  writeFileSync(join(sibling, 'x.png'), png);
  mkdirSync(join(repo, 'adir'), { recursive: true });
  const many = [];
  for (let i = 0; i < 33; i++) { const n = `shots/m${i}.png`; writeFileSync(join(repo, n), Buffer.from([i])); many.push(n); }
  writeFileSync(join(repo, '.env.local'), 'x');
  const refusals = [
    ['a missing file', ['--evidence', 'nope.png'], /no such file/],
    ['a directory', ['--evidence', 'adir'], /a directory/],
    ['a file outside the checkout', ['--evidence', join(outside, 'secret-shot.png')], /outside the checkout/],
    ['a sibling-prefix path (repo2 is not inside repo)', ['--evidence', join(sibling, 'x.png')], /outside the checkout/],
    ['33 files', ['--evidence', many.join(',')], /at most 32/],
    ['--evidence with no value', ['--evidence'], /needs a path/],
    ['a secret-looking name', ['--evidence', '.env.local'], /looks like a secret/],
  ];
  let linkMade = false;
  try { symlinkSync(join(outside, 'secret-shot.png'), join(repo, 'out-link.png'), 'file'); linkMade = true; } catch { /* no symlink privilege */ }
  if (linkMade) refusals.push(['a symlink that points outside', ['--evidence', 'out-link.png'], /outside the checkout/]);
  else skip('2 a symlink that points outside is refused', 'this account cannot create file symlinks');
  let aliasMade = false;
  try { symlinkSync(join(repo, '.env.local'), join(repo, 'alias.png'), 'file'); aliasMade = true; } catch { /* no symlink privilege */ }
  if (aliasMade) refusals.push(['a harmless-looking link to a secret-named file', ['--evidence', 'alias.png'], /looks like a secret/]);
  else skip('2 a harmless-looking link to a secret-named file is refused', 'this account cannot create file symlinks');
  // A Windows 8.3 short name is an alias that needs no symlink right.
  writeFileSync(join(repo, 'credentials-long-name.txt'), 'x');
  if (IS_WIN && existsSync(join(repo, 'CREDEN~1.TXT'))) refusals.push(['an 8.3 short name for a secret-named file', ['--evidence', 'CREDEN~1.TXT'], /looks like a secret/]);
  else skip('2 an 8.3 short name for a secret-named file is refused', 'no 8.3 names on this volume (or not Windows)');
  let junctionMade = false;
  try { symlinkSync(outside, join(repo, 'out-dir'), IS_WIN ? 'junction' : 'dir'); junctionMade = true; } catch { /* ignore */ }
  if (junctionMade) refusals.push([IS_WIN ? 'a junction that points outside' : 'a directory link that points outside', ['--evidence', 'out-dir/secret-shot.png'], /outside the checkout/]);
  else skip('2 a junction that points outside is refused', 'could not create one');
  if (IS_WIN) {
    refusals.push(['a Windows device name (NUL)', ['--evidence', 'NUL'], /device name/]);
    refusals.push(['a device name with an extension (con.txt)', ['--evidence', 'shots/con.txt'], /device name/]);
    refusals.push(['a namespace path', ['--evidence', '\\\\?\\' + join(repo, 'run.log')], /UNC and device paths/]);
    refusals.push(['a UNC path', ['--evidence', '\\\\localhost\\c$\\x.png'], /UNC and device paths/]);
    refusals.push(['an alternate data stream', ['--evidence', 'run.log:hidden'], /alternate data streams/]);
    refusals.push(['a drive-relative stream form (a:payload)', ['--evidence', 'a:payload'], /drive-relative/]);
    refusals.push(['a drive-relative path (C:run.log)', ['--evidence', repo.slice(0, 1) + ':run.log'], /drive-relative/]);
  } else skip('2 Windows device, namespace, UNC and stream forms are refused', 'Windows only');
  if (process.env.MADDU_TEST_OTHER_DRIVE) refusals.push(['a file on another drive', ['--evidence', process.env.MADDU_TEST_OTHER_DRIVE], /outside the checkout/]);
  else skip('2 a file on another drive is refused', 'set MADDU_TEST_OTHER_DRIVE to a file on another drive to run it');
  for (const [name, args, reason] of refusals) {
    const before = (await events(repo)).length;
    const r = cli(repo, ['slice-stop', '--session', sid, '--no-git-diff', '--slice-id', 'evd-slice', '--summary', 'should be refused', ...args]);
    const after = (await events(repo)).length;
    ok(`2 ${name} is refused with its reason, exit 2, and nothing appended`, r.status === 2 && reason.test(r.out) && after === before,
      `status=${r.status} appended=${after - before} out=${r.out}`);
  }

  }

  // ── 3 `..cache` is a name inside the root, not a parent ────────────────────
  if (want(3)) {
  {
    mkdirSync(join(repo, '..cache'), { recursive: true });
    writeFileSync(join(repo, '..cache', 'x.png'), png);
    const r = cli(repo, ['slice-stop', '--session', sid, '--no-git-diff', '--summary', 'dotdot name', '--evidence', '..cache/x.png']);
    const e = (await lastStop(repo))?.data?.evidence;
    ok('3 ..cache/x.png inside the root is accepted', r.status === 0 && e && e[0].path === '..cache/x.png', r.out);
  }

  }

  // ── 4 linked worktree: the worktree's file, the primary's spine ────────────
  if (want(4)) {
  {
    const primary = await makeRepo('primary');
    const psid = register(primary);
    const wt = await mkdtemp(join(tmpdir(), 'maddu-evd-wt-'));
    temps.push(wt);
    await rm(wt, { recursive: true, force: true });
    git(primary, 'worktree', 'add', '-q', wt, '-b', 'side');
    await writeFile(join(wt, '.maddu-state-root'), primary + '\n');
    const only = Buffer.from('only in the worktree\n');
    writeFileSync(join(wt, 'wt-only.log'), only);
    const r = cli(wt, ['slice-stop', '--session', psid, '--no-git-diff', '--summary', 'from the worktree', '--evidence', 'wt-only.log'], { MADDU_STATE_ROOT: primary });
    const e = (await lastStop(primary))?.data?.evidence;
    ok('4 from a linked worktree the event lands in the primary spine with the worktree file\'s hash and bytes',
      r.status === 0 && e && e[0].path === 'wt-only.log' && e[0].sha256 === sha(only) && e[0].bytes === only.length
      && !existsSync(join(primary, 'wt-only.log')), r.out);
  }

  }

  // ── 5 library: caps, growth, replacement, non-regular files ────────────────
  if (want(5)) {
  const outsideLib = await mkdtemp(join(tmpdir(), 'maddu-evd-outlib-'));
  temps.push(outsideLib);
  if (!evidenceLib) {
    ok('5 lib/evidence.mjs exists', false, 'not found');
  } else {
    const { hashEvidence, resolveEvidencePath, collectEvidence } = evidenceLib;
    for (const n of ['.envbackup', 'credentials-prod', 'id_rsa_backup', 'server.pem', 'api.key']) writeFileSync(join(repo, n), 'x');
    const secretNames = ['.envbackup', 'credentials-prod', 'id_rsa_backup', 'server.pem', 'api.key'].filter((n) => resolveEvidencePath(repo, n).ok);
    ok('5 secret-looking names match the documented globs (.env*, credentials*, id_rsa*, *.pem, *.key)', secretNames.length === 0, secretNames.join(', '));
    const f = join(repo, 'cap.bin');
    writeFileSync(f, Buffer.alloc(10, 7));
    const real = resolveEvidencePath(repo, 'cap.bin').real;
    const capped = await hashEvidence(real, { maxBytes: 5 });
    ok('5 a file over maxBytes is refused', capped.ok === false && /larger than 5 bytes/.test(capped.reason), JSON.stringify(capped));
    const grown = await hashEvidence(real, { hooks: { afterChunk: (() => { let once = false; return () => { if (!once) { once = true; appendFileSync(real, 'more'); } }; })() } });
    ok('5 a file that grows while it is hashed is refused', grown.ok === false && /changed while it was being hashed/.test(grown.reason), JSON.stringify(grown));
    writeFileSync(join(repo, 'swap.bin'), 'other content, other size');
    const replaced = await hashEvidence(real, { hooks: { beforeOpen: () => renameSync(join(repo, 'swap.bin'), real) } });
    ok('5 a file replaced between the pre-open check and the open is refused', replaced.ok === false && /replaced before it could be read/.test(replaced.reason), JSON.stringify(replaced));
    writeFileSync(real, Buffer.alloc(10, 7));
    const rewritten = await hashEvidence(real, { hooks: { afterChunk: () => { writeFileSync(real, Buffer.alloc(10, 9)); const t = new Date(Date.now() + 10000); utimesSync(real, t, t); } } });
    ok('5 a same-size rewrite while hashing is refused by the end-of-read check', rewritten.ok === false && /changed while it was being hashed/.test(rewritten.reason), JSON.stringify(rewritten));
    // A parent directory redirected outside the root after the containment
    // check: the opened file is not the one that was checked.
    mkdirSync(join(repo, 'sub'), { recursive: true });
    writeFileSync(join(repo, 'sub', 'x.png'), png);
    mkdirSync(join(outsideLib, 'sub'), { recursive: true });
    writeFileSync(join(outsideLib, 'sub', 'x.png'), Buffer.from('outside bytes'));
    const checked = resolveEvidencePath(repo, 'sub/x.png');
    renameSync(join(repo, 'sub'), join(repo, 'sub-moved'));
    let redirected = false;
    try { symlinkSync(join(outsideLib, 'sub'), join(repo, 'sub'), IS_WIN ? 'junction' : 'dir'); redirected = true; } catch { /* ignore */ }
    if (redirected && checked.ok) {
      const esc = await hashEvidence(checked.real, { expected: checked.identity });
      ok('5 a parent directory redirected outside after the containment check is refused', esc.ok === false && /replaced before it could be read/.test(esc.reason), JSON.stringify(esc));
    } else skip('5 a parent directory redirected outside after the containment check is refused', 'could not create the redirect');
    const whole = await collectEvidence(repo, 'run.log', { maxBytes: 4 });
    ok('5 collectEvidence passes the byte cap through', whole.ok === false && /larger than 4 bytes/.test(whole.reason), JSON.stringify(whole));
    if (!IS_WIN) {
      const fifo = join(repo, 'pipe.fifo');
      const mk = spawnSync('mkfifo', [fifo]);
      if (mk.status === 0) {
        const t0 = Date.now();
        const rf = await hashEvidence(fifo);
        ok('5 a FIFO is refused without blocking', rf.ok === false && /not a regular file/.test(rf.reason) && Date.now() - t0 < 5000, JSON.stringify(rf));
        const viaFlag = await collectEvidence(repo, 'pipe.fifo');
        ok('5 a FIFO named on the flag is refused', viaFlag.ok === false && /not a regular file/.test(viaFlag.reason), JSON.stringify(viaFlag));
      } else skip('5 a FIFO is refused without blocking', 'mkfifo unavailable');
      const dn = await hashEvidence('/dev/null');
      ok('5 /dev/null is refused as not a regular file', dn.ok === false && /not a regular file/.test(dn.reason), JSON.stringify(dn));
    } else {
      skip('5 a FIFO is refused without blocking', 'POSIX only (row 2 covers Windows device names)');
      skip('5 /dev/null is refused as not a regular file', 'POSIX only');
    }
  }

  }

  // ── 6 kind table ───────────────────────────────────────────────────────────
  if (want(6)) {
  if (evidenceLib) {
    const k = evidenceLib.evidenceKind;
    const table = { 'a.PNG': 'image', 'a.svg': 'image', 'a.mp4': 'video', 'a.webm': 'video', 'a.md': 'text', 'a.csv': 'text',
      'a.json': 'data', 'a.yml': 'data', 'a.html': 'data', 'a.bin': 'other', 'noext': 'other' };
    const wrong = Object.entries(table).filter(([f, want]) => k(f) !== want);
    ok('6 the kind table maps each extension class as documented', wrong.length === 0, JSON.stringify(wrong));
  }

  }

  // ── 8 contract ─────────────────────────────────────────────────────────────
  if (want(8)) {
  {
    const es = await lib('event-schema.mjs');
    ok('8 SLICE_STOP lists evidence as an optional array', es.EVENT_SCHEMA?.SLICE_STOP?.data?.evidence === 'array?' || /evidence: 'array\?'/.test(readFileSync(join(LIB, 'event-schema.mjs'), 'utf8')));
    // evidence arrived in contract 1.25.0; later additive bumps keep it.
    const atLeast = (v, min) => { const a = String(v).split('.').map(Number), b = min.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i]; } return true; };
    ok('8 the event contract is 1.25.0 or later', atLeast(es.EVENT_CONTRACT_VERSION, '1.25.0'), es.EVENT_CONTRACT_VERSION);
    const base = JSON.parse(readFileSync(join(here, '__fixtures__', 'event-contract-baseline.json'), 'utf8'));
    ok('8 the committed baseline is the current contract', base.version === es.EVENT_CONTRACT_VERSION, base.version + ' vs ' + es.EVENT_CONTRACT_VERSION);
  }

  }

  // ── 9 evidence is not proof ────────────────────────────────────────────────
  if (want(9)) {
  {
    const reflect = await lib('reflect.mjs');
    const autonomy = await lib('autonomy.mjs');
    const now = Date.now();
    const evd = [{ path: 'shots/login-shot.png', sha256: sha(png), bytes: png.length, kind: 'image' }];
    const stop = (i) => ({ id: `evt_fixture_${i}`, type: 'SLICE_STOP', ts: new Date(now - (3 - i) * 60000).toISOString(), lane: 'ui', actor: 'ses_fixture',
      data: { summary: 'login page should work now', action: null, targets: [], paths: [], gates: [], learnings: [], next: [], reason: null, risk: null,
        deliverables: { declared: 0, verified: 0, missing: [] }, evidence: evd } });
    const verdict = reflect.evaluateStop([], stop(0));
    ok('9 a hedged stop with only evidence is flagged by reflect.evaluateStop', verdict.flagged === true && verdict.kind === 'hedged', JSON.stringify(verdict));
    const three = [stop(0), stop(1), stop(2)];
    const gate = (await import(pathToFileURL(join(SRC, 'template', 'maddu', 'runtime', 'gates', 'builtin', 'completion-claim.mjs')).href)).default;
    const g = await gate.run({ repoRoot: repo, spine: { readAll: async () => three } });
    ok('9 three stored hedged stops carrying evidence cross the completion-claim threshold', g.ok === false && /LIVE pattern/.test(g.message), g.message);
    const outs = autonomy.classifyOutcomes(three);
    ok('9 the autonomy scorer counts no proof for them', outs.length === 3 && outs.every((o) => o.verified === 0 && o.hedgedNoProof === true && o.outcome === 'dirty'), JSON.stringify(outs[0]));
  }

  }

  // ── 10 the bridge never stores client-supplied evidence ────────────────────
  if (want(10)) {
  {
    const srv = await import(pathToFileURL(join(SRC, 'template', 'maddu', 'runtime', 'server.js')).href);
    const TOKEN = 'a'.repeat(64);
    const fix = await makeRepo('bridge');
    const res = { statusCode: 200, body: null, writeHead(s) { this.statusCode = s; return this; }, end(b) { this.body = b ?? null; }, setHeader() {}, on() {} };
    const body = { sessionId: 'ses_fixture_000001', summary: 'bridge stop', evidence: [{ path: 'forged.png', sha256: '0'.repeat(64), bytes: 1, kind: 'image' }] };
    const chunks = [Buffer.from(JSON.stringify(body))];
    const req = { method: 'POST', url: '/bridge/slice-stop', headers: { host: '127.0.0.1', 'x-maddu-bridge-token': TOKEN }, on() {},
      async *[Symbol.asyncIterator]() { for (const c of chunks) yield c; } };
    await srv.handleRequest(req, res, { active: 'fix', workspaces: new Map([['fix', fix]]), legacy: false }, { host: '127.0.0.1', port: 0, bridgeToken: TOKEN, cockpitDir: SRC });
    const ev = await lastStop(fix);
    ok('10 POST /bridge/slice-stop with a forged evidence array stores no evidence', res.statusCode < 300 && ev && ev.data.summary === 'bridge stop' && !('evidence' in ev.data),
      `status=${res.statusCode} body=${res.body}`);
  }

  }

  // ── 11 an existing spine stays as it was ───────────────────────────────────
  if (want(11)) {
  {
    // The fixture was written by the v1.163.2 CLI (two slice-stops).
    const old = await makeRepo('old');
    const FX = join(here, '__fixtures__', 'slice-evidence-v1.163.2-spine');
    for (const n of ['000000000001.ndjson', 'identity.json']) copyFileSync(join(FX, n), join(old, '.maddu', 'events', n));
    const osid = 'ses_20270101000000_abcdef';
    const seg = () => readFileSync(join(old, '.maddu', 'events', '000000000001.ndjson'), 'utf8');
    const verify = () => cli(old, ['spine', 'verify', '--json']);
    const v1 = verify();
    const prefix = seg();
    writeFileSync(join(old, 'a.png'), png);
    const appended = cli(old, ['slice-stop', '--session', osid, '--no-git-diff', '--summary', 'a new stop with evidence', '--evidence', 'a.png']);
    const newStop = await lastStop(old);
    ok('11 a stop with evidence appends to the v1.163.2 spine', appended.status === 0 && newStop && newStop.data.summary === 'a new stop with evidence' && Array.isArray(newStop.data.evidence), appended.out);
    const v2 = verify();
    const parse = (o) => { try { return JSON.parse(o.out.slice(o.out.indexOf('{'))); } catch { return null; } };
    const j1 = parse(v1), j2 = parse(v2);
    ok('11 spine verify gives the same result before and after a stop with evidence', v1.status === 0 && v2.status === v1.status
      && j1 && j2 && JSON.stringify(j1.issues || []) === JSON.stringify(j2.issues || []), `${v1.out}\n---\n${v2.out}`);
    ok('11 the events written before are byte-for-byte unchanged', seg().startsWith(prefix));
    const projections = await lib('projections.mjs');
    const proj = await projections.project(old);
    const olds = (proj.sliceStops || []).filter((s) => /old stop$/.test(s.summary || ''));
    ok('11 the v1.163.2 stops project with no evidence field', olds.length === 2 && olds.every((s) => !('evidence' in s)), JSON.stringify(olds));
  }

  }

  // ── 12 what travels (documented, pinned) ───────────────────────────────────
  if (want(12)) {
  {
    const otel = await lib('otel.mjs');
    if (!(await events(repo)).some((e) => e.type === 'SLICE_STOP' && e.data.evidence)) {
      cli(repo, ['slice-stop', '--session', sid, '--no-git-diff', '--summary', 'evidence fixture stop', '--evidence', 'shots/login-shot.png,run.log']);
    }
    const ev = (await events(repo)).filter((e) => e.type === 'SLICE_STOP' && e.data.evidence).shift();
    const rec = ev ? JSON.stringify(otel.toLogRecord(ev, '1')) : '';
    ok('12 the OTEL export of a stop with evidence carries its paths and hashes', rec.includes('shots/login-shot.png') && rec.includes(sha(png)));
    const search = await lib('search.mjs');
    const hits = await search.search(repo, 'login-shot', { kinds: ['slice'] });
    const list = Array.isArray(hits) ? hits : (hits.results || hits.hits || []);
    ok('12 search finds a stop by an evidence file name', list.some((h) => JSON.stringify(h).includes('evidence fixture stop')), JSON.stringify(hits).slice(0, 300));
  }

  }

  console.log('');
  console.log(`slice-evidence: ${passed} pass - ${failed} fail - ${notRun} not run`);
  if (failed > 0) return 1;
  console.log('slice-evidence OK');
  return 0;
}

let code = 2;
try { code = await main(); } catch (err) { console.error(`harness error: ${err.stack || err.message}`); code = 2; }
finally { for (const t of temps) await rm(t, { recursive: true, force: true }).catch(() => {}); }
process.exit(code);

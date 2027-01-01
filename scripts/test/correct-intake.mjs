#!/usr/bin/env node
// correct-intake (v1.161.0, corrections-become-checks slice C1) — the
// operator's correction gets its first producer.
//
// THE GAP THIS GUARDS (present through v1.160.1)
// ─────────────────────────────────────────────
// OPERATOR_FEEDBACK was registered in v1.157.0 with no producer: a correction
// the operator gave an agent lived only in that conversation, and nothing on
// the spine said it was ever acted on. `maddu correct` records it (the text in
// .maddu/feedback/<sha256>.md, only its digest on the spine), keeps it OPEN
// until a disposition closes it (eliminated by a commit, kept as prose, or
// rejected), and never lets the free text reach telemetry.
//
// Rows (plan docs/rfc/2027-01-01-c1-correction-intake-plan.md §Tests):
//   1 record round-trip · 2 dedupe · 3 resolve eliminated · 4 replace ·
//   5 prose/rejected · 6 status --verify · 7 host kinds · 8 worktree ·
//   9 orient line · 10 disposition active · 11 privacy · 12 witness
//   classification through real dispatch · 13 concurrent resolve ·
//   14 concurrent identical writes · R* rejection rows.
//
// Exit codes: 0 = OK, 1 = assertion failed, 2 = harness error.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticEnv } from './_hermetic-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const CLI = join(ROOT, 'bin', 'maddu.mjs');
const LIB = join(ROOT, 'template', 'maddu', 'runtime', 'lib');
const spine = await import(pathToFileURL(join(LIB, 'spine.mjs')).href);
const disp = await import(pathToFileURL(join(LIB, 'event-dispositions.mjs')).href);

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra ? ` - ${extra}` : ''}`);
  if (cond) passed++; else failed++;
}

const temps = [];
const sha256 = (buf) => 'sha256:' + createHash('sha256').update(buf).digest('hex');

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

async function makeRepo(tag = 'c1') {
  const repo = await mkdtemp(join(tmpdir(), `maddu-${tag}-`));
  temps.push(repo);
  git(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'README.md'), 'fixture\n');
  git(repo, 'add', 'README.md');
  git(repo, 'commit', '-q', '-m', 'init');
  await writeFile(join(repo, '.gitignore'), '.maddu/\n');
  await mkdir(join(repo, '.maddu', 'events'), { recursive: true });
  return repo;
}

function cli(cwd, args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', timeout: 60000, env: hermeticEnv(env) });
  if (r.error) throw r.error;
  return { status: r.status, out: stripAnsi((r.stdout || '') + (r.stderr || '')), stdout: r.stdout || '' };
}

function cliAsync(cwd, args, env = {}) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, env: hermeticEnv(env) });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (status) => res({ status, out }));
  });
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (t) => t.replace(/\x1b\[[0-9;]*m/g, '');
const feedbackDir = (repo) => join(repo, '.maddu', 'feedback');
const events = async (repo) => spine.readAll(repo);
const fb = async (repo, kind) => (await events(repo)).filter((e) => e.type === 'OPERATOR_FEEDBACK' && (!kind || e.data?.kind === kind));
const storedFiles = async (repo) => { try { return (await readdir(feedbackDir(repo))).filter((n) => n.endsWith('.md')); } catch { return []; } };
const statusJson = (repo, extra = []) => {
  const r = cli(repo, ['correct', 'status', '--json', ...extra]);
  try { return { ...r, json: JSON.parse(r.stdout) }; } catch { return { ...r, json: null }; }
};
async function fileForDigest(repo, digest) {
  const hex = String(digest || '').replace(/^sha256:/, '');
  try { return await readFile(join(feedbackDir(repo), `${hex}.md`)); } catch { return null; }
}
async function record(repo, text, extra = [], env = {}) {
  const before = (await fb(repo, 'correction')).length;
  const r = cli(repo, ['correct', text, ...extra], env);
  const after = await fb(repo, 'correction');
  return { ...r, delta: after.length - before, ev: after.length > before ? after[after.length - 1] : null };
}

async function main() {
  // ── Row 10: disposition is active ─────────────────────────────────────────
  ok('10 OPERATOR_FEEDBACK disposition is active', disp.EVENT_DISPOSITIONS.OPERATOR_FEEDBACK?.disp === 'active',
    JSON.stringify(disp.EVENT_DISPOSITIONS.OPERATOR_FEEDBACK));

  // ── Row 1: record round-trip ──────────────────────────────────────────────
  const repo = await makeRepo();
  const t1 = 'Never force-push to main.\r\nAsk first.   ';
  const r1 = await record(repo, t1);
  ok('1 record exits 0', r1.status === 0, r1.out.slice(0, 300));
  ok('1 exactly one correction event appended', r1.delta === 1 && !!r1.ev, `delta ${r1.delta}`);
  const f1 = r1.ev ? await fileForDigest(repo, r1.ev.data.digest) : null;
  ok('1 digest names a stored file whose sha256 matches', !!f1 && sha256(f1) === r1.ev.data.digest);
  ok('1 stored text is normalised (LF, trailing whitespace trimmed)', !!f1 && f1.toString('utf8') === 'Never force-push to main.\nAsk first.', JSON.stringify(f1?.toString('utf8')));
  ok('1 no text key on the event', !!r1.ev && !Object.keys(r1.ev.data).some((k) => /text|body|message|note/i.test(k)), JSON.stringify(r1.ev?.data));
  ok('1 output names the id and says open', !!r1.ev && r1.out.includes(r1.ev.id) && /\bopen\b/.test(r1.out));

  // ── Row 2: same text twice → two events, one file ─────────────────────────
  const r2 = await record(repo, t1);
  ok('2 second identical record exits 0 with a new event', r2.status === 0 && !!r2.ev && r2.ev.id !== r1.ev?.id, r2.out.slice(0, 200));
  ok('2 digests equal, one file', !!r2.ev && r2.ev.data.digest === r1.ev?.data.digest && (await storedFiles(repo)).length === 1, String((await storedFiles(repo)).length));

  // ── Row 3: resolve --eliminated <commit> ──────────────────────────────────
  const head = git(repo, 'rev-parse', 'HEAD');
  const r3 = r1.ev ? cli(repo, ['correct', 'resolve', r1.ev.id, '--eliminated', 'HEAD', '--note', 'guarded by a hook']) : { status: -1, out: 'no correction' };
  const d3 = (await fb(repo, 'disposition')).filter((e) => e.data.target === r1.ev?.id);
  ok('3 resolve exits 0 and appends one disposition', r3.status === 0 && d3.length === 1, r3.out.slice(0, 300));
  ok('3 disposition verdict is eliminated', d3[0]?.data.verdict === 'eliminated');
  const reason3 = d3[0] ? await fileForDigest(repo, d3[0].data.digest) : null;
  ok('3 reason text stores the full commit sha and the note', !!reason3 && reason3.toString('utf8') === `commit ${head}\nguarded by a hook`, JSON.stringify(reason3?.toString('utf8')));
  const s3 = statusJson(repo);
  ok('3 counts: 1 open, 1 eliminated', s3.json?.counts?.open === 1 && s3.json?.counts?.eliminated === 1, JSON.stringify(s3.json?.counts));

  // ── Row 4: second resolve refused; --replace wins, history kept ───────────
  const r4a = r1.ev ? cli(repo, ['correct', 'resolve', r1.ev.id, '--rejected', 'changed my mind']) : { status: -1, out: '' };
  ok('4 second resolve without --replace refused', r4a.status === 1 && /already resolved/i.test(r4a.out) && /--replace/.test(r4a.out), r4a.out.slice(0, 200));
  ok('4 refusal appended nothing', (await fb(repo, 'disposition')).length === 1);
  const r4b = r1.ev ? cli(repo, ['correct', 'resolve', r1.ev.id, '--prose', 'kept as guidance', '--replace']) : { status: -1, out: '' };
  ok('4 --replace appends a second disposition', r4b.status === 0 && (await fb(repo, 'disposition')).length === 2, r4b.out.slice(0, 200));
  const s4 = statusJson(repo, ['--all']);
  const item4 = s4.json?.items?.find((i) => i.id === r1.ev?.id);
  ok('4 latest disposition wins', item4?.state === 'prose', JSON.stringify(item4));
  ok('4 replaced disposition is kept and marked', Array.isArray(item4?.dispositions) && item4.dispositions.length === 2 && item4.dispositions[0].replaced === true);

  // ── Row 5: --prose and --rejected close, reason stored ────────────────────
  const r5 = await record(repo, 'Use tabs in the Makefile.');
  const r5b = r5.ev ? cli(repo, ['correct', 'resolve', r5.ev.id, '--rejected', 'the Makefile already uses tabs']) : { status: -1, out: '' };
  const d5 = (await fb(repo, 'disposition')).find((e) => e.data.target === r5.ev?.id);
  const reason5 = d5 ? await fileForDigest(repo, d5.data.digest) : null;
  ok('5 --rejected closes with the reason stored by digest', r5b.status === 0 && d5?.data.verdict === 'rejected' && reason5?.toString('utf8') === 'the Makefile already uses tabs' && sha256(reason5) === d5.data.digest, r5b.out.slice(0, 200));
  const r5c = await record(repo, 'Prefer small PRs.');
  const r5d = r5c.ev ? cli(repo, ['correct', 'resolve', r5c.ev.id, '--prose', 'kept in CLAUDE.md']) : { status: -1, out: '' };
  const d5p = (await fb(repo, 'disposition')).find((e) => e.data.target === r5c.ev?.id);
  ok('5 --prose closes', r5d.status === 0 && d5p?.data.verdict === 'prose', r5d.out.slice(0, 200));

  // ── Row 6: status --verify ────────────────────────────────────────────────
  const v0 = cli(repo, ['correct', 'status', '--verify']);
  ok('6 verify clean on an intact store exits 0', v0.status === 0, v0.out.slice(0, 300));
  const r6 = await record(repo, 'This text file will be deleted.');
  if (r6.ev) await unlink(join(feedbackDir(repo), r6.ev.data.digest.replace(/^sha256:/, '') + '.md'));
  await mkdir(feedbackDir(repo), { recursive: true });
  await writeFile(join(feedbackDir(repo), 'a'.repeat(64) + '.md'), 'orphan');
  const stale = join(feedbackDir(repo), '.tmp-1-stale');
  await writeFile(stale, 'x');
  const old = new Date(Date.now() - 2 * 3600 * 1000);
  await utimes(stale, old, old);
  const rf = await record(repo, 'Replacement char \uFFFD here.');
  if (rf.ev) {
    const p = join(feedbackDir(repo), rf.ev.data.digest.replace(/^sha256:/, '') + '.md');
    const b = await readFile(p);
    const i = b.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
    await writeFile(p, Buffer.concat([b.subarray(0, i), Buffer.from([0xff]), b.subarray(i + 3)]));
  }
  const v1 = cli(repo, ['correct', 'status', '--verify', '--json']);
  let vj = null; try { vj = JSON.parse(v1.stdout); } catch {}
  ok('6 verify exits 1 on problems', v1.status === 1, v1.out.slice(0, 300));
  ok('6 verify reports the missing file', !!r6.ev && vj?.missing?.some((m) => m.id === r6.ev.id));
  ok('6 verify hashes raw bytes (an invalid byte that decodes to U+FFFD is a mismatch)', !!rf.ev && vj?.mismatched?.some((m) => m.id === rf.ev.id), JSON.stringify(vj?.mismatched));
  ok('6 verify reports the orphan', vj?.orphans?.some((o) => o.includes('a'.repeat(64))));
  ok('6 verify reports the stale temp file', vj?.staleTmp?.some((t) => t.includes('.tmp-1-stale')));

  // ── Row 7: host kinds ─────────────────────────────────────────────────────
  const repo7 = await makeRepo('c1h');
  await spine.append(repo7, { type: 'OPERATOR_FEEDBACK', actor: 'host', data: { kind: 'judgment', verdict: 'good', digest: 'sha256:' + 'c'.repeat(64) } });
  const host = await spine.append(repo7, { type: 'OPERATOR_FEEDBACK', actor: 'host', data: { kind: 'correction', digest: 'sha256:' + 'd'.repeat(64) } });
  const s7 = statusJson(repo7);
  ok('7 judgment kind ignored, host correction counted', s7.json?.counts?.open === 1 && s7.json?.items?.length === 1, JSON.stringify(s7.json?.counts));
  const h7 = cli(repo7, ['correct', 'status']);
  ok('7 host correction shows "text not stored here"', h7.status === 0 && h7.out.includes(host.id) && /text not stored here/.test(h7.out), h7.out.slice(0, 300));

  // ── Row 8: worktree with a different HEAD ─────────────────────────────────
  const prim = await makeRepo('c1p');
  const wt = join(dirname(prim), `${prim.split(/[\\/]/).pop()}-wt`);
  temps.push(wt);
  git(prim, 'worktree', 'add', '-q', '-b', 'side', wt);
  await writeFile(join(wt, 'side.txt'), 'side\n');
  git(wt, 'add', 'side.txt');
  git(wt, 'commit', '-q', '-m', 'side');
  await writeFile(join(wt, '.maddu-state-root'), prim + '\n');
  const wtHead = git(wt, 'rev-parse', 'HEAD');
  const primHead = git(prim, 'rev-parse', 'HEAD');
  const r8 = cli(wt, ['correct', 'Worktree correction.']);
  const ev8 = (await fb(prim, 'correction'))[0];
  ok('8 event lands in the primary spine', r8.status === 0 && !!ev8, r8.out.slice(0, 300));
  ok('8 text lands in the primary store, not the worktree', !!ev8 && !!(await fileForDigest(prim, ev8.data.digest)) && !existsSync(join(wt, '.maddu', 'feedback')));
  const r8b = ev8 ? cli(wt, ['correct', 'resolve', ev8.id, '--eliminated', 'HEAD']) : { status: -1, out: '' };
  const d8 = (await fb(prim, 'disposition'))[0];
  const reason8 = d8 ? (await fileForDigest(prim, d8.data.digest))?.toString('utf8') : null;
  ok('8 --eliminated HEAD resolves in the WORK root', r8b.status === 0 && reason8 === `commit ${wtHead}` && wtHead !== primHead, `${r8b.out.slice(0, 200)} reason=${reason8}`);

  // ── Row 9: orient line ────────────────────────────────────────────────────
  const repo9 = await makeRepo('c1o');
  const o0 = cli(repo9, ['orient']);
  ok('9 orient prints no corrections line when none exist', o0.status === 0 && /COUNTERS/.test(o0.out) && !/Corrections:/.test(o0.out), o0.out.slice(-300));
  await record(repo9, 'Orient should count me.');
  const o1 = cli(repo9, ['orient']);
  ok('9 orient prints the count line', o1.status === 0 && /Corrections: 1 open · 0 check · 0 eliminated · 0 prose · 0 rejected/.test(o1.out), o1.out.slice(-400));

  // ── Row 11: privacy ───────────────────────────────────────────────────────
  const repo11 = await makeRepo('c1v');
  const w1 = 'stop', w2 = 'zebra-quokka-42';
  const p1 = await record(repo11, w1);
  const p2 = await record(repo11, w2);
  const p3 = await record(repo11, 'Status');
  cli(repo11, ['correct', 'status']);
  const otel = cli(repo11, ['export', '--otel']);
  const receipts = await readFile(join(repo11, '.maddu', 'state', 'invocation-receipts.ndjson'), 'utf8').catch(() => '');
  let breaches = '';
  try { for (const n of await readdir(join(repo11, '.maddu', 'state', 'mutation-breaches'))) breaches += await readFile(join(repo11, '.maddu', 'state', 'mutation-breaches', n), 'utf8'); } catch {}
  let spineText = '';
  for (const n of await readdir(join(repo11, '.maddu', 'events'))) spineText += await readFile(join(repo11, '.maddu', 'events', n), 'utf8');
  const rec = receipts.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.verb === 'correct');
  ok('11 both records succeeded', p1.status === 0 && p2.status === 0 && !!p1.ev && !!p2.ev, p1.out.slice(0, 200));
  ok('11 receipts record the verb with sub null for the text form', rec.filter((x) => x.sub === null).length === 3, JSON.stringify(rec));
  ok('11 a capitalised "Status" is a correction and is NOT recorded as status', p3.status === 0 && p3.delta === 1 && rec.filter((x) => x.sub === 'status').length === 1, JSON.stringify(rec));
  ok('11 receipts still record a declared subcommand', rec.some((x) => x.sub === 'status'));
  const re1 = new RegExp(`\\b${w1}\\b`);
  ok('11 one-word text absent from receipts', !re1.test(receipts));
  ok('11 token-shaped text absent from receipts', !receipts.includes(w2));
  // Force real breaches through dispatch (guarded test seam: appends earn no
  // witness credit), so the breach records below are non-empty.
  const repo11b = await makeRepo('c1b');
  const Z = { __MADDU_TEST_ZERO_CREDIT__: '1' };
  await record(repo11b, w1, [], Z);
  await record(repo11b, w2, [], Z);
  await record(repo11b, 'Status', [], Z);
  let forced = '';
  const bdir = join(repo11b, '.maddu', 'state', 'mutation-breaches');
  try { for (const n of await readdir(bdir)) forced += await readFile(join(bdir, n), 'utf8'); } catch {}
  let spine11b = '';
  for (const n of await readdir(join(repo11b, '.maddu', 'events'))) spine11b += await readFile(join(repo11b, '.maddu', 'events', n), 'utf8');
  const breachText = forced + spine11b.split('\n').filter((l) => l.includes('MUTATION_UNWITNESSED')).join('\n');
  ok('11 forced breaches exist (the check below is not vacuous)', (breachText.match(/cli:correct/g) || []).length >= 3, breachText.slice(0, 300));
  ok('11 texts absent from breach records', !re1.test(breaches + breachText) && !(breaches + breachText).includes(w2) && !/cli:correct status/.test(breachText), breachText.slice(0, 300));
  ok('11 texts absent from the whole spine', !spineText.includes(w2) && !/"stop"/.test(spineText));
  ok('11 texts absent from the OTEL export', otel.status === 0 && !otel.out.includes(w2) && !/"stop"/.test(otel.out), otel.out.slice(0, 200));

  // ── Row 12: witness classification through real dispatch ──────────────────
  const repo12 = await makeRepo('c1w');
  const e12 = await record(repo12, 'Witness row.');
  const spool = async () => { try { return (await readdir(join(repo12, '.maddu', 'state', 'mutation-breaches'))).length; } catch { return 0; } };
  for (const args of [['correct', 'status'], ['correct', 'status', '--json'], ['correct', 'status', '--all'], ['correct', 'status', '--verify']]) {
    const r = cli(repo12, args);
    ok(`12 ${args.slice(1).join(' ')} is read-shaped (exit 0, no breach)`, r.status === 0 && !/MUTATION_UNWITNESSED/.test(r.out) && (await spool()) === 0, r.out.slice(0, 200));
  }
  const pre = await record(repo12, 'Flag first.', []);
  const flagFirst = cli(repo12, ['correct', '--tag', 'style', 'Flags before text still record.']);
  const ff = (await fb(repo12, 'correction')).pop();
  ok('12 flags before the text still record', pre.status === 0 && flagFirst.status === 0 && Array.isArray(ff?.data.tags) && ff.data.tags[0] === 'style' && !/MUTATION_UNWITNESSED/.test(flagFirst.out), flagFirst.out.slice(0, 200));
  const Z12 = { __MADDU_TEST_ZERO_CREDIT__: '1' };
  const sz = cli(repo12, ['correct', 'status', '--all'], Z12);
  ok('12 status stays read-shaped even with appends uncredited (no breach)', sz.status === 0 && !/MUTATION_UNWITNESSED/.test(sz.out) && (await spool()) === 0, sz.out.slice(0, 200));
  const d12before = (await fb(repo12, 'disposition')).length;
  const rz = e12.ev ? cli(repo12, ['correct', 'resolve', e12.ev.id, '--prose', 'fine'], Z12) : { status: -1, out: '' };
  ok('12 resolve appends exactly one disposition (the guard turns the uncredited exit into 1)', (await fb(repo12, 'disposition')).length === d12before + 1, rz.out.slice(0, 200));
  ok('12 resolve is classified mutating (uncredited append breaches)', /MUTATION_UNWITNESSED/.test(rz.out) || (await spool()) > 0, rz.out.slice(0, 200));
  const before12 = (await fb(repo12)).length;
  const extra = cli(repo12, ['correct', 'one', 'two']);
  ok('12 a trailing extra argument is refused (exit 2, nothing appended)', extra.status === 2 && /unexpected argument/i.test(extra.out) && (await fb(repo12)).length === before12, extra.out.slice(0, 200));

  // ── Row 13: concurrent resolve ────────────────────────────────────────────
  const repo13 = await makeRepo('c1c');
  const e13 = await record(repo13, 'Race me.');
  const [a, b] = e13.ev ? await Promise.all([
    cliAsync(repo13, ['correct', 'resolve', e13.ev.id, '--prose', 'A']),
    cliAsync(repo13, ['correct', 'resolve', e13.ev.id, '--prose', 'B']),
  ]) : [{ status: -1, out: '' }, { status: -1, out: '' }];
  const wins = [a, b].filter((x) => x.status === 0).length;
  const loser = [a, b].find((x) => x.status !== 0);
  ok('13 exactly one concurrent resolve wins', wins === 1 && (await fb(repo13, 'disposition')).length === 1, `${a.status}/${b.status}`);
  ok('13 the loser is told to use --replace', !!loser && /--replace/.test(loser.out), loser?.out.slice(0, 200));

  // ── Row 14: concurrent identical writes ───────────────────────────────────
  const repo14 = await makeRepo('c1d');
  const [c, d] = await Promise.all([
    cliAsync(repo14, ['correct', 'Same words at once.']),
    cliAsync(repo14, ['correct', 'Same words at once.']),
  ]);
  ok('14 both identical concurrent records succeed', c.status === 0 && d.status === 0, `${c.out.slice(0, 150)} | ${d.out.slice(0, 150)}`);
  ok('14 one file, two events', (await storedFiles(repo14)).length === 1 && (await fb(repo14, 'correction')).length === 2);
  ok('14 no temp file left behind', !(await readdir(feedbackDir(repo14)).catch(() => [])).some((n) => n.startsWith('.tmp-')));

  // ── Rejection rows ────────────────────────────────────────────────────────
  const rr = await makeRepo('c1r');
  const base = await record(rr, 'A valid correction first.');
  ok('R precondition: a valid correction records', base.status === 0 && !!base.ev, base.out.slice(0, 200));
  const snap = async () => ({ ev: (await events(rr)).length, files: (await storedFiles(rr)).length });
  async function rejects(name, args, code, re) {
    const s0 = await snap();
    const r = cli(rr, args);
    const s1 = await snap();
    ok(`R ${name}`, r.status === code && re.test(r.out) && s1.ev === s0.ev && s1.files === s0.files, `exit ${r.status}: ${r.out.slice(0, 200)}`);
  }
  await rejects('empty text refused', ['correct', '   '], 1, /empty/i);
  await rejects('9 KiB text refused', ['correct', 'x'.repeat(9 * 1024)], 1, /8 KiB/);
  await rejects('unknown event id target refused', ['correct', 'Target me.', '--target', 'evt_20990101000000_abcdef'], 1, /unknown event/i);
  await rejects('escaping path target refused', ['correct', 'Target me.', '--target', '../outside'], 1, /escapes/i);
  await rejects('bad tag refused', ['correct', 'Tag me.', '--tag', 'Bad Tag'], 1, /tag/i);
  await rejects('resolve --eliminated bad sha refused', ['correct', 'resolve', base.ev?.id || 'x', '--eliminated', 'deadbeefdeadbeef'], 1, /not a commit/i);
  await spine.append(rr, { type: 'HANDOFF_SET', actor: null, data: { body: 'not a correction', by: null } });
  const nonCorr = (await events(rr)).find((e) => e.type !== 'OPERATOR_FEEDBACK');
  await rejects('resolve on a non-correction refused', ['correct', 'resolve', nonCorr?.id || 'evt_x', '--prose', 'why'], 1, /not a correction/i);
  await rejects('resolve with no disposition flag (exit 2)', ['correct', 'resolve', base.ev?.id || 'x'], 2, /exactly one of/i);
  await rejects('resolve with two disposition flags (exit 2)', ['correct', 'resolve', base.ev?.id || 'x', '--prose', 'a', '--rejected', 'b'], 2, /exactly one of/i);
  const collide = 'Collision text.';
  const hex = createHash('sha256').update(collide).digest('hex');
  await mkdir(feedbackDir(rr), { recursive: true });
  await writeFile(join(feedbackDir(rr), `${hex}.md`), 'different bytes');
  const s0 = await snap();
  const rc = cli(rr, ['correct', collide]);
  const s1 = await snap();
  ok('R a different file at the digest path is refused', rc.status === 1 && /different content/i.test(rc.out) && s1.ev === s0.ev, `exit ${rc.status}: ${rc.out.slice(0, 200)}`);
  ok('R no temp files left by rejections', !(await readdir(feedbackDir(rr)).catch(() => [])).some((n) => n.startsWith('.tmp-')));
}

try {
  await main();
} catch (e) {
  console.error('harness error:', e && e.stack || e);
  process.exitCode = 2;
} finally {
  for (const t of temps.reverse()) { try { await rm(t, { recursive: true, force: true }); } catch {} }
}
if (process.exitCode !== 2) {
  console.log(`\ncorrect-intake: ${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

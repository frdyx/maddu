#!/usr/bin/env node
// command-env-containment — S02.2 (rev-7 roadmap): what environment an
// operator-declared COMMAND receives (declared `cmd` checks, verify-replay
// install/verify, goal success `verify`), what a declared-check timeout stops,
// and what check output is kept as evidence.
//
// WHY (S00 A2 census, verified at f2145ae):
//   - declared-checks runCmdCheck: spawnSync(check.run, {shell:true}) with no
//     env, so the command inherited the caller's whole environment, secrets and
//     MADDU_SESSION_ID / MADDU_STATE_ROOT included; its timeout signalled only
//     the shell; its last output lines went into gate evidence unredacted.
//   - verify-replay runDeclared: env: process.env for a candidate commit's
//     install/verify command.
//   - success-eval evalCondition: spawnSync(cond.verify, {shell:true}), no env.
//
// Every launch here is real (node children), offline, in temp dirs. This
// process's own environment is cut to what node needs first, so no real secret
// can reach a child whatever the code under test does; the "secrets" are
// synthetic markers.

import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const KEEP = new Set(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir', 'COMSPEC', 'ComSpec', 'PATHEXT',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMDRIVE', 'SystemDrive']);
for (const k of Object.keys(process.env)) if (!KEEP.has(k)) delete process.env[k];

const SECRET_KEY = 'ANTHROPIC_API_KEY';
const UNKNOWN_KEY = 'ZZ_S022_SYNTHETIC_TOKEN';
const IDENTITY = { MADDU_SESSION_ID: 'ses_s022_synthetic', MADDU_STATE_ROOT: join(tmpdir(), 's022-not-a-root'), CLAUDE_ENV_FILE: join(tmpdir(), 's022-envfile') };
process.env[SECRET_KEY] = 'synthetic-not-a-real-key-s022';
process.env[UNKNOWN_KEY] = 'synthetic-unknown-s022';
Object.assign(process.env, IDENTITY);
const WIN = process.platform === 'win32';
// Windows names are case-insensitive: exercise the spellings the OS really
// uses (`Path`) and a mixed-case identity variable the child reads as
// MADDU_PARENT_SESSION_ID.
if (WIN) {
  const p = process.env.PATH; delete process.env.PATH; process.env.Path = p;
  process.env.MADDU_parent_session_id = 'ses_s022_mixedcase';
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const LIB = join(__dirname, '..', '..', 'template', 'maddu', 'runtime', 'lib');
const lib = (f) => import(pathToFileURL(join(LIB, f)).href);
const { runChecks } = await lib('declared-checks.mjs');
const vr = await lib('verify-replay.mjs');
const spine = await lib('spine.mjs');
const { evalCondition } = await lib('success-eval.mjs');

let failed = 0, passed = 0;
function ok(name, cond, extra = '') {
  if (cond) { console.log(`  [PASS] ${name}${extra ? ` — ${extra}` : ''}`); passed++; }
  else { console.log(`  [FAIL] ${name}${extra ? ` — ${extra}` : ''}`); failed++; }
}
const NODE = JSON.stringify(process.execPath);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
function git(cwd, args) { return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }); }

// A probe script that writes its own env key list to argv[2].
const PROBE = "require('fs').writeFileSync(process.argv[1], JSON.stringify(Object.keys(process.env).sort()))";
const probeCmd = (out) => `${NODE} -e ${JSON.stringify(PROBE)} ${JSON.stringify(out)}`;

async function makeRoot(workerEnvJson) {
  const root = await mkdtemp(join(tmpdir(), 'maddu-s022-'));
  for (const d of ['events', 'state', 'config']) await mkdir(join(root, '.maddu', d), { recursive: true });
  if (workerEnvJson !== undefined) await writeFile(join(root, '.maddu', 'config', 'worker-env.json'), workerEnvJson);
  return root;
}
const writeChecks = (root, checks) => writeFile(join(root, '.maddu', 'config', 'checks.json'), JSON.stringify({ schemaVersion: 1, checks }, null, 2));
async function keysFrom(file) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } }

function envAsserts(label, keys, { optedIn = false } = {}) {
  ok(`${label}: command ran and reported its env`, Array.isArray(keys));
  if (!Array.isArray(keys)) return;
  if (WIN) keys = keys.map((k) => k.toUpperCase());
  const up = (k) => (WIN ? k.toUpperCase() : k);
  if (WIN) ok(`${label}: mixed-case MADDU_parent_session_id removed`, !keys.includes('MADDU_PARENT_SESSION_ID'));
  ok(`${label}: secret-deny var absent`, !keys.includes(up(SECRET_KEY)));
  ok(`${label}: ${optedIn ? 'opted-in var present' : 'unknown var absent (default-deny)'}`, optedIn ? keys.includes(up(UNKNOWN_KEY)) : !keys.includes(up(UNKNOWN_KEY)));
  for (const k of Object.keys(IDENTITY)) ok(`${label}: ${k} removed`, !keys.includes(up(k)));
  ok(`${label}: PATH present`, keys.some((k) => k.toUpperCase() === 'PATH'));
}

const BAD_CONFIG = JSON.stringify({ schemaVersion: 1, default_allow: ['*'], default_deny_secrets: [null] });
const SHAPE_ERROR_OPT_IN = JSON.stringify({ schemaVersion: 1, default_allow: 7, per_lane: { '@checks': { allow: [SECRET_KEY] }, '@replay': { allow: [SECRET_KEY] } } });
const BAD_VERSION_OPT_IN = JSON.stringify({ schemaVersion: [], per_lane: { '@checks': { allow: [SECRET_KEY] } } });
const ARRAY_LANE = JSON.stringify({ schemaVersion: 1, per_lane: { '@checks': [SECRET_KEY] } });
const UNPARSEABLE = '{ not json';
const CHECKS_OPT_IN = JSON.stringify({ schemaVersion: 1, default_allow: ['PATH', 'Path'], default_deny_secrets: [], per_lane: { '@checks': { allow: [UNKNOWN_KEY] } } });

// ── declared cmd checks ────────────────────────────────────────────────────
async function checkEnvCase(label, cfg, opts = {}) {
  const root = await makeRoot(cfg);
  const out = join(root, 'env.json');
  await writeChecks(root, [{ id: 'envprobe', kind: 'cmd', run: probeCmd(out), runIn: ['check'], fix: 'x', timeoutMs: 20000 }]);
  const res = await runChecks({ workRoot: root, spawn: 'check' });
  ok(`${label}: check passed`, res.results[0]?.status === 'pass', JSON.stringify(res.results[0]?.summary));
  envAsserts(label, await keysFrom(out), opts);
  await rm(root, { recursive: true, force: true });
}

async function checkGrantsCase() {
  for (const grant of ['ci', 'doctor', 'done', 'trust', 'check']) {
    const root = await makeRoot();
    const out = join(root, 'env.json');
    await writeChecks(root, [{ id: 'envprobe', kind: 'cmd', run: probeCmd(out), runIn: ['ci', 'doctor', 'done', 'trust', 'check'], fix: 'x', timeoutMs: 20000 }]);
    const res = await runChecks({ workRoot: root, spawn: grant });
    ok(`DC8 grant ${grant}: ran`, res.results[0]?.status === 'pass');
    const keys = await keysFrom(out);
    const up = (k) => (WIN ? k.toUpperCase() : k);
    const K = (keys || []).map(up);
    ok(`DC8 grant ${grant}: secret and identity absent`, Array.isArray(keys) && !K.includes(up(SECRET_KEY)) && !K.includes(up('MADDU_SESSION_ID')) && !K.includes(up('MADDU_STATE_ROOT')));
    await rm(root, { recursive: true, force: true });
  }
}

async function checkPolicyRootCase() {
  // worktree shape: checks run in workRoot, policy lives at the state root.
  const work = await makeRoot();
  const state = await makeRoot(CHECKS_OPT_IN);
  const out = join(work, 'env.json');
  await writeChecks(work, [{ id: 'envprobe', kind: 'cmd', run: probeCmd(out), runIn: ['check'], fix: 'x', timeoutMs: 20000 }]);
  await runChecks({ workRoot: work, policyRoot: state, spawn: 'check' });
  const up = (k) => (WIN ? k.toUpperCase() : k);
  const k1 = ((await keysFrom(out)) || []).map(up);
  ok('DC9 policy root: state-root opt-in applies to a worktree check', k1.includes(up(UNKNOWN_KEY)));
  // and the reverse: an opt-in only in the work root does NOT apply.
  const work2 = await makeRoot(CHECKS_OPT_IN);
  const state2 = await makeRoot();
  const out2 = join(work2, 'env.json');
  await writeChecks(work2, [{ id: 'envprobe', kind: 'cmd', run: probeCmd(out2), runIn: ['check'], fix: 'x', timeoutMs: 20000 }]);
  await runChecks({ workRoot: work2, policyRoot: state2, spawn: 'check' });
  const k2 = ((await keysFrom(out2)) || []).map(up);
  ok('DC9 policy root: a work-root-only opt-in does not apply', Array.isArray(await keysFrom(out2)) && !k2.includes(up(UNKNOWN_KEY)));
  for (const d of [work, state, work2, state2]) await rm(d, { recursive: true, force: true });
}

async function checkEndedCase() {
  const label = 'DC10 timeout where the shell already ended';
  const root = await makeRoot();
  await writeChecks(root, [{ id: 'hangs', kind: 'cmd', run: `${NODE} -e "setTimeout(()=>{}, 120000)"`, runIn: ['check'], fix: 'x', timeoutMs: 1500 }]);
  const res = await runChecks({ workRoot: root, spawn: 'check', deps: { stopTree: async () => ({ status: 'ended' }) } });
  const r = res.results[0] || {};
  ok(`${label}: summary does not claim the tree was stopped`, /not confirmed stopped/.test(r.summary || '') && !/tree was stopped/.test(r.summary || ''), r.summary);
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function checkBigRedactionCase() {
  const label = 'DC11 multi-line and boundary redaction';
  const root = await makeRoot();
  const body = Array.from({ length: 6 }, (_, i) => 'M' + String(i) + 'IIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7').join('\n');
  const pem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
  const tok = 'ghp_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2';
  await writeFile(join(root, 'noisy.js'),
    `process.stdout.write('x'.repeat(100000) + '\\n');\n` +
    `process.stdout.write(${JSON.stringify(pem)} + '\\n');\n` +
    `process.stdout.write('y'.repeat(494) + ' ${tok}' + '\\n');\n` +
    `process.stdout.write(${JSON.stringify(body.split('\n')[0])} + '\\n');\n` +
    "process.exit(1);\n");
  await writeChecks(root, [{ id: 'noisy', kind: 'cmd', run: `${NODE} noisy.js`, runIn: ['check'], fix: 'x', timeoutMs: 20000 }]);
  const res = await runChecks({ workRoot: root, spawn: 'check' });
  const joined = (res.results[0]?.output || []).join('\n');
  ok(`${label}: no PEM body line survives`, !/IIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7/.test(joined), joined.slice(0, 200));
  ok(`${label}: token straddling the 500-char clip not kept, not even its prefix`, !joined.includes('ghp_'));
  ok(`${label}: that line was redacted before clipping (marker present)`, /y{494} \[RED/.test(joined), (joined.match(/y{494}.{0,20}/) || [''])[0].slice(494));
  ok(`${label}: output bounded`, (res.results[0]?.output || []).length <= 20 && joined.length < 20 * 520);
  await rm(root, { recursive: true, force: true });
}

async function checkDeniedCase() {
  const label = 'DC4 cmd check without a matching grant';
  const root = await makeRoot();
  const out = join(root, 'env.json');
  await writeChecks(root, [{ id: 'envprobe', kind: 'cmd', run: probeCmd(out), runIn: ['ci'], fix: 'x' }]);
  const res = await runChecks({ workRoot: root, spawn: 'doctor' });
  ok(`${label}: skipped`, res.results[0]?.status === 'skipped');
  ok(`${label}: command never ran`, (await keysFrom(out)) === null);
  await rm(root, { recursive: true, force: true });
}

async function checkTimeoutCase() {
  const label = 'DC5 cmd check timeout';
  const root = await makeRoot();
  const pidFile = join(root, 'grandchild.pid');
  await writeFile(join(root, 'hang.js'),
    "const { spawn } = require('child_process');\n" +
    "const g = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 120000)'], { stdio: 'ignore', detached: true }); g.unref();\n" +
    `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));\n` +
    "setTimeout(() => {}, 120000);\n");
  await writeChecks(root, [{ id: 'hangs', kind: 'cmd', run: `${NODE} hang.js`, runIn: ['check'], fix: 'x', timeoutMs: 2500 }]);
  const bystander = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore' });
  const t0 = Date.now();
  const res = await runChecks({ workRoot: root, spawn: 'check' });
  const r = res.results[0] || {};
  ok(`${label}: fails as timed out`, r.status === 'fail' && /timed out/.test(r.summary || ''), r.summary);
  ok(`${label}: settles in bounded time`, Date.now() - t0 < 40000, `${Date.now() - t0}ms`);
  let gpid = null; try { gpid = Number((await readFile(pidFile, 'utf8')).trim()); } catch {}
  ok(`${label}: grandchild pid recorded`, Number.isInteger(gpid) && gpid > 0);
  if (Number.isInteger(gpid) && gpid > 0) {
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { if (!alive(gpid)) gone = true; else await sleep(250); }
    ok(`${label}: whole tree stopped (grandchild gone)`, gone, `pid=${gpid}`);
    if (!gone) { try { process.kill(gpid); } catch {} }
  }
  ok(`${label}: unrelated process untouched`, alive(bystander.pid));
  ok(`${label}: stop outcome in gate evidence`, res.gate?.evidence?.checks?.[0]?.stop?.status === 'stopped', JSON.stringify(res.gate?.evidence?.checks?.[0]?.stop || null));
  try { bystander.kill(); } catch {}
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function checkRefusedStopCase() {
  const label = 'DC6 cmd check timeout, stop refused';
  const root = await makeRoot();
  await writeChecks(root, [{ id: 'hangs', kind: 'cmd', run: `${NODE} -e "setTimeout(()=>{}, 120000)"`, runIn: ['check'], fix: 'x', timeoutMs: 1500 }]);
  let calls = 0;
  const stub = async () => { calls++; return { status: 'refused', code: 'cannot-list-processes', detail: 'synthetic' }; };
  const res = await runChecks({ workRoot: root, spawn: 'check', deps: { stopTree: stub } });
  const r = res.results[0] || {};
  ok(`${label}: summary says NOT confirmed stopped`, r.status === 'fail' && /NOT confirmed stopped/.test(r.summary || ''), r.summary);
  ok(`${label}: bounded attempts`, calls === 3 && r.stop?.attempts === 3, `calls=${calls}`);
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function checkRedactionCase() {
  const label = 'DC7 cmd check output redaction';
  const root = await makeRoot();
  // Synthetic token in a shape the shipped redactor recognises (GitHub PAT).
  const fake = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  await writeChecks(root, [{ id: 'leaks', kind: 'cmd', run: `${NODE} -e "console.log('token ${fake}'); console.log('x'.repeat(5000)); process.exit(1)"`, runIn: ['check'], fix: 'x', timeoutMs: 20000 }]);
  const res = await runChecks({ workRoot: root, spawn: 'check' });
  const lines = res.results[0]?.output || [];
  const joined = lines.join('\n');
  ok(`${label}: check failed with output`, res.results[0]?.status === 'fail' && lines.length > 0);
  ok(`${label}: synthetic token not in output`, !joined.includes(fake));
  ok(`${label}: redaction marker present`, /\[REDACTED:/.test(joined), joined.slice(0, 120));
  ok(`${label}: long line capped`, lines.every((l) => l.length <= 502), `max=${Math.max(...lines.map((l) => l.length))}`);
  ok(`${label}: gate evidence carries the redacted lines only`, !JSON.stringify(res.gate?.evidence || {}).includes(fake));
  await rm(root, { recursive: true, force: true });
}

// ── verify-replay ──────────────────────────────────────────────────────────
async function replayCase(label, cfg) {
  const root = await makeRoot(cfg);
  const out = join(tmpdir(), `s022-replay-${process.pid}-${Date.now()}.json`);
  await writeFile(join(root, '.gitignore'), '.maddu/*\n');
  const outInstall = out.replace(/\.json$/, '.install.json');
  await writeFile(join(root, 'maddu.json'), JSON.stringify({ name: 's022', replay: { install: probeCmd(outInstall), verify: probeCmd(out) } }, null, 2));
  // Adversarial candidate: the commit carries its own permissive policy,
  // force-added past .gitignore. It must not govern (policy = real root).
  const candCfg = join(root, '.maddu', 'config', 'worker-env.json');
  const realCfg = await readFile(candCfg, 'utf8').catch(() => null);
  await writeFile(candCfg, JSON.stringify({ schemaVersion: 1, default_allow: ['PATH', 'Path', UNKNOWN_KEY, 'MADDU_SESSION_ID'], default_deny_secrets: ['AWS_*'], per_lane: { '@replay': { allow: [SECRET_KEY] } } }));
  git(root, ['init', '-q']); git(root, ['add', '-A']); git(root, ['add', '-f', '.maddu/config/worker-env.json']); git(root, ['commit', '-q', '-m', 'init']);
  // Restore the REAL root's policy (what this case is testing) after committing.
  if (realCfg === null) await rm(candCfg, { force: true }); else await writeFile(candCfg, realCfg);
  const sha = git(root, ['rev-parse', 'HEAD']).trim();
  const res = await vr.runReplay({ workRoot: root, stateRoot: root, sha, spine });
  ok(`${label}: replay ran verify`, res && res.ok !== false, JSON.stringify(res).slice(0, 160));
  envAsserts(label, await keysFrom(out));
  envAsserts(`${label} (install)`, await keysFrom(outInstall));
  await rm(out, { force: true }).catch(() => {}); await rm(outInstall, { force: true }).catch(() => {});
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function replayDefaultCase() {
  const label = 'RP3 runDeclared with no env given';
  const root = await makeRoot();
  const out = join(root, 'env.json');
  const r = await vr.runDeclared(probeCmd(out), { cwd: root, timeoutMs: 20000, json: true });
  ok(`${label}: exited 0`, r.exit === 0, JSON.stringify(r));
  envAsserts(label, await keysFrom(out));
  await rm(root, { recursive: true, force: true });
}

// ── goal success verify ────────────────────────────────────────────────────
async function goalVerifyCase(label, cfg) {
  const root = await makeRoot(cfg);
  const out = join(root, 'env.json');
  const r = evalCondition({ text: 'probe', verify: probeCmd(out) }, root, true);
  ok(`${label}: condition met`, r.state === 'met', JSON.stringify(r));
  envAsserts(label, await keysFrom(out));
  await rm(root, { recursive: true, force: true });
}

console.log('command-env-containment (S02.2)');
await checkEnvCase('DC1 cmd check default config', undefined);
await checkEnvCase('DC2 cmd check invalid config', BAD_CONFIG);
await checkEnvCase('DC3 cmd check @checks opt-in (control)', CHECKS_OPT_IN, { optedIn: true });
await checkEnvCase('DC2b cmd check wrong-typed field with per-lane secret opt-in', SHAPE_ERROR_OPT_IN);
await checkEnvCase('DC2c cmd check wrong-typed schemaVersion with secret opt-in', BAD_VERSION_OPT_IN);
await checkEnvCase('DC2d cmd check per-lane entry that is an array', ARRAY_LANE);
await checkEnvCase('DC2e cmd check unparseable config', UNPARSEABLE);
await checkDeniedCase();
await checkGrantsCase();
await checkPolicyRootCase();
await checkEndedCase();
await checkBigRedactionCase();
await checkTimeoutCase();
await checkRefusedStopCase();
await checkRedactionCase();
await replayCase('RP1 replay verify default config', undefined);
await replayCase('RP2 replay verify invalid config', BAD_CONFIG);
await replayCase('RP2b replay wrong-typed field with per-lane secret opt-in', SHAPE_ERROR_OPT_IN);
await replayDefaultCase();
await goalVerifyCase('GV1 goal verify default config', undefined);
await goalVerifyCase('GV2 goal verify invalid config', BAD_CONFIG);
{
  // Direct filter checks: end-to-end probes cannot tell a dropped Path from
  // one the shell re-creates, so assert the filter itself.
  const we = await lib('worker-env.mjs');
  const cfg = we.defaultWorkerEnvConfig();
  const r = we.filterEnvForWorker({ Path: 'C:/x', ComSpec: 'C:/cmd.exe', anthropic_api_key: 'synthetic' }, cfg, null);
  if (WIN) {
    ok('F1 win32: Path spelling kept by the allowlist', 'Path' in r.env);
    ok('F2 win32: ComSpec spelling kept by the allowlist', 'ComSpec' in r.env);
    ok('F3 win32: lower-case secret name denied', !('anthropic_api_key' in r.env));
  } else {
    ok('F1 posix: names stay case-sensitive (Path is not PATH)', !('Path' in r.env));
  }
  const c = we.resolveCommandEnvSync(tmpdir(), { PATH: '/bin', MADDU_session_id: 'x', Maddu_State_Root: 'y' }, '@checks');
  ok(`F4 scrub: mixed-case identity names ${WIN ? 'removed (win32)' : 'are different names on posix'}`, WIN ? !('MADDU_session_id' in c.env) && !('Maddu_State_Root' in c.env) : true);
}

console.log('');
console.log(`command-env-containment: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

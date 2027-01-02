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
  ok(`${label}: secret-deny var absent`, !keys.includes(SECRET_KEY));
  ok(`${label}: ${optedIn ? 'opted-in var present' : 'unknown var absent (default-deny)'}`, optedIn ? keys.includes(UNKNOWN_KEY) : !keys.includes(UNKNOWN_KEY));
  for (const k of Object.keys(IDENTITY)) ok(`${label}: ${k} removed`, !keys.includes(k));
  ok(`${label}: PATH present`, keys.some((k) => k.toUpperCase() === 'PATH'));
}

const BAD_CONFIG = JSON.stringify({ schemaVersion: 1, default_allow: ['*'], default_deny_secrets: [null] });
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
  await writeFile(join(root, 'maddu.json'), JSON.stringify({ name: 's022', replay: { verify: probeCmd(out) } }, null, 2));
  git(root, ['init', '-q']); git(root, ['add', '-A']); git(root, ['commit', '-q', '-m', 'init']);
  const sha = git(root, ['rev-parse', 'HEAD']).trim();
  const res = await vr.runReplay({ workRoot: root, stateRoot: root, sha, spine });
  ok(`${label}: replay ran verify`, res && res.ok !== false, JSON.stringify(res).slice(0, 160));
  envAsserts(label, await keysFrom(out));
  await rm(out, { force: true }).catch(() => {});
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
await checkDeniedCase();
await checkTimeoutCase();
await checkRefusedStopCase();
await checkRedactionCase();
await replayCase('RP1 replay verify default config', undefined);
await replayCase('RP2 replay verify invalid config', BAD_CONFIG);
await replayDefaultCase();
await goalVerifyCase('GV1 goal verify default config', undefined);
await goalVerifyCase('GV2 goal verify invalid config', BAD_CONFIG);

console.log('');
console.log(`command-env-containment: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

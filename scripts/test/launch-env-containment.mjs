#!/usr/bin/env node
// launch-env-containment — S02.1 (rev-7 roadmap): what environment a spawned
// worker or reviewer actually receives, and what a reviewer timeout stops.
//
// WHY (S00 findings A2a/A2b, verified at f2145ae):
//   - runtimes.spawnWorker caught ANY filter error and handed the worker the
//     full parent environment. A parseable worker-env.json with a non-string
//     pattern (e.g. default_deny_secrets: [5]) made patternMatches throw, so a
//     typo in config leaked every secret-keyed variable.
//   - review.spawnReviewer merged process.env straight into the reviewer with
//     no allowlist at all, and on timeout signalled only the direct child, so a
//     reviewer's own subprocesses outlived the timeout.
//
// WHAT IS ASSERTED (each is a real launch of a real node child; offline; the
// only "secrets" are synthetic markers set on this process):
//   W1 worker, default config            → secret-keyed + unknown vars absent, PATH present
//   W2 worker, parseable-but-bad config  → same (was: full parent env)
//   W3 worker, unparseable config        → same (characterization: already safe)
//   R1 reviewer, default config          → same, plus MADDU_SLICE_EVENT_ID injected
//   R2 reviewer, parseable-but-bad config→ same
//   R3 reviewer timeout                  → verdict stays INFO (legacy), the
//                                          reviewer's grandchild is gone, an
//                                          unrelated process is untouched
//
// Known negative: on the f2145ae source W2, R1, R2 and R3's grandchild check
// fail — this file was run red against it before the fix.

import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LIB = join(__dirname, '..', '..', 'template', 'maddu', 'runtime', 'lib');
const { spawnWorker } = await import(pathToUrl(join(LIB, 'runtimes.mjs')));
const { runSliceReview } = await import(pathToUrl(join(LIB, 'review.mjs')));
const { append } = await import(pathToUrl(join(LIB, 'spine.mjs')));

function pathToUrl(p) { return new URL(`file:///${p.replace(/\\/g, '/').replace(/^\/+/, '')}`).href; }

// Synthetic markers only. One matches the shipped secret-deny list, one matches
// nothing (default-deny), one is on the default allowlist.
const SECRET_KEY = 'ANTHROPIC_API_KEY';
const UNKNOWN_KEY = 'ZZ_S02_SYNTHETIC_TOKEN';
process.env[SECRET_KEY] = 'synthetic-not-a-real-key-s02';
process.env[UNKNOWN_KEY] = 'synthetic-unknown-s02';

let failed = 0, passed = 0;
function ok(name, cond, extra = '') {
  if (cond) { console.log(`  [PASS] ${name}${extra ? ` — ${extra}` : ''}`); passed++; }
  else { console.log(`  [FAIL] ${name}${extra ? ` — ${extra}` : ''}`); failed++; }
}

async function makeRepo(workerEnvJson) {
  const tmp = await mkdtemp(join(tmpdir(), 'maddu-s02-env-'));
  for (const d of ['events', 'state', 'lanes', 'config', 'runtimes']) await mkdir(join(tmp, '.maddu', d), { recursive: true });
  if (workerEnvJson !== undefined) await writeFile(join(tmp, '.maddu', 'config', 'worker-env.json'), workerEnvJson);
  // The env probe: writes the sorted key list of its own environment.
  await writeFile(join(tmp, 'env-probe.mjs'),
    "import { writeFileSync } from 'node:fs';\n" +
    "writeFileSync(process.argv[2], JSON.stringify(Object.keys(process.env).sort()));\n" +
    "process.stdout.write(JSON.stringify({ verdict: 'CLEAN', findings: [] }));\n");
  return tmp;
}

async function keysFrom(file) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } }
function envCase(label, keys, extraKey) {
  ok(`${label}: child ran and reported its env`, Array.isArray(keys));
  if (!Array.isArray(keys)) return;
  ok(`${label}: secret-deny var absent`, !keys.includes(SECRET_KEY));
  ok(`${label}: unknown var absent (default-deny)`, !keys.includes(UNKNOWN_KEY));
  ok(`${label}: PATH present`, keys.some((k) => k.toUpperCase() === 'PATH'));
  if (extraKey) ok(`${label}: ${extraKey} injected`, keys.includes(extraKey));
}

const BAD_BUT_PARSEABLE = JSON.stringify({ schemaVersion: 1, default_deny_secrets: [5] });
const UNPARSEABLE = '{ not json';

async function workerCase(label, cfg) {
  const tmp = await makeRepo(cfg);
  const out = join(tmp, 'worker-env.out.json');
  await writeFile(join(tmp, '.maddu', 'runtimes', 'envprobe.json'), JSON.stringify({
    schemaVersion: 1, name: 'envprobe', binary: 'node', // 'node', not execPath: on win32 the direct-binary path uses shell:true and a spaced execPath splits (separate S02.3 finding)
    args: [join(tmp, 'env-probe.mjs'), out],
  }) + '\n');
  let err = null;
  try { await spawnWorker(tmp, 'envprobe', { wait: true, task: 'noop' }); } catch (e) { err = e; }
  ok(`${label}: spawnWorker did not throw`, !err, err ? err.message : '');
  envCase(label, await keysFrom(out));
  await rm(tmp, { recursive: true, force: true });
}

async function reviewerRepo(cfg, scriptBody) {
  const tmp = await makeRepo(cfg);
  const script = join(tmp, 'reviewer.mjs');
  await writeFile(script, scriptBody);
  await writeFile(join(tmp, '.maddu', 'runtimes', 'fakerev.json'), JSON.stringify({
    schemaVersion: 1, name: 'fakerev', kind: 'reviewer', binary: process.execPath, args: [script, '${SLICE_EVENT_ID}'],
  }) + '\n');
  await writeFile(join(tmp, '.maddu', 'config', 'review-policy.json'), JSON.stringify({ defaultReviewer: 'fakerev' }) + '\n');
  const ev = await append(tmp, { type: 'SESSION_REGISTERED', actor: 'ses_s02fixture', data: { role: 'implementer', label: 's02' } });
  return { tmp, sliceId: ev.id };
}

async function reviewerEnvCase(label, cfg) {
  const { tmp, sliceId } = await reviewerRepo(cfg, '');
  const out = join(tmp, 'rev-env.out.json');
  await writeFile(join(tmp, 'reviewer.mjs'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(out)}, JSON.stringify(Object.keys(process.env).sort()));\nprocess.stdout.write(JSON.stringify({ verdict: 'CLEAN', findings: [] }));\n`);
  const res = await runSliceReview(tmp, { sliceEventId: sliceId });
  ok(`${label}: review ran`, res && res.ok === true, JSON.stringify(res).slice(0, 160));
  envCase(label, await keysFrom(out), 'MADDU_SLICE_EVENT_ID');
  await rm(tmp, { recursive: true, force: true });
}

function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reviewerTimeoutCase() {
  const label = 'R3 reviewer timeout';
  const { tmp, sliceId } = await reviewerRepo(undefined, '');
  const pidFile = join(tmp, 'grandchild.pid');
  // Reviewer starts a long-lived DETACHED grandchild (breaks away from the
  // win32 kill-on-close job, as a non-node reviewer's children can), records its pid,
  // then hangs itself.
  await writeFile(join(tmp, 'reviewer.mjs'),
    "import { spawn } from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\n" +
    "const g = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 120000)'], { stdio: 'ignore', detached: true }); g.unref();\n" +
    `writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));\n` +
    "setTimeout(() => {}, 120000);\n");
  const bystander = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'ignore' });
  const res = await runSliceReview(tmp, { sliceEventId: sliceId, timeoutMs: 2500 });
  ok(`${label}: verdict stays INFO (legacy advisory)`, res?.verdict === 'INFO', `verdict=${res?.verdict}`);
  let gpid = null;
  try { gpid = Number((await readFile(pidFile, 'utf8')).trim()); } catch {}
  ok(`${label}: grandchild pid recorded`, Number.isInteger(gpid) && gpid > 0);
  if (Number.isInteger(gpid) && gpid > 0) {
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) { if (!alive(gpid)) gone = true; else await sleep(250); }
    ok(`${label}: reviewer's grandchild stopped`, gone, `pid=${gpid}`);
    if (!gone) { try { process.kill(gpid); } catch {} }
  }
  ok(`${label}: unrelated process untouched`, alive(bystander.pid), `pid=${bystander.pid}`);
  try { bystander.kill(); } catch {}
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

console.log('launch-env-containment (S02.1)');
await workerCase('W1 worker default config', undefined);
await workerCase('W2 worker parseable-but-bad config', BAD_BUT_PARSEABLE);
await workerCase('W3 worker unparseable config', UNPARSEABLE);
await reviewerEnvCase('R1 reviewer default config', undefined);
await reviewerEnvCase('R2 reviewer parseable-but-bad config', BAD_BUT_PARSEABLE);
await reviewerTimeoutCase();

console.log('');
console.log(`launch-env-containment: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

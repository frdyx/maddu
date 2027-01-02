#!/usr/bin/env node
// spawn-args-injection — S02.3 (rev-7 roadmap): a worker's arguments reach the
// worker as literal arguments, never as shell syntax.
//
// WHY (S00 candidate security issue 1, verified at f2145ae):
//   runtimes.spawnWorker used `shell: true` on win32 whenever no wrapper was
//   configured, so Node joined binary + args into one raw cmd.exe command
//   line. POST /bridge/runtimes/<name>/spawn passes `body.args` straight into
//   extraArgs, so an argument like `x&echo PWNED>marker` ran a second command,
//   and `%VAR%` expanded. A binary path with a space also split.
//
// WHAT IS ASSERTED (real launches; offline; temp dirs; synthetic env):
//   A1 metacharacter argument            → arrives literally, no second command
//   A2 argument with spaces              → one argument
//   A3 trailing backslash then another   → two arguments, values intact
//   A4 `%VAR%` argument (win32)          → refused before launch, nothing runs
//   A5 shim in a directory with a space  → runs
//   A6 unsupported extension (win32)     → refused before launch
//   A7 direct .exe / POSIX binary        → no shell, arguments literal
//   A8 bridge body validation            → non-array / non-string args refused
//   A9 caret, parentheses, redirection   → literal through a shim
//   A10 shim in a directory named with &  → runs, nothing else does
//   A11 refused launch                    → recorded as a failed spawn
//   A12 bridge route end to end           → string args 400, array args literal
//   A13 empty, backslash, Unicode, ~dp0   → byte-exact through a shim
//   A14 binary not found                  → refused before launch
//   A15 relative binary                   → resolved against the WORKER cwd
//   A16 command line too long             → refused before launch, recorded
//   A17 cmd.exe choice                    → child env ComSpec or System32, never the parent's
//
// On POSIX the batch-shim cases (A4-A6) do not apply and are reported as such.

import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer } from 'node:http';

const KEEP = new Set(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir', 'COMSPEC', 'ComSpec', 'PATHEXT',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMDRIVE', 'SystemDrive']);
for (const k of Object.keys(process.env)) if (!KEEP.has(k)) delete process.env[k];

const __dirname = dirname(fileURLToPath(import.meta.url));
const LIB = join(__dirname, '..', '..', 'template', 'maddu', 'runtime', 'lib');
const lib = (f) => import(pathToFileURL(join(LIB, f)).href);
const { spawnWorker, planWindowsLaunch } = await lib('runtimes.mjs');
const WIN = process.platform === 'win32';

let failed = 0, passed = 0;
function ok(name, cond, extra = '') {
  if (cond) { console.log(`  [PASS] ${name}${extra ? ` — ${extra}` : ''}`); passed++; }
  else { console.log(`  [FAIL] ${name}${extra ? ` — ${extra}` : ''}`); failed++; }
}

// The probe: writes the argv it received (after the output path) as JSON.
const PROBE_JS = "require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)));\n";

async function makeRoot(binDirName = 'bin') {
  const root = await mkdtemp(join(tmpdir(), 'maddu-s023-'));
  for (const d of ['events', 'state', 'config', 'runtimes']) await mkdir(join(root, '.maddu', d), { recursive: true });
  const bin = join(root, binDirName);
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'probe.js'), PROBE_JS);
  // npm-style shim: cmd re-expands %* inside the shim.
  if (WIN) await writeFile(join(bin, 'probe.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0probe.js" %*\r\n`);
  return { root, bin };
}

async function runtime(root, binary, args) {
  await writeFile(join(root, '.maddu', 'runtimes', 'probe.json'), JSON.stringify({ schemaVersion: 1, name: 'probe', binary, args }) + '\n');
}

async function spawnCase(root, extraArgs) {
  let res = null, err = null;
  try { res = await spawnWorker(root, 'probe', { wait: true, task: 'noop', extraArgs, cwd: root }); } catch (e) { err = e; }
  return { res, err };
}

async function argvFrom(file) { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } }

async function shimCases() {
  const { root, bin } = await makeRoot();
  const out = join(root, 'argv.json');
  const marker = join(root, 'PWNED.txt');
  const binary = WIN ? join(bin, 'probe.cmd') : process.execPath;
  const base = WIN ? [out] : [join(bin, 'probe.js'), out];
  await runtime(root, binary, base);

  const inj = `x&echo PWNED>${marker}`;
  let { err } = await spawnCase(root, [inj]);
  let argv = await argvFrom(out);
  ok('A1 metacharacter argument: no second command ran', !existsSync(marker), err ? err.message : '');
  ok('A1 metacharacter argument: arrived literally', Array.isArray(argv) && argv[0] === inj, JSON.stringify(argv));
  await rm(out, { force: true });

  ({ err } = await spawnCase(root, ['two words', 'three little words']));
  argv = await argvFrom(out);
  ok('A2 arguments with spaces: each arrives as one argument', Array.isArray(argv) && argv.length === 2 && argv[0] === 'two words' && argv[1] === 'three little words', JSON.stringify(argv));
  await rm(out, { force: true });

  ({ err } = await spawnCase(root, ['C:\\some dir\\', 'next']));
  argv = await argvFrom(out);
  ok('A3 trailing backslash: boundaries and values intact', Array.isArray(argv) && argv.length === 2 && argv[0] === 'C:\\some dir\\' && argv[1] === 'next', JSON.stringify(argv));
  await rm(out, { force: true });

  if (WIN) {
    const r = await spawnCase(root, ['%PATH%']);
    argv = await argvFrom(out);
    ok('A4 %VAR% argument: nothing ran', argv === null, JSON.stringify(argv));
    ok('A4 %VAR% argument: launch refused with a reason', !!(r.err || r.res?.error), JSON.stringify(r.res?.error || r.err?.message || null));
    await rm(out, { force: true });
  } else ok('A4 %VAR% argument: not applicable on POSIX (no shell)', true);
  await rm(root, { recursive: true, force: true });
}

async function metaLiteralCase() {
  const { root, bin } = await makeRoot();
  const out = join(root, 'argv.json');
  await runtime(root, WIN ? join(bin, 'probe.cmd') : process.execPath, WIN ? [out] : [join(bin, 'probe.js'), out]);
  const vals = ['a^b', '(x)', '<in', '>out', 'p|q', 'a b^&c'];
  await spawnCase(root, vals);
  const argv = await argvFrom(out);
  ok('A9 caret, parentheses, redirection: literal', Array.isArray(argv) && JSON.stringify(argv) === JSON.stringify(vals), JSON.stringify(argv));
  ok('A9 no redirection file was created', !existsSync(join(root, 'out')) && !existsSync(join(root, 'in')));
  await rm(root, { recursive: true, force: true });
}

async function ampDirCase() {
  if (!WIN) { ok('A10 shim in a directory named with &: not applicable on POSIX', true); return; }
  const { root, bin } = await makeRoot('tools&sdk');
  const out = join(root, 'argv.json');
  await runtime(root, join(bin, 'probe.cmd'), [out]);
  await spawnCase(root, ['ok']);
  const argv = await argvFrom(out);
  ok('A10 shim in a directory named with &: runs and receives its argument', Array.isArray(argv) && argv[0] === 'ok', JSON.stringify(argv));
  await rm(root, { recursive: true, force: true });
}

async function refusedRecordCase() {
  if (!WIN) { ok('A11 refused launch record: not applicable on POSIX', true); return; }
  const { root, bin } = await makeRoot();
  await runtime(root, join(bin, 'probe.cmd'), []);
  const r = await spawnCase(root, ['100%']);
  const evDir = join(root, '.maddu', 'events');
  let lines = [];
  for (const n of await readdir(evDir)) lines.push(...(await readFile(join(evDir, n), 'utf8')).split('\n').filter(Boolean));
  const evs = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const spawned = evs.find((e) => e.type === 'WORKER_SPAWNED');
  const exited = evs.find((e) => e.type === 'WORKER_EXITED');
  ok('A11 refused launch: spawn returns exitCode -1 with an error', r.res?.exitCode === -1 && /refused/.test(r.res?.error || ''), JSON.stringify(r.res));
  ok('A11 refused launch: spine records the spawn with the error and no pid', !!spawned && spawned.data?.pid == null && /refused/.test(spawned.data?.error || ''));
  ok('A11 refused launch: spine records WORKER_EXITED -1', !!exited && exited.data?.exitCode === -1);
  await rm(root, { recursive: true, force: true });
}

async function bridgeRouteCase() {
  const { routeRuntimes } = await lib('bridge-routes-registries.mjs');
  const { root, bin } = await makeRoot();
  const out = join(root, 'argv.json');
  const marker = join(root, 'PWNED3.txt');
  await runtime(root, WIN ? join(bin, 'probe.cmd') : process.execPath, WIN ? [out] : [join(bin, 'probe.js'), out]);
  const srv = createServer(async (req, res) => {
    try { if (!(await routeRuntimes({ req, res, path: new URL(req.url, 'http://x').pathname, repoRoot: root }))) { res.statusCode = 404; res.end(); } }
    catch (e) { res.statusCode = 500; res.end(String(e)); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}/bridge/runtimes/probe/spawn`;
  const post = async (body) => { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const a = await post({ args: `x&echo PWNED>${marker}` });
  await new Promise((r) => setTimeout(r, 1500));
  ok('A12 bridge route: string args → 400, nothing spawned', a.status === 400 && !existsSync(out) && !existsSync(marker), JSON.stringify(a));
  const inj = `x&echo PWNED>${marker}`;
  const b = await post({ args: [inj] });
  let argv = null;
  for (let i = 0; i < 40 && argv === null; i++) { await new Promise((r) => setTimeout(r, 250)); argv = await argvFrom(out); }
  ok('A12 bridge route: array args reach the worker literally', b.status === 200 && Array.isArray(argv) && argv[0] === inj, JSON.stringify({ b, argv }));
  ok('A12 bridge route: no second command ran', !existsSync(marker));
  await new Promise((r) => srv.close(r));
  await rm(root, { recursive: true, force: true }).catch(() => {});
}

async function exactBytesCase() {
  const { root, bin } = await makeRoot();
  const out = join(root, 'argv.json');
  await runtime(root, WIN ? join(bin, 'probe.cmd') : process.execPath, WIN ? [out] : [join(bin, 'probe.js'), out]);
  const vals = ['', 'x', 'end\\\\', 'mid\\dle', 'åäö ✓', '~dp0', '*', '?', ' '];
  const r = await spawnCase(root, vals);
  const argv = await argvFrom(out);
  ok('A13 empty, backslash, Unicode, ~dp0, wildcards: byte-exact', Array.isArray(argv) && JSON.stringify(argv) === JSON.stringify(vals), JSON.stringify({ argv, err: r.res?.error }));
  await rm(root, { recursive: true, force: true });
}

async function refusedCases() {
  if (!WIN) { ok('A14-A16: batch/resolution refusals not applicable on POSIX', true); return; }
  // A14 not found
  {
    const { root } = await makeRoot();
    await runtime(root, 'maddu-s023-no-such-binary', []);
    const r = await spawnCase(root, []);
    ok('A14 binary not found: refused before launch', r.res?.exitCode === -1 && r.res?.pid == null && /not found/.test(r.res?.error || ''), JSON.stringify(r.res?.error || r.err?.message));
    await rm(root, { recursive: true, force: true });
  }
  // A15 relative binary: the worker cwd is the temp root, the test process cwd is elsewhere.
  {
    const { root } = await makeRoot('tools');
    const out = join(root, 'argv.json');
    await runtime(root, 'tools\\probe.cmd', [out]);
    ok('A15 precondition: test cwd differs from the worker cwd', process.cwd().toLowerCase() !== root.toLowerCase());
    const r = await spawnCase(root, ['rel']);
    const argv = await argvFrom(out);
    ok('A15 relative binary: resolved against the worker cwd and run', Array.isArray(argv) && argv[0] === 'rel', JSON.stringify({ argv, err: r.res?.error }));
    await rm(root, { recursive: true, force: true });
  }
  // A16 too long for cmd.exe
  {
    const { root, bin } = await makeRoot();
    const out = join(root, 'argv.json');
    await runtime(root, join(bin, 'probe.cmd'), [out]);
    const r = await spawnCase(root, ['a'.repeat(5000), 'b'.repeat(5000)]);
    const evs = [];
    for (const n of await readdir(join(root, '.maddu', 'events'))) for (const l of (await readFile(join(root, '.maddu', 'events', n), 'utf8')).split('\n').filter(Boolean)) { try { evs.push(JSON.parse(l)); } catch {} }
    ok('A16 batch command line over the limit: refused before launch', r.res?.exitCode === -1 && /8191/.test(r.res?.error || '') && (await argvFrom(out)) === null, JSON.stringify(r.res?.error));
    ok('A16 refusal recorded as a failed spawn', evs.some((e) => e.type === 'WORKER_EXITED' && e.data?.exitCode === -1));
    const p = await planWindowsLaunch(process.execPath, ['c'.repeat(33000)], process.env, root);
    ok('A16 direct exe over 32767: refused', !!p.error && /3276[67]/.test(p.error), p.error);
    // Valid boundaries must NOT be refused (exact libuv length, not an upper bound).
    const slashes = '\\'.repeat(20000);
    const q = await planWindowsLaunch(process.execPath, [slashes], process.env, root);
    ok('A16 direct exe: 20000 backslashes (no spaces) is accepted', !q.error && q.args?.[0] === slashes, q.error);
    const r2 = await spawnCase(root, ['d'.repeat(6000)]);
    const argv2 = await argvFrom(out);
    ok('A16 batch line of about 6100 characters is accepted and arrives intact', Array.isArray(argv2) && argv2[0]?.length === 6000, JSON.stringify(r2.res?.error || null));
    await rm(root, { recursive: true, force: true });
  }
}

async function comspecCase() {
  if (!WIN) { ok('A17 cmd.exe choice: not applicable on POSIX', true); return; }
  const { root, bin } = await makeRoot();
  const saved = { ComSpec: process.env.ComSpec, COMSPEC: process.env.COMSPEC };
  delete process.env.COMSPEC; process.env.ComSpec = 'C:\\custom\\evil-cmd.exe';
  const childEnv = { PATH: process.env.PATH || process.env.Path, PATHEXT: process.env.PATHEXT };
  const a = await planWindowsLaunch(join(bin, 'probe.cmd'), [], childEnv, root);
  ok('A17 ComSpec filtered out of the child env: parent ComSpec NOT used', !!a.command && !/evil-cmd/i.test(a.command) && /System32\\cmd\.exe$/i.test(a.command), a.command || a.error);
  const b = await planWindowsLaunch(join(bin, 'probe.cmd'), [], { ...childEnv, comspec: 'C:\\Windows\\System32\\..\\System32\\cmd.exe' }, root);
  ok('A17 child env ComSpec (any case) is used, verbatim', b.command === 'C:\\Windows\\System32\\..\\System32\\cmd.exe', b.command || b.error);
  // Parent SystemRoot must not steer the interpreter either.
  const savedRoot = process.env.SystemRoot; process.env.SystemRoot = 'D:\\alternate';
  const c = await planWindowsLaunch(join(bin, 'probe.cmd'), [], { ...childEnv, SystemRoot: 'C:\\Windows' }, root);
  ok('A17 parent SystemRoot not used; child SystemRoot is', c.command === 'C:\\Windows\\System32\\cmd.exe', c.command || c.error);
  process.env.SystemRoot = savedRoot;
  // Resolution uses the CHILD PATH only: a bare name that only the parent PATH can find is not found.
  const savedPath = process.env.PATH; process.env.PATH = bin + ';' + savedPath;
  const d = await planWindowsLaunch('probe', [], { PATH: 'C:\\maddu-s023-empty-dir', PATHEXT: '.CMD' }, root);
  ok('A17 bare name found only on the parent PATH: not found', !!d.error && /not found/.test(d.error), d.error || d.command);
  const e = await planWindowsLaunch('probe', [], { PATH: bin, PATHEXT: '.CMD' }, root);
  ok('A17 bare name on the child PATH: resolved', !e.error, e.error);
  process.env.PATH = savedPath;
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(root, { recursive: true, force: true });
}

async function spacedDirCase() {
  if (!WIN) { ok('A5 shim in a spaced directory: not applicable on POSIX', true); return; }
  const { root, bin } = await makeRoot('dir with space');
  const out = join(root, 'argv.json');
  await runtime(root, join(bin, 'probe.cmd'), [out]);
  const { err } = await spawnCase(root, ['ok']);
  const argv = await argvFrom(out);
  ok('A5 shim in a spaced directory: runs and receives its argument', Array.isArray(argv) && argv[0] === 'ok', err ? err.message : JSON.stringify(argv));
  await rm(root, { recursive: true, force: true });
}

async function unsupportedExtCase() {
  if (!WIN) { ok('A6 unsupported extension: not applicable on POSIX', true); return; }
  const { root, bin } = await makeRoot();
  const ps1 = join(bin, 'probe.ps1');
  await writeFile(ps1, 'exit 0\r\n');
  await runtime(root, ps1, []);
  const r = await spawnCase(root, []);
  ok('A6 unsupported extension: launch refused with a reason', !!(r.err || r.res?.error), JSON.stringify(r.res?.error || r.err?.message || null));
  await rm(root, { recursive: true, force: true });
}

async function directExeCase() {
  const { root, bin } = await makeRoot();
  const out = join(root, 'argv.json');
  const marker = join(root, 'PWNED2.txt');
  await runtime(root, 'node', [join(bin, 'probe.js'), out]);
  const inj = `y|echo PWNED>${marker}`;
  const { err } = await spawnCase(root, [inj, '%PATH%']);
  const argv = await argvFrom(out);
  ok('A7 direct executable: no second command ran', !existsSync(marker), err ? err.message : '');
  ok('A7 direct executable: arguments literal (incl. %PATH%, no shell to expand it)', Array.isArray(argv) && argv[0] === inj && argv[1] === '%PATH%', JSON.stringify(argv));
  await rm(root, { recursive: true, force: true });
}

async function bridgeValidationCase() {
  const reg = await lib('bridge-routes-registries.mjs');
  const v = reg.validateSpawnArgs;
  ok('A8 bridge: validateSpawnArgs is exported', typeof v === 'function');
  if (typeof v !== 'function') return;
  ok('A8 bridge: absent args → []', JSON.stringify(v(undefined)) === JSON.stringify({ ok: true, args: [] }));
  ok('A8 bridge: string args refused', v('x&calc').ok === false);
  ok('A8 bridge: non-string element refused', v(['a', 5]).ok === false);
  ok('A8 bridge: NUL/newline element refused', v(['a\nb']).ok === false && v(['a\u0000b']).ok === false);
  ok('A8 bridge: too many args refused', v(Array.from({ length: 257 }, () => 'a')).ok === false);
  ok('A8 bridge: ordinary array accepted', v(['--model', 'x', 'two words']).ok === true);
}

console.log(`spawn-args-injection (S02.3) on ${process.platform}`);
await shimCases();
await spacedDirCase();
await unsupportedExtCase();
await directExeCase();
await bridgeValidationCase();
await metaLiteralCase();
await ampDirCase();
await refusedRecordCase();
await bridgeRouteCase();
await exactBytesCase();
await refusedCases();
await comspecCase();
console.log('');
console.log(`spawn-args-injection: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

// `maddu check` — the checks declared as data in .maddu/config/checks.json
// (v1.162.0, slice C2 of the corrections-become-checks RFC).
//
//   maddu check [list] [--json]            validate and list (read-only)
//   maddu check run --id <id> --example   run one check on its planted example
//                                          only (read-only; v1.163.0)
//   maddu check run [--id <id>] [--json]   run them the way the gate does, with
//                                          the spawn grant 'check' (a cmd check
//                                          runs here only if its runIn says so);
//                                          exit 1 when a severity "fail" check
//                                          fails (read-only, appends nothing)
//   maddu check baseline [--id <id>]       rewrite the ratchet allowance
//
// `baseline` LOOSENS a check: old matches stop failing. The baseline lives at
// .maddu/state/checks/baseline.json and is meant to be tracked, so every
// loosening shows in a diff; when git ignores it, this command prints the
// ignore lines to add. It writes derived state and no spine event (a declared
// no-op for the mutation witness, like `architecture baseline`).

import { parseFlags } from './_args.mjs';
import { loadSpineLib, resolveWorkAndStateRoots } from './_spine.mjs';
import { loadLib, loadLibOptional } from './_libroot.mjs';

const C = { bold: '\x1b[1m', dim: '\x1b[2m', reset: '\x1b[0m', ok: '\x1b[32m', warn: '\x1b[33m', bad: '\x1b[31m' };
const SUBS = ['list', 'run', 'baseline'];
const USAGE = [
  'Usage:',
  '  maddu check [list] [--json]',
  '  maddu check run [--id <id>] [--json]',
  '  maddu check run --id <id> --example [--json]',
  '  maddu check baseline [--id <id>]',
].join('\n');

function fail(msg, code = 1) {
  console.error(`maddu check: ${msg}`);
  if (code === 2) console.error(USAGE);
  process.exit(code);
}

async function workRootOf() {
  const { paths } = await loadSpineLib();
  const r = await resolveWorkAndStateRoots(paths);
  if (!r) fail('no .maddu/ found here — run inside a Máddu repo', 1);
  return r.workRoot;
}

async function stateRootOf() {
  const { paths } = await loadSpineLib();
  const r = await resolveWorkAndStateRoots(paths);
  return r ? r.stateRoot || r.workRoot : null;
}

const MARK = { pass: `${C.ok}✓${C.reset}`, fail: `${C.bad}✗${C.reset}`, warn: `${C.warn}!${C.reset}`, skipped: `${C.dim}–${C.reset}` };

async function list(flags, positional) {
  if (positional.length) fail(`unexpected argument "${positional[0]}"`, 2);
  const lib = await loadLib('declared-checks.mjs');
  const loaded = await lib.loadChecks(await workRootOf());
  const checks = (loaded.checks || []).map((c) => ({
    id: c.id, kind: c.kind, severity: c.severity,
    ...(c.kind === 'cmd' ? { runIn: c.runIn } : {}),
    ...(c.ratchet ? { ratchet: true } : {}),
    sources: c.sources.length,
  }));
  if (flags.json === true) {
    process.stdout.write(JSON.stringify({ exists: loaded.exists, error: loaded.error, checks }, null, 2) + '\n');
    if (loaded.error) process.exit(1);
    return;
  }
  if (!loaded.exists) { console.log('No declared checks (.maddu/config/checks.json does not exist).'); return; }
  if (loaded.error) fail(`invalid .maddu/config/checks.json: ${loaded.error}`, 1);
  console.log(`${C.bold}Declared checks${C.reset}  ${checks.length}`);
  for (const c of checks) {
    const extra = [c.severity === 'warn' ? 'warn' : null, c.ratchet ? 'ratchet' : null, c.runIn ? `runIn: ${c.runIn.join(',')}` : null, c.sources ? `${c.sources} source(s)` : null].filter(Boolean).join(' · ');
    console.log(`  ${c.id}  ${C.dim}${c.kind}${extra ? `  ${extra}` : ''}${C.reset}`);
  }
}

async function run(flags, positional) {
  if (positional.length) fail(`unexpected argument "${positional[0]}"`, 2);
  const onlyId = flags.id === undefined ? null : flags.id;
  if (onlyId !== null && typeof onlyId !== 'string') fail('--id needs a check id', 2);
  const lib = await loadLib('declared-checks.mjs');
  if (flags.example !== undefined) {
    if (flags.example !== true) fail('--example takes no value', 2);
    if (onlyId === null) fail('--example needs --id <check-id>', 2);
    const ex = await lib.runCheckExample({ workRoot: await workRootOf(), checkId: onlyId });
    if (flags.json === true) process.stdout.write(JSON.stringify(ex, null, 2) + '\n');
    else if (ex.ok) console.log(`  ${MARK.pass} ${onlyId} fails on its example: ${ex.result.outcome} — ${C.dim}${ex.result.summary}${C.reset}`);
    else console.error(`  ${MARK.fail} ${onlyId}: ${ex.reason}`);
    process.exit(ex.ok ? 0 : 1);
  }
  const res = await lib.runChecks({ workRoot: await workRootOf(), policyRoot: await stateRootOf(), spawn: 'check', onlyId });
  if (flags.json === true) {
    process.stdout.write(JSON.stringify({ exists: res.exists, error: res.error, failed: res.failed, checks: res.gate.evidence?.checks || [] }, null, 2) + '\n');
  } else if (!res.exists) {
    console.log('No declared checks (.maddu/config/checks.json does not exist).');
  } else if (res.error) {
    console.error(`maddu check: ${res.gate.message}`);
  } else {
    for (const r of res.results) {
      console.log(`  ${MARK[r.status] || '?'} ${r.id}  ${C.dim}${r.summary}${C.reset}`);
      if (r.status === 'fail') console.log(`      fix: ${r.fix}`);
    }
    const n = (s) => res.results.filter((r) => r.status === s).length;
    console.log(`${C.bold}${n('pass')} passed · ${n('fail')} failed · ${n('warn')} warned · ${n('skipped')} skipped${C.reset}`);
  }
  if (res.failed) process.exit(1);
}

async function baseline(flags, positional) {
  if (positional.length) fail(`unexpected argument "${positional[0]}"`, 2);
  const onlyId = flags.id === undefined ? null : flags.id;
  if (onlyId !== null && typeof onlyId !== 'string') fail('--id needs a check id', 2);
  // Declared no-op: writes derived state (the ratchet allowance), no spine event.
  (await loadLibOptional('mutation-witness.mjs'))?.witnessNoop?.('derived-state-write:checks-baseline');
  const lib = await loadLib('declared-checks.mjs');
  let res;
  try { res = await lib.writeCheckBaseline(await workRootOf(), { onlyId }); }
  catch (e) { fail(e.message, 1); }
  console.log(`${C.bold}Wrote the checks baseline${C.reset}  ${res.path}`);
  for (const c of res.checks) {
    console.log(`  ${c.id}  allowance ${c.before} → ${c.after}${c.skipped ? `  ${C.warn}(${c.skipped} matched file(s) not read)${C.reset}` : ''}`);
  }
  console.log(`  ${C.warn}This loosens the check: matches present now stop failing.${C.reset} Review the diff of the baseline before you commit it.`);
  if (res.ignored) {
    console.log(`  ${C.warn}git ignores the baseline here, so it will not travel with the branch.${C.reset} Replace the .gitignore line that ignores .maddu (such as .maddu/) with these lines; adding them below it is not enough:`);
    for (const l of res.ignoreLines) console.log(`    ${l}`);
  }
}

export default async function check(argv) {
  const { flags, positional } = parseFlags(argv);
  // The subcommand must come first: the mutation witness and the receipts
  // classify the first argument, so `check --id x baseline` would be recorded
  // as a read while it writes.
  if (positional.length && typeof argv[0] === 'string' && argv[0].startsWith('-')) {
    fail(`put the subcommand first (maddu check ${positional[0]} …)`, 2);
  }
  const sub = positional[0] === undefined ? 'list' : positional[0];
  if (!SUBS.includes(sub)) fail(`unknown subcommand "${sub}"`, 2);
  const rest = positional.slice(1);
  if (sub === 'list') return list(flags, rest);
  if (sub === 'run') return run(flags, rest);
  if (sub === 'baseline') return baseline(flags, rest);
  return fail(`unknown subcommand "${sub}"`, 2);
}

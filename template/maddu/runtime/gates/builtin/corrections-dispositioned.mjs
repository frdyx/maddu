// corrections-dispositioned — v1.163.0 (slice C3 of the corrections-become-checks RFC).
//
// Every operator correction should end in exactly one disposition:
// eliminated (a commit), check (a proven declared check), prose (a learn
// bullet) or rejected. This gate makes the ones that haven't visible:
//
//   - a correction open more than 14 days (the oldest five are named);
//   - a `check` disposition whose proof is stale (the check entry or its
//     ratchet allowance changed since it was proven), uncovered (the real tree
//     no longer reads the files it checks) or unverifiable (its stored reason
//     text is missing or altered);
//   - a declared check whose `sources` names no correction on the spine;
//   - an invalid checks.json.
//
// Severity `warn`: it never blocks. Corrections and their stored text are read
// from the STATE root; checks.json and the baseline from the WORK root (a
// worktree's branch carries its own checks). The age test is always run, even
// when checks.json is invalid. `ctx.now` (ms) may be injected by tests.

import { resolveCorrections, OPEN_STATES } from '../../lib/corrections.mjs';

const MAX_OPEN_MS = 14 * 24 * 60 * 60 * 1000;
const SHOW = 5;

export default {
  id: 'corrections-dispositioned',
  label: 'corrections dispositioned',
  severity: 'warn',
  description: 'operator corrections do not stay open past 14 days, and check dispositions stay proven (current entry, covered files, intact reason text).',
  run: async (ctx) => {
    const stateRoot = ctx.roots?.stateRoot || ctx.repoRoot;
    const workRoot = ctx.roots?.workRoot || ctx.repoRoot;
    const now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
    let events = [];
    try { events = await ctx.spine.readAll(stateRoot); }
    catch (e) { return { ok: false, message: `cannot read the spine: ${e.message}` }; }

    const r = await resolveCorrections({ events, stateRoot, workRoot });
    const problems = [];
    const evidence = {};

    const overdue = r.items
      .filter((i) => OPEN_STATES.includes(i.effective) && Number.isFinite(Date.parse(i.ts)) && now - Date.parse(i.ts) > MAX_OPEN_MS)
      .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    if (overdue.length) {
      const days = (i) => Math.floor((now - Date.parse(i.ts)) / (24 * 60 * 60 * 1000));
      const shown = overdue.slice(0, SHOW).map((i) => `${i.id} (${days(i)}d)`);
      problems.push(`${overdue.length} correction(s) open more than 14 days: ${shown.join(', ')}${overdue.length > SHOW ? ` and ${overdue.length - SHOW} more` : ''} — resolve each with \`maddu correct resolve\``);
      evidence.overdue = overdue.map((i) => i.id);
    }

    const byState = (s) => r.items.filter((i) => i.effective === s).map((i) => i.id);
    const stale = byState('check-stale');
    const uncovered = byState('check-uncovered');
    const unverifiable = byState('unverifiable');
    if (stale.length) problems.push(`${stale.length} check proof(s) stale (the check or its baseline changed): ${stale.join(', ')} — re-prove with \`maddu correct resolve <id> --check <check-id> --replace\``);
    if (uncovered.length) problems.push(`${uncovered.length} check(s) no longer read the files they check: ${uncovered.join(', ')}`);
    if (unverifiable.length) problems.push(`${unverifiable.length} disposition(s) with missing or altered reason text: ${unverifiable.join(', ')} — see \`maddu correct status --verify\``);
    Object.assign(evidence, stale.length ? { stale } : {}, uncovered.length ? { uncovered } : {}, unverifiable.length ? { unverifiable } : {});

    if (r.checksInvalid) {
      problems.push(`checks.json is invalid: ${r.loaded?.error || 'unknown error'} — no check counts as enforced until it is fixed`);
    } else if (r.loaded?.checks) {
      const known = new Set(r.items.map((i) => i.id));
      const dangling = [];
      for (const c of r.loaded.checks) for (const s of c.sources) if (!known.has(s)) dangling.push(`${c.id} → ${s}`);
      if (dangling.length) {
        problems.push(`${dangling.length} check source(s) name no recorded correction: ${dangling.join(', ')}`);
        evidence.dangling = dangling;
      }
    }

    if (problems.length) return { ok: false, message: problems.join('; '), evidence };
    const c = r.counts;
    return { ok: true, message: `${r.items.length} correction(s): ${c.open} open · ${c.check} check · ${c.eliminated} eliminated · ${c.prose} prose · ${c.rejected} rejected` };
  },
};

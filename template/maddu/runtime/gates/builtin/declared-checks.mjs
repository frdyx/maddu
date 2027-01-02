// declared-checks — v1.162.0 (slice C2 of the corrections-become-checks RFC).
//
// Runs the checks declared as data in .maddu/config/checks.json (the work
// root: a worktree's branch carries its own checks and baseline) and puts each
// failing check's `fix` line in the message, so the lesson appears at the
// moment it matters instead of being injected into a session up front.
//
// Severity `safety` so it CAN fail: a failing `severity:"fail"` check fails the
// gate; failing `warn` checks, checks that matched or read nothing, and `cmd`
// checks not granted here make it WARN. No checks.json → skipped (ok).
//
// A `cmd` check spawns only when the runner passed a grant (lib/gates.mjs
// runGates opts.spawn, delivered as this run's frozen second argument) that
// the check's `runIn` names. The grant is never read from ctx.

import { runChecks } from '../../lib/declared-checks.mjs';

export default {
  id: 'declared-checks',
  label: 'declared checks',
  severity: 'safety',
  description: 'checks declared in .maddu/config/checks.json pass (pattern, json-path, granted cmd).',
  run: async (ctx, grant) => {
    const spawn = grant && Object.isFrozen(grant) && typeof grant.spawn === 'string' ? grant.spawn : null;
    const workRoot = ctx.roots?.workRoot || ctx.repoRoot;
    const policyRoot = ctx.roots?.stateRoot || ctx.repoRoot;
    const res = await runChecks({ workRoot, policyRoot, spawn });
    return res.gate;
  },
};

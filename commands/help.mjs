// `maddu help` — interactive discovery guide for the v0.18 UX shell.
//
// Renders a tree of slash commands by topic, with one-line descriptions
// and example invocations. The cousin `/maddu-help` slash command points
// at this same surface from inside Claude Code / Codex.
//
// Output is plain text with ANSI colors when stdout is a TTY. No
// dependencies; reads only from process state + lists baked into this
// file (the framework's authoritative slash-command roster).
//
// Flags:
//   --topic <name>   filter to one topic group (autopilot|planning|review|team|cost|skills|admin)
//   --format <mode>  text (default) | json

import { parseFlags } from './_args.mjs';

// Slash-command roster. Kept in sync with template/maddu/agent-files/commands/.
// v0.19.1 (A3): phase tags removed — every entry below is shipping and live.
const ROSTER = [
  {
    topic: 'discovery',
    title: 'Discovery & doctor',
    items: [
      { name: '/maddu-help',    line: 'Print this guide.',                              under: 'help' },
      { name: '/maddu-doctor',  line: 'Run hard-rule gates and surface findings.',      under: 'doctor' },
      { name: '/maddu-suggest <task>', line: 'Recommend a slash command + lane for a vague task.', under: 'suggest' },
      { name: '/maddu-audit',   line: 'Framework-coherence self-audit (dead events, drift, orphans).', under: 'audit' },
      { name: '/maddu-architecture', line: 'Declared architecture contract vs the real import graph → drift + diagram.', under: 'architecture' },
      { name: '/maddu-debt',    line: 'Ledger of deliberate-shortcut markers; flags the ones with no upgrade trigger.', under: 'debt' },
      { name: '/maddu-insights', line: "What's actually utilized vs merely defined, across registered workspaces.", under: 'insights' },
    ],
  },
  {
    topic: 'autopilot',
    title: 'Autopilot (end-to-end)',
    items: [
      { name: '/maddu-autopilot <task>', line: 'Register → claim → plan-exec-verify-fix → slice-stop.', under: 'register, suggest, lane claim, pipeline run, slice-stop' },
      { name: '/maddu-blast <task>',     line: 'Chained autonomous run; standard tier required.',      under: 'register, lane claim, loop, slice-stop' },
      { name: '/maddu-ralph <task>',     line: 'Persist-until-done loop: iterate then verify, until green or stuck.', under: 'loop ralph' },
      { name: '/maddu-plan-loop <plan-id>', line: "Walk a plan's phases, re-running verify between them.", under: 'loop plan' },
      { name: '/maddu-coordinate <plan-id>', line: 'Drive a multi-phase plan via the runtime-agnostic coordinator.', under: 'coordinator' },
    ],
  },
  {
    topic: 'planning',
    title: 'Planning & review',
    items: [
      { name: '/maddu-plan <topic>',         line: 'Run the plan stage only; write a plan artifact.', under: 'goal, phase, brief' },
      { name: '/maddu-review [<slice-id>]',  line: 'Post-stop review of the current or named slice.',  under: 'review' },
      { name: '/maddu-orient',               line: 'Session-start briefing: goal progress, counters, timeline, handoff.', under: 'orient' },
      { name: '/maddu-handoff [<markdown> | show]', line: 'Set or show the curated "▶ RESUME HERE" cross-session handoff.', under: 'handoff set, handoff show' },
      { name: '/maddu-correct "<text>"',      line: "Record the operator's correction; it stays open until resolved (status · resolve).", under: 'correct, correct status, correct resolve' },
      { name: '/maddu-check',                 line: 'Declared checks: list them, run them, or rewrite a ratchet allowance (a loosening).', under: 'check, check run, check baseline' },
      { name: '/maddu-blueprint',            line: 'Export a portable, variable-driven blueprint of how a project was built.', under: 'blueprint' },
    ],
  },
  {
    topic: 'team',
    title: 'Team & advisors',
    items: [
      { name: '/maddu-team <N> <task>',          line: 'Spawn N child sessions with disjoint lanes.',      under: 'team open' },
      { name: '/maddu-advise <runtime> <prompt>', line: 'Non-claiming advisor query; artifact-only.',     under: 'advise' },
    ],
  },
  {
    topic: 'cost',
    title: 'Status & cost',
    items: [
      { name: '/maddu-status',  line: 'Pretty-print sessions, lanes, gates, reviews, teams.', under: 'status, brief' },
      { name: '/maddu-cost',    line: 'Token/call rollup per session, day, runtime.',         under: 'cost' },
    ],
  },
  {
    topic: 'skills',
    title: 'Skills & notes',
    items: [
      { name: '/maddu-skill <verb> <args>', line: 'List, search, create, apply, delete skills.',  under: 'skill' },
      { name: '/maddu-note <text>',         line: 'One-liner into the operator inbox.',          under: 'mailbox send' },
      { name: '/maddu-skills-review',       line: 'List detector-found skill candidates; materialize or reject.', under: 'skill' },
      { name: '/maddu-learn',               line: 'Mine past sessions for failed→succeeded pairs; distil corrections.', under: 'learn' },
    ],
  },
  {
    topic: 'corpus',
    title: 'Search, memory & tasks',
    items: [
      { name: '/maddu-search <query>',      line: 'Cross-corpus search: events, memory, skills, mailbox.', under: 'search' },
      { name: '/maddu-memory [verb]',       line: 'List / search / extract hindsight memory facts.',        under: 'memory list, memory search, memory extract' },
      { name: '/maddu-task [verb] <args>',  line: 'List / show / create / update / complete tasks.',        under: 'task list, task show, task create, task update, task complete' },
    ],
  },
  {
    topic: 'admin',
    title: 'Admin & governance',
    items: [
      { name: '/maddu-cancel', line: 'Stop the current slice cleanly (heartbeat-close + slice-stop).', under: 'session close, slice-stop' },
      { name: '/maddu-governance [show | set <tier>]', line: 'Switch or show the governance tier; hard rules immutable regardless.', under: 'governance show, governance set' },
      { name: '/maddu-log',     line: 'Audited receipt log; filter by --since / --lane / --op.',       under: 'log' },
      { name: '/maddu-plugin [list | info | enable | disable <name>]', line: 'Capabilities that live outside the core.', under: 'plugin' },
      { name: '/maddu-mcp [<verb>]',    line: 'List, install, or inspect MCP server templates.',        under: 'mcp' },
    ],
  },
  {
    topic: 'tools',
    title: 'Default tools (v1.1.0)',
    items: [
      { name: '/maddu-git <argv…>',     line: 'Audited git wrapper; refuses empty -m and `push -f`.',        under: 'git' },
      { name: '/maddu-test [opts]',     line: 'Project tests; legacy auto-detect by default, adaptive profiles with --profile.', under: 'test' },
      { name: '/maddu-self-test [opts]', line: 'Run the Máddu source self-test suite (quick by default).',    under: 'self-test' },
      { name: '/maddu-format [argv…]',  line: 'Auto-detect formatter (prettier / npm run format).',          under: 'format' },
      { name: '/maddu-lint [argv…]',    line: 'Auto-detect linter (eslint / npm run lint).',                 under: 'lint' },
      { name: '/maddu-install <pkgs…>', line: 'Audited dep install (npm/pnpm/yarn). Refuses empty list.',    under: 'install' },
    ],
  },
  {
    topic: 'bridges',
    title: 'Bridge lifecycle (v1.2.1)',
    items: [
      { name: 'maddu bridges list',     line: 'List every running Máddu bridge with pid/port/repoRoot.',     under: 'bridges list' },
      { name: 'maddu bridges kill-all', line: 'SIGTERM every detected bridge (SIGKILL after 3s).',            under: 'bridges kill-all' },
      { name: 'maddu start --port N',   line: 'Bind the bridge to a non-default port.',                       under: 'start' },
    ],
  },
  {
    topic: 'trust',
    title: 'Supply-chain trust (v1.2.0)',
    items: [
      { name: '/maddu-trust',                        line: 'Audit direct deps for freshness, pins, CVEs.',                under: 'trust audit' },
      { name: 'maddu trust pin <pkg> --version <v>', line: 'Lock a package version in .maddu/config/trust.json.',         under: 'trust pin' },
      { name: 'maddu trust verify',                  line: 'Every pin matches package.json + installed.',                 under: 'trust verify' },
      { name: 'maddu trust report',                  line: 'Write a Markdown audit report under .maddu/state/.',          under: 'trust report' },
    ],
  },
];

const C = {
  bold:  (s) => process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s,
  dim:   (s) => process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s,
  cyan:  (s) => process.stdout.isTTY ? `\x1b[36m${s}\x1b[0m` : s,
  yellow:(s) => process.stdout.isTTY ? `\x1b[33m${s}\x1b[0m` : s,
};

function printText(roster) {
  console.log(C.bold('Máddu — the no-learning-curve guide'));
  console.log('');
  console.log('Inside Claude Code or Codex CLI, you can type slash commands directly.');
  console.log('From a shell, the verbose ' + C.cyan('maddu <cmd>') + ' surface is always available.');
  console.log('');
  console.log(C.bold('Natural language works too:'));
  console.log('  type "ship the login form" or "status" and the agent will dispatch');
  console.log('  the right slash command and tell you which one it picked.');
  console.log('');
  console.log(C.bold('Slash commands by topic:'));
  console.log('');

  for (const group of roster) {
    console.log('  ' + C.bold(group.title));
    for (const item of group.items) {
      console.log('    ' + C.cyan(item.name.padEnd(34)) + ' ' + item.line);
      console.log('      ' + C.dim('└─ ' + item.under));
    }
    console.log('');
  }

  console.log(C.bold('Discovery helpers:'));
  console.log('  ' + C.cyan('maddu suggest --task "<vague task>"') + '   recommends a slash command + lane');
  console.log('  ' + C.cyan('maddu help --format json') + '              machine-readable roster');
  console.log('  ' + C.cyan('maddu doctor') + '                          hard-rule + gate diagnostics');
}

function filterByTopic(roster, topic) {
  if (!topic) return roster;
  const match = roster.filter((g) => g.topic === topic);
  return match.length ? match : roster;
}

export default async function help(argv) {
  const { flags } = parseFlags(argv);
  const topic = flags.topic || null;
  const format = flags.format || 'text';
  const filtered = filterByTopic(ROSTER, topic);
  if (format === 'json') {
    process.stdout.write(JSON.stringify({ topics: filtered }, null, 2) + '\n');
    return;
  }
  printText(filtered);
}

#!/usr/bin/env node
// dogfood-findings (v1.163.2) — three defects found by running the
// corrections loop on Máddu's own spine.
//
//   1  evolve's two gate detectors judged "already corrected" by different
//      rules. uncorrected-gate took ANY correction whose text contained the
//      gate id (a plain substring, so a correction about `cost-budget` also
//      covered a gate named `cost`); gate-flap only took a correction whose
//      text was exactly its own suggested draft. A written correction that
//      names the gate cleared one flag and left the other. Both now use one
//      rule: a correction naming the gate id as a whole token covers both.
//   2  The recency gates said "newest receipt has a future or out-of-window
//      timestamp" for a receipt that is merely old. The message now says which:
//      dated in the future, older than the window (with its age), or no valid
//      timestamp.
//   3  The CLAUDE.md learn block's heading said every bullet was distilled by
//      `maddu learn` from failed→succeeded tool calls; `maddu correct resolve
//      --prose` writes bullets there too. The heading now names both.

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hermeticEnv } from './_hermetic-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const CLI = join(ROOT, 'bin', 'maddu.mjs');
const LIB = join(ROOT, 'template', 'maddu', 'runtime', 'lib');
const lib = (name) => import(pathToFileURL(join(LIB, name)).href);

let passed = 0, failed = 0;
function ok(name, cond, extra = '') {
  console.log(`  ${cond ? '[PASS]' : '[FAIL]'} ${name}${extra ? ` - ${String(extra).slice(0, 300)}` : ''}`);
  if (cond) passed++; else failed++;
}
const temps = [];

try {
  // ── 1 one "already corrected" rule for both gate detectors ──
  {
    const { planEvolution } = await lib('evolve.mjs');
    let seq = 0;
    const ev = (id, type, actor, data) => ({ v: 1, id, ts: `2026-01-01T00:${String(Math.floor(seq / 60)).padStart(2, '0')}:${String(seq++ % 60).padStart(2, '0')}.000Z`, type, actor, lane: null, data });
    const base = () => {
      seq = 0;
      const evs = [
        ev('evt_r1', 'SESSION_AUTO_REGISTERED', 'ses_1', { sessionId: 'ses_1', label: 'A', role: 'implementer', source: 'cli' }),
        ev('evt_r2', 'SESSION_AUTO_REGISTERED', 'ses_2', { sessionId: 'ses_2', label: 'B', role: 'implementer', source: 'cli' }),
      ];
      for (let i = 0; i < 3; i++) {
        const sid = i % 2 === 0 ? 'ses_1' : 'ses_2';
        const g = (gateId, okv, n) => evs.push(ev(`evt_${gateId}_${n}${i}`, 'GATE_RAN', sid, { gateId, ok: okv, severity: 'warn', durationMs: 1, status: okv ? 'pass' : 'fail' }));
        g('flappy', false, 'f'); g('flappy', true, 'o');   // flaps → gate-flap + uncorrected-gate
        g('cost', false, 'f');                              // never recovers → uncorrected-gate
      }
      return evs;
    };
    const learnFact = (text) => ev(`evt_p${seq}`, 'LEARN_CORRECTION_WRITTEN', null, { correctionId: `cor_${seq}`, category: 'quirk', destination: 'memory', target: 'memory.ndjson', fact: { id: `cor_${seq}`, text } });
    const prose = (text) => ev(`evt_q${seq}`, 'LEARN_CORRECTION_WRITTEN', null, { correctionId: `cor_c_${seq}`, category: 'correction', destination: 'agent-file', target: 'evt_x', correction: { id: `cor_c_${seq}`, text, category: 'correction' } });
    const recs = (evs) => planEvolution(evs).recommendations;
    const has = (rs, detector, gate) => rs.some((r) => r.detector === detector && r.summary.includes(`\`${gate}\``));

    const r0 = recs(base());
    ok('1 control: with no correction, flappy gets gate-flap and uncorrected-gate, cost gets uncorrected-gate',
      has(r0, 'gate-flap', 'flappy') && has(r0, 'uncorrected-gate', 'flappy') && has(r0, 'uncorrected-gate', 'cost'), JSON.stringify(r0.map((r) => r.summary)));

    const r1 = recs([...base(), prose('Before a slice-stop says done, run the gate: flappy flags a done claim with no proof.')]);
    ok('1 a correct --prose correction naming the gate covers BOTH gate-flap and uncorrected-gate',
      !has(r1, 'gate-flap', 'flappy') && !has(r1, 'uncorrected-gate', 'flappy') && has(r1, 'uncorrected-gate', 'cost'), JSON.stringify(r1.map((r) => r.summary)));

    const r2 = recs([...base(), learnFact('`flappy` fails when the cache is cold — warm it first')]);
    ok('1 a learn fact naming the gate (in backticks) covers both too',
      !has(r2, 'gate-flap', 'flappy') && !has(r2, 'uncorrected-gate', 'flappy'), JSON.stringify(r2.map((r) => r.summary)));

    const r3 = recs([...base(), learnFact('cost-budget: keep the ledger under the cap')]);
    ok('1 a correction about cost-budget does NOT cover a gate named cost (whole-token match)',
      has(r3, 'uncorrected-gate', 'cost'), JSON.stringify(r3.map((r) => r.summary)));

    const r4 = recs([...base(), learnFact('flappy-v2 is the replacement; run it in CI')]);
    ok('1 a correction about flappy-v2 does NOT cover flappy',
      has(r4, 'gate-flap', 'flappy') && has(r4, 'uncorrected-gate', 'flappy'), JSON.stringify(r4.map((r) => r.summary)));

    const r6 = recs([...base(), learnFact('cost.budget and v2/cost and costé are other gates')]);
    ok('1 ids joined by a dot or slash, or with a non-ASCII letter, do not name cost (Codex R1)',
      has(r6, 'uncorrected-gate', 'cost'), JSON.stringify(r6.map((r) => r.summary)));
    const r6b = recs([...base(), learnFact('cost\u{10400} and \u{10400}cost and cost.\u{10400} are other gates')]);
    ok('1 a letter outside the Basic Multilingual Plane joins too — code points, not UTF-16 units (Codex R2)',
      has(r6b, 'uncorrected-gate', 'cost'), JSON.stringify(r6b.map((r) => r.summary)));
    const r7 = recs([...base(), learnFact('Warm the cache before running flappy. Then cost.')]);
    ok('1 a gate named at the end of a sentence ("… flappy.") is still named',
      !has(r7, 'gate-flap', 'flappy') && !has(r7, 'uncorrected-gate', 'flappy') && !has(r7, 'uncorrected-gate', 'cost'), JSON.stringify(r7.map((r) => r.summary)));

    const flapRec = r0.find((r) => r.detector === 'gate-flap');
    const r5 = recs([...base(), learnFact(`${flapRec.summary}. ${flapRec.draft}`)]);
    ok('1 an adopted gate-flap rec (its exact text) still covers it — the old rule keeps working',
      !has(r5, 'gate-flap', 'flappy'), JSON.stringify(r5.map((r) => r.summary)));
  }

  // ── 2 the recency message says why ──
  {
    const vr = await lib('verification-recency.mjs');
    const NOW = Date.parse('2027-01-02T12:00:00.000Z');
    const DAY = 86400000;
    const iso = (ms) => new Date(NOW + ms).toISOString();
    const pair = (ts) => [
      { id: 's1', type: 'VERIFICATION_STARTED', ts: iso(-100 * DAY), data: { kind: 'self-test', profile: 'quick' } },
      { id: 'r1', type: 'VERIFICATION_RAN', ts, data: { kind: 'self-test', startedId: 's1', profile: 'quick', result: 'pass', complete: true, counts: { pass: 1, fail: 0 } } },
    ];
    const verdict = (ts) => vr.recencyGateVerdict(pair(ts), 'ok', { kind: 'self-test', ttlMs: 14 * DAY, nowMs: NOW, profileOk: () => true, label: 'self-test', ttlLabel: '14d' });

    const old = verdict(iso(-78 * DAY));
    ok('2 an old receipt is called old, with its age and the window, never "future"',
      old.ok === false && /older than 14d/.test(old.message) && /78d/.test(old.message) && !/future/i.test(old.message), old.message);
    const fut = verdict(iso(2 * DAY));
    ok('2 a future-dated receipt is called future-dated', fut.ok === false && /in the future/.test(fut.message) && !/older than/.test(fut.message), fut.message);
    const bad = verdict('not-a-date');
    ok('2 a receipt with no usable timestamp says so', bad.ok === false && /no valid timestamp/.test(bad.message), bad.message);
    const fresh = verdict(iso(-DAY));
    ok('2 control: a fresh pass is still green', fresh.ok === true, fresh.message);
  }

  // ── 3 the learn block heading names both writers (run for real) ──
  {
    const repo = await mkdtemp(join(tmpdir(), 'maddu-dogfood-'));
    temps.push(repo);
    const g = (...a) => spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...a], { cwd: repo, encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    await writeFile(join(repo, 'README.md'), 'fixture\n');
    g('add', 'README.md'); g('commit', '-q', '-m', 'init');
    await mkdir(join(repo, '.maddu', 'events'), { recursive: true });
    const cli = (args) => spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: 'utf8', timeout: 120000, env: hermeticEnv() });
    const c = cli(['correct', 'Run the generator after editing docs.']);
    const id = (String(c.stdout).match(/evt_[\w]+/) || [])[0];
    const r = id ? cli(['correct', 'resolve', id, '--prose', 'kept as an agent rule']) : { status: -1, stdout: c.stdout + c.stderr };
    let md = ''; try { md = await readFile(join(repo, 'CLAUDE.md'), 'utf8'); } catch {}
    const head = md.slice(0, md.indexOf('- Run the generator'));
    ok('3 correct resolve --prose writes its bullet into the learn block', r.status === 0 && md.includes('- Run the generator after editing docs.'), (r.stdout || '') + (r.stderr || ''));
    ok('3 the block heading names maddu correct as a writer, not only maddu learn',
      /maddu correct/.test(head) && /maddu learn/.test(head), head);
    ok('3 the heading no longer says every bullet came from failed→succeeded tool calls',
      !/Distilled by `maddu learn` from past failed→succeeded tool calls/.test(head), head);
  }
} catch (e) {
  failed++;
  console.log(`dogfood-findings: harness error ${e && e.stack || e}`);
} finally {
  for (const t of temps) await rm(t, { recursive: true, force: true }).catch(() => {});
}

console.log(`\ndogfood-findings: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

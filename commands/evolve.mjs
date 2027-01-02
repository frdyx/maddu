// `maddu evolve` — the recommend-only evolution planner (EXP phase 3).
//
// Deterministic detectors over the experience projection produce evidence-
// backed improvement recommendations; NOTHING is ever applied automatically.
// Adoption is THIS verb's explicit `adopt` subcommand, and it routes ONLY
// through existing write paths (design §6, mirroring earned autonomy):
//   memory     → LEARN_CORRECTION_WRITTEN (destination 'memory', full fact)
//                + hindsight.appendFactIfNew — rebuild-safe, gate-traceable.
//   agent-file → LEARN_CORRECTION_WRITTEN (destination 'agent-file',
//                correction {id,text,category}) + the learn marker-block
//                rewrite — the learn-corrections-coherent gate traces it.
//   skill      → skills.saveSkill (emits SKILL_CREATED/UPDATED).
//   gate / workflow / tool-pattern → stdout draft with placement
//                instructions only; no programmatic writer exists and
//                inventing one is a deliberate later decision.
//
// Subcommands:
//   plan | (bare) [--json]   run the detectors, print recommendations (or the
//                            honest no-op) — pure re-derivation, no store
//   adopt <rec-id> [--to memory|agent-file] [--json]
//       operator-gated apply via the routes above. `--to` lets the operator
//       route a correction-class rec (category `memory`) into the CLAUDE.md
//       learn block instead of memory — the two destinations are the same
//       correction pipeline, and the CHOICE of destination is the operator's
//       (no detector presumes to pick agent-file on its own).
//
// Exit: 0 ok, 1 rec-id not found (or adopt refused), 2 usage error.

import { createHash } from 'node:crypto';
import { parseFlags } from './_args.mjs';
import { findRepoRoot } from './_resolve.mjs';
import { loadLib, loadLibOptional } from './_libroot.mjs';
import { envActingSid } from './_spine.mjs';

const ANSI = {
  dim: '\x1b[2m', bold: '\x1b[1m', reset: '\x1b[0m',
  ok: '\x1b[32m', warn: '\x1b[33m', fail: '\x1b[31m', accent: '\x1b[35m',
};

// The learn convention (commands/learn.mjs correctionIdFor), reused verbatim
// so adopted corrections are indistinguishable from learn-mined ones.
function correctionIdFor(candidateId, destination, text) {
  const h = createHash('sha256').update([candidateId, destination, text].join('\x00')).digest('hex').slice(0, 12);
  return 'cor_' + h;
}

// ── adopt --as-check (v1.163.0, slice C3) ──────────────────────────────────
// A recommendation becomes a DECLARED check plus the correction it answers.
// Order is append-first: validate the merged checks.json, append the
// correction (tagged evolve / rec-<hash> / adopt-<hash>), THEN write the entry
// naming it. A crash in between leaves an open correction and no entry; the
// re-run finds the correction by its adopt- tag (in any state) and writes the
// entry — never a second correction. The check is declared, not enforced:
// `maddu correct resolve <id> --check <check-id>` proves it.
const CHECK_KINDS = ['pattern-absent', 'pattern-present', 'json-path', 'cmd'];
const PLACEHOLDER_SOURCE = 'evt_00000000000000_000000';

function hex12(v) { return createHash('sha256').update(String(v)).digest('hex').slice(0, 12); }
function listFlag(v) { return String(v).split(',').map((x) => x.trim()).filter(Boolean); }

function checkEntryFromFlags(flags) {
  const need = (name) => {
    const v = flags[name];
    if (typeof v !== 'string' || !v.length) throw new Error(`--${name} is required with --as-check`);
    return v;
  };
  // Every flag is also read statically below (flags.x / flags['x']) — the
  // flag-allowlist generator cannot see need()'s dynamic reads.
  if (flags['check-id'] === undefined || flags.kind === undefined || flags.fix === undefined) throw new Error('--as-check needs --check-id, --kind and --fix');
  const entry = { id: need('check-id'), kind: need('kind'), fix: need('fix') };
  if (!CHECK_KINDS.includes(entry.kind)) throw new Error(`--kind must be one of ${CHECK_KINDS.join('|')}`);
  if (entry.kind === 'pattern-absent' || entry.kind === 'pattern-present') {
    if (flags.paths === undefined || flags.pattern === undefined) throw new Error(`--kind ${entry.kind} needs --paths and --pattern`);
    entry.paths = listFlag(need('paths'));
    entry.pattern = need('pattern');
    if (flags['example-text'] !== undefined || flags['example-path'] !== undefined) {
      entry.example = { path: need('example-path'), text: need('example-text') };
    }
  } else if (entry.kind === 'json-path') {
    if (flags.file === undefined || flags.path === undefined || flags.equals === undefined) throw new Error('--kind json-path needs --file, --path and --equals');
    entry.file = need('file');
    entry.path = need('path');
    const raw = need('equals');
    try { entry.equals = JSON.parse(raw); } catch { entry.equals = raw; }
    if (flags['example-text'] !== undefined) entry.example = { text: need('example-text') };
  } else {
    if (flags.run === undefined) throw new Error('--kind cmd needs --run');
    entry.run = need('run');
  }
  return entry;
}

async function adoptAsCheck(repoRoot, rec, flags) {
  const { join } = await import('node:path');
  const { mkdir, readFile, rename, writeFile } = await import('node:fs/promises');
  const spine = await loadLib('spine.mjs');
  const corrections = await loadLib('corrections.mjs');
  const dc = await loadLib('declared-checks.mjs');
  const { withAppendLock } = await loadLib('append-lock.mjs');
  const die = (msg, code = 1) => { console.error(`evolve: ${msg}`); process.exit(code); };

  let entry;
  try { entry = checkEntryFromFlags(flags); } catch (e) { die(e.message, 2); }
  const adoptTag = 'adopt-' + hex12(rec.recId + '\u0000' + entry.id);
  const recTag = 'rec-' + hex12(rec.recId);
  const cfgDir = join(repoRoot, '.maddu', 'config');
  const cfgPath = join(cfgDir, 'checks.json');

  const readDoc = async () => {
    let raw;
    try { raw = await readFile(cfgPath, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { schemaVersion: 1, checks: [] }; throw e; }
    const doc = JSON.parse(raw);
    dc.validateChecks(doc); // an invalid file is never merged into
    return doc;
  };
  // Everything happens under checks.lock (Codex diff review R1 #6): the
  // conflict check, the merged-file validation, the correction lookup/append
  // (corrections.lock, taken second — the documented order) and the entry
  // write. A rejected adoption therefore never leaves a correction behind,
  // and two adoptions racing for one id cannot both append.
  await mkdir(cfgDir, { recursive: true });
  await mkdir(join(repoRoot, '.maddu', 'state'), { recursive: true });
  const findTagged = (events) => events.find((e) => e.type === 'OPERATOR_FEEDBACK' && e.data?.kind === 'correction' && Array.isArray(e.data.tags) && e.data.tags.includes(adoptTag));
  const outcome = await withAppendLock(join(cfgDir, 'checks.lock'), async () => {
    let doc;
    try { doc = await readDoc(); } catch (e) { return { err: `checks.json cannot be merged into: ${e.message}`, code: 1 }; }
    const clash = doc.checks.find((c) => c.id === entry.id);
    const tagged = findTagged(await spine.readAll(repoRoot));
    if (clash) {
      if (tagged && Array.isArray(clash.sources) && clash.sources.includes(tagged.id)) return { found: { id: tagged.id, reused: true }, already: true };
      return { err: `a check named "${entry.id}" already exists${tagged ? ` and does not name ${tagged.id}` : ''} — pick another --check-id`, code: 1 };
    }
    try { dc.validateChecks({ ...doc, checks: [...doc.checks, { ...entry, sources: [PLACEHOLDER_SOURCE] }] }); }
    catch (e) { return { err: `the check is not valid: ${e.message}`, code: 2 }; }

    const found = await withAppendLock(join(repoRoot, '.maddu', 'state', 'corrections.lock'), async () => {
      const have = findTagged(await spine.readAll(repoRoot));
      if (have) return { id: have.id, reused: true };
      const text = corrections.checkText(`${rec.summary}\n\nAdopted from evolve recommendation ${rec.recId} as check ${entry.id}. ${rec.draft || ''}`.trim(), 'the correction');
      const stored = await corrections.storeText(repoRoot, text);
      const ev = await spine.append(repoRoot, {
        type: spine.EVENT_TYPES.OPERATOR_FEEDBACK,
        actor: await envActingSid(),
        data: { kind: 'correction', digest: stored.digest, tags: ['evolve', recTag, adoptTag] },
      });
      return { id: ev.id, reused: false };
    }, { maxWaitMs: 10000 });

    if (process.env.__MADDU_TEST_CRASH_AFTER_APPEND__ === '1') process.exit(70);

    const next = { ...doc, checks: [...doc.checks, { ...entry, sources: [found.id] }] };
    dc.validateChecks(next);
    const tmp = `${cfgPath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(next, null, 2) + '\n');
    await rename(tmp, cfgPath);
    return { found, already: false };
  }, { maxWaitMs: 10000 }).catch((e) => ({ err: e.message, code: 1 }));
  if (outcome.err) die(outcome.err, outcome.code);
  const found = outcome.found;
  const written = { already: outcome.already };

  // A retry that reuses the correction and finds the entry already written
  // (or only writes checks.json) appends nothing to the spine: declared.
  if (found.reused) (await loadLibOptional('mutation-witness.mjs'))?.witnessNoop?.(written.already ? 'as-check-already-adopted' : 'as-check-entry-after-crash');
  const out = { recId: rec.recId, checkId: entry.id, correction: found.id, reusedCorrection: found.reused, alreadyAdopted: written.already, wrote: written.already ? null : '.maddu/config/checks.json' };
  if (flags.json) { process.stdout.write(JSON.stringify(out, null, 2) + '\n'); return; }
  if (written.already) console.log(`already adopted: check ${entry.id} names correction ${found.id} — nothing written`);
  else console.log(`declared check ${entry.id} in .maddu/config/checks.json, answering correction ${found.id}${found.reused ? ' (reused)' : ''}`);
  console.log(`${ANSI.dim}declared, not enforced: prove it with \`maddu correct resolve ${found.id} --check ${entry.id}\`${ANSI.reset}`);
}

function renderRec(r) {
  const tone = r.category === 'no-op' ? ANSI.dim : ANSI.accent;
  console.log(`  ${tone}${r.recId}${ANSI.reset}  ${ANSI.bold}${r.category}${ANSI.reset}  ${ANSI.dim}confidence ${r.confidence} · ${r.detector} · ${r.evidence.length} evidence event(s)${ANSI.reset}`);
  console.log(`    ${r.summary}`);
  console.log(`    ${ANSI.dim}why: ${r.why}${ANSI.reset}`);
  if (r.draft) console.log(`    ${ANSI.dim}draft: ${String(r.draft).split('\n')[0].slice(0, 100)}…${ANSI.reset}`);
}

export default async function evolve(argv) {
  const sub = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'plan';
  const rest = argv[0] && !argv[0].startsWith('--') ? argv.slice(1) : argv;
  const { flags, positional } = parseFlags(rest);

  if (!['plan', 'list', 'adopt'].includes(sub)) {
    console.error('Usage: maddu evolve [plan | adopt <rec-id>] [--json]');
    process.exit(2);
  }

  const repoRoot = await findRepoRoot();
  const spine = await loadLib('spine.mjs');
  const evolveLib = await loadLib('evolve.mjs');
  const events = await spine.readAll(repoRoot);
  const paths = await loadLibOptional('paths.mjs');
  const isOwnRoot = typeof paths?.ownRootPredicate === 'function' ? await paths.ownRootPredicate(repoRoot, events) : undefined;
  const rootKey = typeof paths?.rootKeyFor === 'function' ? paths.rootKeyFor(events) : undefined;
  const plan = evolveLib.planEvolution(events, { isOwnRoot, rootKey });

  if (sub === 'plan' || sub === 'list') {
    if (flags.json) { process.stdout.write(JSON.stringify(plan, null, 2) + '\n'); return; }
    console.log(`${ANSI.bold}Máddu evolve — evidence-backed recommendations${ANSI.reset}  ${ANSI.dim}${repoRoot}${ANSI.reset}`);
    const s = plan.scanned;
    console.log(`  ${ANSI.dim}scanned ${s.events} event(s) · ${s.steps} step(s) · ${s.trajectories} trajectorie(s) · ${s.priorCorrections} prior correction(s) · thresholds ≥${s.thresholds.minOccurrences}×/${s.thresholds.minScopes} scopes${ANSI.reset}\n`);
    for (const r of plan.recommendations) renderRec(r);
    if (!plan.noOp) console.log(`\n  ${ANSI.dim}adopt one: maddu evolve adopt <rec-id>  (memory/agent-file/skill write through existing paths; gate/workflow/tool-pattern print drafts)${ANSI.reset}`);
    return;
  }

  // adopt — NOTE (Codex diff-review r1 F2): no blanket no-op here. The
  // memory/agent-file/skill arms APPEND (LEARN_CORRECTION_WRITTEN /
  // SKILL_CREATED) and must stay witnessed by their appends; only the
  // draft-only arm below declares an excuse.
  const recId = positional[0];
  if (!recId) { console.error('Usage: maddu evolve adopt <rec-id> [--json]'); process.exit(2); }
  const rec = plan.recommendations.find((r) => r.recId === recId);
  if (!rec) {
    console.error(`evolve: no recommendation "${recId}" on the current spine ${ANSI.dim}(recommendations are re-derived — run \`maddu evolve plan\`)${ANSI.reset}`);
    process.exit(1);
  }
  if (rec.category === 'no-op') {
    console.error('evolve: the no-op recommendation adopts itself — nothing to write.');
    process.exit(1);
  }
  if (flags['as-check'] !== undefined) {
    if (flags['as-check'] !== true) { console.error('evolve: --as-check takes no value'); process.exit(2); }
    if (flags.to !== undefined) { console.error('evolve: --as-check and --to are different destinations — pass one'); process.exit(2); }
    await adoptAsCheck(repoRoot, rec, flags);
    return;
  }

  // Correction-class recs (category 'memory') can be routed by the OPERATOR
  // to either correction destination; --to is invalid for other categories.
  let destination = null;
  if (rec.category === 'memory') {
    destination = flags.to === undefined ? 'memory' : String(flags.to);
    if (!['memory', 'agent-file'].includes(destination)) {
      console.error(`evolve: --to must be memory|agent-file, got "${flags.to}"`);
      process.exit(2);
    }
  } else if (flags.to !== undefined) {
    console.error(`evolve: --to only applies to correction-class (memory) recommendations; "${rec.recId}" is ${rec.category}`);
    process.exit(2);
  }

  const actor = await envActingSid();
  const result = { recId, category: rec.category, destination, wrote: null, event: null };

  if (rec.category === 'memory') {
    const hindsight = await loadLib('hindsight.mjs');
    // Single-line: the CLAUDE.md learn block renders one bullet per line and
    // the coherence gate matches whole bullets - a multi-line draft would
    // orphan its trailing lines (red-team NIT-7).
    const text = `${rec.summary}. ${rec.draft || ''}`.trim().replace(/\s*\n+\s*/g, ' ');
    const correctionId = correctionIdFor(rec.recId, destination, text);
    if (destination === 'memory') {
      const fact = hindsight.buildCorrectionFact({
        correctionId, text, category: 'evolve',
        // Evidence sample capped at 64 (isWellFormedFact's array bound) so an
        // adopted fact stays approvable for recall (Codex r6 minor 4).
        source: { recId: rec.recId, detector: rec.detector, evidence: (rec.evidence || []).slice(0, 64) },
      });
      await spine.append(repoRoot, {
        type: spine.EVENT_TYPES.LEARN_CORRECTION_WRITTEN,
        actor,
        data: { correctionId, category: 'evolve', destination: 'memory', target: 'memory.ndjson', fact },
      });
      await hindsight.appendFactIfNew(repoRoot, fact);
      result.wrote = 'memory.ndjson';
      result.event = 'LEARN_CORRECTION_WRITTEN(memory)';
    } else {
      const learn = await loadLib('learn.mjs');
      const correction = { id: correctionId, text, category: 'evolve' };
      await spine.append(repoRoot, {
        type: spine.EVENT_TYPES.LEARN_CORRECTION_WRITTEN,
        actor,
        data: { correctionId, category: 'evolve', destination: 'agent-file', target: 'CLAUDE.md', correction },
      });
      // Rebuild the marker block from the SPINE through learn.bulletGroups (the
      // projection every writer and the learn gate share), so the block and
      // the record cannot diverge.
      await learn.rebuildAgentBlockLocked({ workRoot: repoRoot, stateRoot: repoRoot, readEvents: () => spine.readAll(repoRoot) });
      result.wrote = 'CLAUDE.md (maddu-learn block)';
      result.event = 'LEARN_CORRECTION_WRITTEN(agent-file)';
    }
  } else if (rec.category === 'skill') {
    const skills = await loadLib('skills.mjs');
    const fm = await skills.saveSkill(repoRoot, {
      title: rec.summary.slice(0, 70),
      when: 'Derived from recurring experience — see provenance.',
      tags: ['evolve'],
      provenance: rec.evidence,
      body: rec.draft || rec.summary,
      by: actor,
    });
    result.wrote = `.maddu/skills/${fm.id}.md`;
    result.event = 'SKILL_CREATED/UPDATED';
  } else {
    // gate / workflow / tool-pattern: draft only — no existing writer.
    // Mutation-witness declared no-op: this arm prints a draft and writes
    // nothing (the genuinely append-free adoption branch).

    (await loadLibOptional('mutation-witness.mjs'))?.witnessNoop?.('draft-only-adoption');
    if (flags.json) {
      process.stdout.write(JSON.stringify({ ...result, draftOnly: true, draft: rec.draft, instructions: rec.category === 'gate' ? 'place as .maddu/gates/<id>.mjs (operator-owned dir)' : 'apply manually — no programmatic write path exists for this category' }, null, 2) + '\n');
      return;
    }
    console.log(`${ANSI.warn}draft-only category "${rec.category}" — nothing written.${ANSI.reset}`);
    console.log(`\n${rec.draft}\n`);
    console.log(`${ANSI.dim}${rec.category === 'gate' ? 'Place as .maddu/gates/<id>.mjs (operator-owned).' : 'Apply manually — no programmatic write path exists for this category (a deliberate design decision, not an omission).'}${ANSI.reset}`);
    return;
  }

  if (flags.json) { process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return; }
  console.log(`${ANSI.ok}adopted${ANSI.reset} ${rec.recId} → ${result.wrote}  ${ANSI.dim}(${result.event}; rebuild-safe: the event replays into the projection)${ANSI.reset}`);
}

// `maddu brief [--json]` — Governance Phase 1.
//
// Builds a turn-start orientation digest from the spine and writes:
//   .maddu/state/orientation.json   (canonical JSON)
//   .maddu/state/handoff.md         (markdown)
//
// Both files are deterministically rebuildable: delete them and run brief
// again, the bytes are identical (no `new Date()` on the write path).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseFlags } from './_args.mjs';
import { loadSpineLib, resolveRepoRoot, resolveWorkAndStateRoots } from './_spine.mjs';

export default async function command(argv) {
  const { flags } = parseFlags(argv);
  const { paths, spine, projections } = await loadSpineLib();
  const repoRoot = await resolveRepoRoot(paths);
  // v1.163.0: retirement reads checks.json from the WORK root (a worktree's
  // branch carries its own checks); facts and the spine live in the state root.
  const workRoot = (await resolveWorkAndStateRoots(paths))?.workRoot || repoRoot;

  // Load handoff renderer from the same runtime tree the projector came from.
  const handoffMod = await loadHandoff(repoRoot);

  // Governance Phase 4: --drain returns open read-only pending actions and
  // marks them drained on the spine.
  if (flags.drain) {
    const pending = await loadPendingActions(repoRoot);
    let drained = [];
    if (pending?.drain) drained = await pending.drain(spine, projections, repoRoot, { limit: 50 });
    if (flags.json) {
      process.stdout.write(JSON.stringify({ drained }, null, 2) + '\n');
    } else {
      console.log(`drained ${drained.length} pending action(s)`);
      for (const a of drained) console.log(`  ${a.actionId}  ${a.kind}  ${JSON.stringify(a.payload)}`);
    }
    return;
  }

  const proj = await projections.project(repoRoot);
  const orientation = handoffMod.buildOrientation(proj);
  const handoff = handoffMod.renderHandoff(proj);

  // v0.17 Phase 6: --for-agent renders a single self-contained text
  // block agents can consume at turn start without reading multiple
  // files. JSON sibling lives at GET /bridge/agent-context for HTTP
  // callers; the same builder is reused there.
  if (flags['for-agent']) {
    const agentCtxMod = await loadAgentContext(repoRoot);
    const baseCtx = agentCtxMod.buildAgentContext(proj);
    // v0.19 Phase 3 — skill auto-injection.
    //
    // Operator passes `--triggers a,b` and/or `--tags x,y` (comma-separated)
    // to describe what triggered this orientation read. The active lane's
    // id is folded in automatically as both a trigger ("lane:<id>") and a
    // tag ("<id>"). Matched skill bodies are appended inline; one
    // SKILL_INJECTED event is emitted per --for-agent call that actually
    // injects ≥1 skill.
    const triggers = parseCsv(flags.triggers);
    const tags = parseCsv(flags.tags);
    if (baseCtx.activeSession) {
      // The active session's focus often hints at the slice trigger.
      // Pure heuristic — split on whitespace; LLMs don't care about precision.
      if (baseCtx.activeSession.focus) {
        for (const w of String(baseCtx.activeSession.focus).split(/\W+/).filter((x) => x.length > 2)) {
          tags.push(w.toLowerCase());
        }
      }
    }
    for (const c of baseCtx.laneClaims || []) {
      if (c.lane) {
        triggers.push(`lane:${c.lane}`);
        tags.push(c.lane);
      }
    }
    let injected = [];
    if (triggers.length || tags.length) {
      const skillsList = await loadSkillsForInjection(repoRoot);
      // Load-time trust enforcement (docs/34 scenario 5): a skill is injected
      // only if it is trusted-provenance AND locally resident. A skill is
      // withheld when its provenance is untrusted (imported without `maddu skill
      // trust`, or no provenance) OR it points off-box without an
      // `external_refs: allowed` acknowledgment (the URL-swap surface). Blocked
      // skills are matched separately purely to witness the refusal on the
      // spine — they never reach the agent's context, and they never consume an
      // injection slot from an injectable skill.
      const skillRefusalReason = (s) =>
        !s.trusted ? 'untrusted-provenance'
        : s.hasUnackedExternalRefs ? 'unacknowledged-external-refs'
        : null;
      const injectable = skillsList.filter((s) => !skillRefusalReason(s));
      const blocked = skillsList.filter((s) => skillRefusalReason(s));
      injected = agentCtxMod.matchSkillsForContext(injectable, { triggers, tags });
      const refused = agentCtxMod.matchSkillsForContext(blocked, { triggers, tags });
      if (refused.length > 0 && !flags['dry-run']) {
        const refusedRows = refused.map((s) => ({ id: s.id, provenance: s.provenance, reason: skillRefusalReason(s) }));
        await spine.append(repoRoot, {
          type: spine.EVENT_TYPES.SKILL_INJECTION_REFUSED,
          actor: baseCtx.activeSession?.id || null,
          data: {
            sessionId: baseCtx.activeSession?.id || null,
            reason: [...new Set(refusedRows.map((r) => r.reason))].join(','),
            refused: refusedRows,
          },
        });
      }
      if (injected.length > 0 && !flags['dry-run']) {
        const totalBytes = injected.reduce((n, s) => n + (s.body || '').length, 0);
        await spine.append(repoRoot, {
          type: spine.EVENT_TYPES.SKILL_INJECTED,
          actor: baseCtx.activeSession?.id || null,
          data: {
            sessionId: baseCtx.activeSession?.id || null,
            triggers,
            tags,
            skillIds: injected.map((s) => s.id),
            totalBytes,
          },
        });
      }
    }
    // v1.115.0 memory-recall track — bounded, trust-gated fact recall.
    // Mirrors the skill-injection pattern above: recall.mjs is the single
    // eligibility seam (approved-only, rows+bytes hard caps), MEMORY_INJECTED
    // witnesses what was fed, MEMORY_INJECTION_REFUSED witnesses what was
    // withheld (never silently dropped). Older installs without the libs
    // degrade to a brief without the recall section.
    let recallPacket = null;
    try {
      const { hindsight, recall } = await loadSpineLib();
      // r2 major 3: --dry-run must not become an unwitnessed agent-context
      // path — under dry-run no fact text renders at all (the operator
      // inspection surface is `maddu memory recall`, which has no injection
      // semantics). Witnessed or absent; never silent.
      if (!flags['dry-run'] && hindsight?.factsWithTrust && recall?.buildRecallPacket) {
        const facts = await hindsight.factsWithTrust(repoRoot, { workRoot });
        const activeLane = (baseCtx.laneClaims || []).find((c) => c.sessionId === baseCtx.activeSession?.id)?.lane
          || (baseCtx.laneClaims || [])[0]?.lane || null;
        recallPacket = recall.buildRecallPacket({ facts, query: '', lane: activeLane, tags });
        if (recallPacket.items.length > 0) {
          // TOCTOU shrink (Codex r4 blocker 1): re-derive trust IMMEDIATELY
          // before witnessing and rebuild the packet from the fresh view — a
          // fact revoked/superseded between selection and witness must not
          // render. Full atomicity across two files is impossible; the fresh
          // rebuild plus per-fact approval hashes ON THE WITNESS (verified by
          // the gate against the approval state at that spine position) close
          // the detection gap; maddu's single-writer model closes the rest.
          const fresh = await hindsight.factsWithTrust(repoRoot, { workRoot });
          recallPacket = recall.buildRecallPacket({ facts: fresh, query: '', lane: activeLane, tags });
          // The witness references the APPROVAL EVENT by id (r5 major 2) so
          // validation survives cross-partition team-sync reordering.
          const trustMap = hindsight.trustStates(await spine.readAll(repoRoot));
          const hashById = new Map(fresh.filter((f) => f.trust === 'approved').map((f) => [f.id, {
            sha256: hindsight.factContentHash(f),
            approvalEvent: trustMap.get(f.id)?.evId || null,
          }]));
          // FAIL CLOSED (Codex r1 major 4): if the MEMORY_INJECTED witness
          // cannot be appended, the facts must NOT reach the rendered brief —
          // an unwitnessed injection is invisible to the critical gate.
          try {
            if (recallPacket.items.length > 0) {
              await spine.append(repoRoot, {
                type: spine.EVENT_TYPES.MEMORY_INJECTED,
                actor: baseCtx.activeSession?.id || null,
                lane: activeLane,
                data: {
                  sessionId: baseCtx.activeSession?.id || null,
                  factIds: recallPacket.items.map((it) => it.id),
                  facts: recallPacket.items.map((it) => ({ id: it.id, ...(hashById.get(it.id) || { sha256: null, approvalEvent: null }) })),
                  totalBytes: recallPacket.totalBytes,
                  query: '',
                  lane: activeLane,
                },
              });
            }
          } catch (err) {
            console.error(`  memory recall withheld: injection witness could not be recorded (${err.message})`);
            recallPacket = null;
          }
        }
        const trustWithheld = (recallPacket?.withheld || []).filter((w) => w.reason === 'not-approved' || w.reason === 'revoked');
        const trustWithheldTotal = (recallPacket?.withheldByReason?.['not-approved'] || 0) + (recallPacket?.withheldByReason?.['revoked'] || 0);
        if (trustWithheldTotal > 0) {
          // Refusal witness stays fail-open by design (safe asymmetry, per
          // Codex r2: withheld content is NOT rendered either way). Rows are
          // the packet's sanitized capped list; counts are complete.
          try {
            await spine.append(repoRoot, {
              type: spine.EVENT_TYPES.MEMORY_INJECTION_REFUSED,
              actor: baseCtx.activeSession?.id || null,
              lane: activeLane,
              data: {
                sessionId: baseCtx.activeSession?.id || null,
                reason: [...new Set(trustWithheld.map((w) => w.reason))].join(',') || 'not-approved',
                refused: trustWithheld.map((w) => ({ id: w.id, kind: w.kind, reason: w.reason })),
                refusedTotal: trustWithheldTotal,
              },
            });
          } catch { /* witness-only; nothing withheld ever renders */ }
        }
      }
    } catch {
      // FAIL CLOSED on ANY recall-path error (Codex r7 major 1): a throw
      // after the packet was built but before the witness appended must not
      // leave a populated packet to render unwitnessed. The brief itself
      // survives; the recall section is witnessed or absent — never silent.
      recallPacket = null;
    }
    const ctxWithSkills = { ...baseCtx, injectedSkills: injected, recallPacket };
    const block = agentCtxMod.renderAgentContextText(ctxWithSkills);
    process.stdout.write(block);
    return;
  }

  // Write through to .maddu/state/. Side-effects, but deterministic on input.
  const stateDir = path.join(repoRoot, '.maddu', 'state');
  await fs.mkdir(stateDir, { recursive: true });
  const orientationJson = JSON.stringify(orientation, null, 2) + '\n';
  await fs.writeFile(path.join(stateDir, 'orientation.json'), orientationJson);
  await fs.writeFile(path.join(stateDir, 'handoff.md'), handoff);

  if (flags.json) {
    process.stdout.write(orientationJson);
    return;
  }

  // Pretty print
  console.log(`# Brief — ${orientation.lastEventId || '—'}`);
  console.log('');
  if (orientation.goal) {
    console.log(`Goal: ${orientation.goal.objective}`);
    if (orientation.goal.constraints?.length) {
      console.log(`  constraints (${orientation.goal.constraints.length}):`);
      for (const c of orientation.goal.constraints) console.log(`    - ${c}`);
    }
  } else {
    console.log('Goal: —');
  }
  if (orientation.phase) {
    console.log(`Phase: ${orientation.phase.name}`);
    if (orientation.phase.notes) console.log(`  notes: ${orientation.phase.notes}`);
  } else {
    console.log('Phase: —');
  }
  if (orientation.activeSession) {
    console.log(`Active session: ${orientation.activeSession.id} (${orientation.activeSession.label || ''})`);
  }
  if (orientation.lastSliceStop) {
    console.log(`Last slice: ${orientation.lastSliceStop.summary || '—'}`);
  }
  console.log(`Counters: ${JSON.stringify(orientation.counters)}`);
  if (orientation.openFollowups?.length) {
    console.log('\nOpen follow-ups:');
    for (const f of orientation.openFollowups) {
      console.log(`  [${f.severity}] ${f.fromReviewEventId}`);
    }
  }
  console.log('\n--- Handoff ---');
  console.log(handoff);
}

async function loadHandoff(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'maddu', 'runtime', 'lib', 'handoff.mjs'),
    path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname),
                 '..', 'template', 'maddu', 'runtime', 'lib', 'handoff.mjs'),
  ];
  for (const p of candidates) {
    try { await fs.stat(p); return await import(pathToFileURL(p).href); } catch {}
  }
  throw new Error('handoff.mjs not found');
}

async function loadAgentContext(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'maddu', 'runtime', 'lib', 'agent-context.mjs'),
    path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname),
                 '..', 'template', 'maddu', 'runtime', 'lib', 'agent-context.mjs'),
  ];
  for (const p of candidates) {
    try { await fs.stat(p); return await import(pathToFileURL(p).href); } catch {}
  }
  throw new Error('agent-context.mjs not found');
}

function parseCsv(v) {
  if (!v) return [];
  if (Array.isArray(v)) return v.flatMap((x) => parseCsv(x));
  return String(v).split(',').map((x) => x.trim()).filter(Boolean);
}

// Load the full skill set from .maddu/skills/, parsing frontmatter
// triggers/tags. Returns [{ id, title, triggers, tags, body, updated, provenance }].
//
// v1.2.0 Phase 4 — every skill carries a computed `trusted` flag from its
// provenance (framework/operator/grandfathered = trusted; imported = trusted
// only with `trusted: true`). The caller injects trusted skills and refuses the
// rest (emitting SKILL_INJECTION_REFUSED); this loader just reports the flag.
// Pre-v1.2 skills are grandfathered with provenance: 'pre-v1.2-grandfathered'
// on first read so existing installs keep working.
async function loadSkillsForInjection(repoRoot) {
  const skillsDir = path.join(repoRoot, '.maddu', 'skills');
  let entries;
  try { entries = await fs.readdir(skillsDir, { withFileTypes: true }); } catch { return []; }
  // Shared external-reference detector (same lib the skill-no-external-refs gate
  // uses, so audit-time and inject-time can't disagree). Absent → degrade to
  // "no external-ref blocking" (the doctor gate still catches it on disk).
  const skillRefs = await loadSkillRefs(repoRoot);
  const out = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
    try {
      const text = await fs.readFile(path.join(skillsDir, ent.name), 'utf8');
      const parsed = parseSkillFrontmatter(text);
      const provenance = parsed.fm.provenance || 'pre-v1.2-grandfathered';
      out.push({
        id: parsed.fm.id || ent.name.replace(/\.md$/, ''),
        title: parsed.fm.title || null,
        triggers: Array.isArray(parsed.fm.triggers) ? parsed.fm.triggers : (typeof parsed.fm.triggers === 'string' ? parsed.fm.triggers.split(',').map(t => t.trim()).filter(Boolean) : []),
        tags: Array.isArray(parsed.fm.tags) ? parsed.fm.tags : (typeof parsed.fm.tags === 'string' ? parsed.fm.tags.split(',').map(t => t.trim()).filter(Boolean) : []),
        body: parsed.body,
        updated: parsed.fm.updated || null,
        provenance,
        // Operator-imported skills are 'pending-trust' until `maddu skill trust <id>`.
        trusted: provenance === 'pre-v1.2-grandfathered'
              || /^framework-starter-pack/.test(provenance)
              || provenance === 'operator'
              || /^operator-trusted/.test(provenance)
              || (provenance === 'imported' && parsed.fm.trusted === true),
        // URL-swap surface: a non-framework skill pointing off-box without an
        // `external_refs: allowed` acknowledgment is refused injection.
        hasUnackedExternalRefs: skillRefs?.skillHasUnacknowledgedExternalRefs
          ? skillRefs.skillHasUnacknowledgedExternalRefs({ provenance, fm: parsed.fm, body: parsed.body })
          : false,
      });
    } catch {}
  }
  return out;
}

async function loadSkillRefs(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'maddu', 'runtime', 'lib', 'skill-refs.mjs'),
    path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname),
                 '..', 'template', 'maddu', 'runtime', 'lib', 'skill-refs.mjs'),
  ];
  for (const p of candidates) {
    try { await fs.stat(p); return await import(pathToFileURL(p).href); } catch {}
  }
  return null;
}

// Minimal frontmatter parser. Mirrors lib/skills.mjs#parseSkill but kept
// local so brief.mjs doesn't have to import skills.mjs (which has writer
// side-effects).
function parseSkillFrontmatter(text) {
  const out = { fm: {}, body: '' };
  if (!text.startsWith('---')) { out.body = text; return out; }
  const end = text.indexOf('\n---', 4);
  if (end < 0) { out.body = text; return out; }
  const head = text.slice(4, end).replace(/^\n/, '');
  out.body = text.slice(end + 4).replace(/^\r?\n/, '');
  for (const raw of head.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    const rest = line.slice(i + 1).trim();
    let value;
    if (rest === '') value = '';
    else if (/^(\[|\{|".*"|-?\d+(\.\d+)?|true|false|null)/.test(rest)) {
      try { value = JSON.parse(rest); } catch { value = rest; }
    } else { value = rest; }
    out.fm[key] = value;
  }
  return out;
}

async function loadPendingActions(repoRoot) {
  const candidates = [
    path.join(repoRoot, 'maddu', 'runtime', 'lib', 'pending-actions.mjs'),
    path.resolve(import.meta.dirname || path.dirname(new URL(import.meta.url).pathname),
                 '..', 'template', 'maddu', 'runtime', 'lib', 'pending-actions.mjs'),
  ];
  for (const p of candidates) {
    try { await fs.stat(p); return await import(pathToFileURL(p).href); } catch {}
  }
  return null;
}

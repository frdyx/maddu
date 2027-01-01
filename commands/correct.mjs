// `maddu correct` — record the operator's correction (v1.161.0, slice C1 of
// the corrections-become-checks RFC).
//
//   maddu correct "<text>" [--target <evt-id|mem-id|path>] [--tag <t>]…
//   maddu correct status [--json] [--all] [--verify]          (read-only)
//   maddu correct resolve <id> (--eliminated <commit> [--note "<text>"]
//                              | --prose "<why>" | --rejected "<why>"
//                              | --check <check-id>) [--replace]
//
// v1.163.0 (slice C3): `--check` closes a correction with a declared check,
// only after the check has failed on its planted example and passes the real
// tree (declared-checks proveCheck). `--prose` also writes the correction as a
// bullet in the CLAUDE.md learn block. A memory fact id as `--target` lets a
// correction retire a rule fact. Every state shown comes from
// corrections.resolveCorrections (stored text re-hashed, proofs re-checked).
//
// A correction is an OPERATOR_FEEDBACK event of kind 'correction'. Its text
// lives in <stateRoot>/.maddu/feedback/<sha256>.md (untracked, plain text);
// the event carries only the digest, so the text never reaches the spine,
// the OTEL export, the invocation receipts or the witness records (the verb
// declares `subcommands` in _tiers.mjs, so the free-text form records no
// subcommand). It stays OPEN until a kind:'disposition' event closes it.
// Resolving is an explicit operator request, never something an agent does
// on its own.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { parseFlags } from './_args.mjs';
import { loadSpineLib, resolveWorkAndStateRoots, envActingSid } from './_spine.mjs';
import { loadLib, loadLibOptional } from './_libroot.mjs';

const C = { bold: '\x1b[1m', dim: '\x1b[2m', reset: '\x1b[0m', ok: '\x1b[32m', warn: '\x1b[33m', accent: '\x1b[36m' };
const LOCK_WAIT_MS = 3000;
const EVT_ID_RE = /^evt_[\w.-]{1,120}$/;
const MEM_ID_RE = /^mem_[\w.-]{1,200}$/;

const USAGE = [
  'Usage:',
  '  maddu correct "<text>" [--target <evt-id|mem-id|path>] [--tag <t>]...',
  '  maddu correct status [--json] [--all] [--verify]',
  '  maddu correct resolve <id> (--eliminated <commit> [--note "<text>"] | --prose "<why>" | --rejected "<why>" | --check <check-id>) [--replace]',
].join('\n');

function fail(msg, code = 1) {
  console.error(`maddu correct: ${msg}`);
  if (code === 2) console.error(USAGE);
  process.exit(code);
}

async function roots(paths) {
  const r = await resolveWorkAndStateRoots(paths);
  if (!r) fail('no .maddu/ found here — run inside a Máddu repo', 1);
  return r;
}

function asList(v) { return v === undefined ? [] : (Array.isArray(v) ? v : [v]); }

function firstLine(text, max = 80) {
  const line = String(text || '').split('\n')[0];
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

function age(ts) {
  const ms = Date.now() - Date.parse(ts || '');
  if (!Number.isFinite(ms) || ms < 0) return '?';
  const m = Math.floor(ms / 60000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

// ── record ──────────────────────────────────────────────────────────────────
async function record(argv) {
  const lib = await loadLib('corrections.mjs');
  const { flags, positional } = parseFlags(argv);
  if (positional.length === 0) fail('the correction text is required (quote it as one argument)', 2);
  if (positional.length > 1) fail(`unexpected argument — quote the correction as ONE argument (got ${positional.length})`, 2);

  let text, tags, target = null;
  try {
    text = lib.checkText(positional[0]);
    tags = asList(flags.tag);
    if (tags.length > lib.MAX_TAGS) throw new lib.CorrectionError(`at most ${lib.MAX_TAGS} --tag values`);
    for (const t of tags) {
      if (typeof t !== 'string' || !lib.TAG_RE.test(t)) throw new lib.CorrectionError('invalid tag — lowercase letters, digits and dashes, starting with a letter or digit, at most 32 characters');
    }
  } catch (e) { fail(e.message, e.code || 1); }

  const { paths, spine } = await loadSpineLib();
  const { workRoot, stateRoot } = await roots(paths);

  if (flags.target !== undefined) {
    const t = flags.target;
    if (typeof t !== 'string' || !t.trim()) fail('--target needs a value: an event id, a memory fact id or a repo-relative path', 2);
    if (MEM_ID_RE.test(t)) {
      const hindsight = await loadLib('hindsight.mjs');
      const facts = await hindsight.readMemory(stateRoot);
      if (!facts.some((f) => f && f.id === t)) fail(`unknown memory fact id for --target: ${t}`);
      target = t;
    } else if (EVT_ID_RE.test(t)) {
      const events = await spine.readAll(stateRoot);
      if (!events.some((e) => e.id === t)) fail(`unknown event id for --target: ${t}`);
      target = t;
    } else {
      if (isAbsolute(t)) fail('--target path must be repo-relative');
      const abs = resolve(workRoot, t);
      const rel = relative(workRoot, abs);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) fail('--target path escapes the work root');
      target = rel.split(sep).join('/');
    }
  }

  let stored;
  try { stored = await lib.storeText(stateRoot, text); } catch (e) { fail(e.message, 1); }

  const actor = await envActingSid();
  const data = { kind: 'correction', digest: stored.digest };
  if (target) data.target = target;
  if (tags.length) data.tags = tags;
  const ev = await spine.append(stateRoot, { type: spine.EVENT_TYPES.OPERATOR_FEEDBACK, actor, data });
  console.log(`correction ${ev.id}  ${C.warn}open${C.reset}`);
  console.log(`${C.dim}text: .maddu/feedback/${lib.hexOf(stored.digest)}.md${stored.reused ? ' (same text already stored)' : ''} — plain text, untracked${C.reset}`);
  console.log(`${C.dim}close it with: maddu correct resolve ${ev.id} --eliminated <commit> | --prose "<why>" | --rejected "<why>"${C.reset}`);
}

// ── status (read-only) ──────────────────────────────────────────────────────
async function status(argv) {
  const lib = await loadLib('corrections.mjs');
  const { flags, positional } = parseFlags(argv);
  if (positional.length) fail(`unexpected argument for status (got ${positional.length})`, 2);
  const { paths, spine } = await loadSpineLib();
  const { stateRoot, workRoot } = await roots(paths);
  const events = await spine.readAll(stateRoot);
  // v1.163.0: one resolver decides every state (text re-hashed, proofs
  // re-checked); declarations come from the same checks.json read.
  const resolved = await lib.resolveCorrections({ events, stateRoot, workRoot });
  const items = resolved.items;
  const counts = resolved.counts;
  const declared = resolved.declared;
  const checksInvalid = resolved.checksInvalid;

  if (flags.verify) {
    const rep = await lib.verifyStore(stateRoot, items);
    if (flags.json) {
      process.stdout.write(JSON.stringify({ counts, ...rep }, null, 2) + '\n');
    } else {
      console.log(`${C.bold}Correction store${C.reset}  ${rep.ok ? C.ok + 'intact' : C.warn + 'problems found'}${C.reset}`);
      for (const m of rep.missing) console.log(`  missing     ${m.role} ${m.id}${m.correction ? ' (of ' + m.correction + ')' : ''}  ${m.digest}`);
      for (const m of rep.mismatched) console.log(`  mismatched  ${m.role} ${m.id}  ${m.problem}`);
      for (const o of rep.orphans) console.log(`  orphan      .maddu/feedback/${o}`);
      for (const t of rep.staleTmp) console.log(`  stale temp  .maddu/feedback/${t}`);
    }
    if (!rep.ok) process.exit(1);
    return;
  }

  const shown = flags.all ? items : items.filter((i) => lib.OPEN_STATES.includes(i.effective));
  const rows = [];
  for (const it of shown) {
    const text = await lib.readText(stateRoot, it.digest);
    const row = {
      id: it.id, ts: it.ts, actor: it.actor, state: it.effective, verdict: it.state, target: it.target, tags: it.tags,
      ...(it.proof ? { proof: it.proof } : {}),
      fromLearn: it.tags.includes('learn'),
      textStored: text !== null, firstLine: text === null ? null : firstLine(text),
      declaredBy: declared[it.id] || [],
      dispositions: [],
    };
    for (const d of it.dispositions) {
      const reason = await lib.readText(stateRoot, d.digest);
      row.dispositions.push({ id: d.id, ts: d.ts, actor: d.actor, verdict: d.verdict, replaced: d.replaced, sameActor: d.sameActor, reason: reason === null ? null : firstLine(reason) });
    }
    rows.push(row);
  }

  if (flags.json) {
    process.stdout.write(JSON.stringify({ counts, items: rows, ...(checksInvalid ? { checksInvalid: true } : {}) }, null, 2) + '\n');
    return;
  }
  const d = counts.detail || {};
  const openWhy = [d.stale ? `${d.stale} stale proof` : '', d.uncovered ? `${d.uncovered} uncovered` : '', d.unverifiable ? `${d.unverifiable} unverifiable` : ''].filter(Boolean).join(', ');
  console.log(`${C.bold}Corrections:${C.reset} ${counts.open} open${openWhy ? ` (${openWhy})` : ''} · ${counts.check} check · ${counts.eliminated} eliminated · ${counts.prose} prose · ${counts.rejected} rejected`);
  if (checksInvalid) console.log(`  ${C.warn}checks.json is invalid — declared checks not shown${C.reset} (maddu check list says why)`);
  if (!rows.length) {
    console.log(`  ${C.dim}${flags.all ? '(none recorded)' : '(no open corrections)'}${C.reset}`);
    return;
  }
  for (const r of rows) {
    const mark = lib.OPEN_STATES.includes(r.state) ? `${C.warn}○ ${r.state}${C.reset}` : `${C.ok}● ${r.state}${C.reset}`;
    const what = r.textStored ? `"${r.firstLine}"` : `${C.dim}(text not stored here)${C.reset}`;
    console.log(`  ${mark}  ${r.id}  ${C.dim}${age(r.ts)}${C.reset}  ${what}${r.target ? `  ${C.dim}→ ${r.target}${C.reset}` : ''}`);
    if (r.fromLearn) console.log(`      ${C.dim}from learn (machine) — not the operator's words${C.reset}`);
    if (r.proof) console.log(`      ${C.dim}proof: check ${r.proof.checkId}${r.state === 'check-stale' ? ' — the entry or its baseline changed; re-prove with --replace' : r.state === 'check-uncovered' ? ' — the real tree no longer reads the files it checks' : ''}${C.reset}`);
    if (r.declaredBy.length) console.log(`      ${C.dim}declared by: ${r.declaredBy.join(', ')} (not enforced until the check is proven)${C.reset}`);
    if (flags.all) {
      for (const d of r.dispositions) {
        const who = d.sameActor ? 'same session as the correction' : 'another session';
        console.log(`      ${d.replaced ? C.dim + '(replaced) ' : ''}${d.verdict}${d.reason ? ': ' + d.reason : ''}  ${C.dim}${d.id} · ${who}${C.reset}`);
      }
    }
  }
}

// ── resolve ─────────────────────────────────────────────────────────────────
const MARKER_RE = /<!--\s*(BEGIN|END) MADDU LEARN/i;

async function resolveCmd(argv) {
  const lib = await loadLib('corrections.mjs');
  const { flags, positional } = parseFlags(argv);
  if (positional.length === 0) fail('resolve needs the correction id', 2);
  if (positional.length > 1) fail(`unexpected argument for resolve (got ${positional.length})`, 2);
  const id = positional[0];
  // Read statically: the flag-allowlist generator scans for `flags.<name>`.
  const given = { eliminated: flags.eliminated, prose: flags.prose, rejected: flags.rejected, check: flags.check };
  const chosen = lib.VERDICTS.filter((k) => given[k] !== undefined);
  if (chosen.length !== 1) fail('exactly one of --eliminated <commit>, --prose "<why>", --rejected "<why>" or --check <check-id> is required', 2);
  const verdict = chosen[0];
  const value = given[verdict];
  if (typeof value !== 'string' || !value.length) fail(`--${verdict} needs a value`, 2);
  if (flags.note !== undefined && (verdict !== 'eliminated' || typeof flags.note !== 'string')) fail('--note goes with --eliminated and needs a value', 2);

  const { paths, spine } = await loadSpineLib();
  const { workRoot, stateRoot } = await roots(paths);

  // Cheap pre-checks on a snapshot (repeated under the lock below).
  const snapshot = await spine.readAll(stateRoot);
  const pre = snapshot.find((e) => e.id === id);
  if (!pre || pre.type !== 'OPERATOR_FEEDBACK' || pre.data?.kind !== 'correction') {
    fail(pre ? `${id} is not a correction` : `unknown event id: ${id}`, 1);
  }

  let reasonText;
  let proof = null;
  let bullet = null;
  try {
    if (verdict === 'eliminated') {
      // The commit is resolved in the WORK root: a worktree's HEAD is not the
      // primary checkout's.
      const r = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${value}^{commit}`], { cwd: workRoot, encoding: 'utf8' });
      const sha = r.status === 0 ? String(r.stdout || '').trim() : '';
      if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new lib.CorrectionError(`not a commit in ${workRoot}: ${value}`);
      reasonText = `commit ${sha}`;
      if (typeof flags.note === 'string') reasonText += '\n' + lib.checkText(flags.note, 'the note');
      reasonText = lib.checkText(reasonText, 'the reason');
    } else if (verdict === 'check') {
      const dc = await loadLib('declared-checks.mjs');
      proof = await dc.proveCheck({ workRoot, checkId: value, correctionId: id });
      if (!proof.ok) throw new lib.CorrectionError(`check "${value}" is not proven: ${proof.reason}`);
      reasonText = `check ${value} sha256:${proof.hash}`;
    } else {
      reasonText = lib.checkText(value, `the --${verdict} reason`);
    }
    if (verdict === 'prose') {
      // The correction's own words become a one-line learn bullet.
      const text = await lib.readTextVerified(stateRoot, pre.data.digest);
      if (text === null) throw new lib.CorrectionError(`the text of ${id} is not stored here (or was altered) — it cannot become a learn bullet`);
      const learn = await loadLib('learn.mjs');
      bullet = learn.bulletText(text);
      if (MARKER_RE.test(bullet)) throw new lib.CorrectionError('the correction text contains a learn-block marker — it cannot become a bullet');
    }
  } catch (e) { fail(e.message, e.code || 1); }

  // Lock order, everywhere: checks.lock → baseline.lock → corrections.lock.
  // A --check proof is re-hashed under all three, so the entry or its
  // allowance can't change between the proof and the append.
  const { withAppendLock } = await loadLib('append-lock.mjs');
  const stateDir = join(stateRoot, '.maddu', 'state');
  const appendUnderLock = async () => withAppendLock(join(stateDir, 'corrections.lock'), async () => {
    try {
      const events = await spine.readAll(stateRoot);
      const target = events.find((e) => e.id === id);
      if (!target) return { err: `unknown event id: ${id}` };
      if (target.type !== 'OPERATOR_FEEDBACK' || !target.data || target.data.kind !== 'correction') {
        return { err: `${id} is not a correction (it is ${target.type}${target.data && target.data.kind ? ' kind ' + target.data.kind : ''})` };
      }
      const item = lib.deriveCorrections(events).items.find((i) => i.id === id);
      if (item && item.dispositions.length && !flags.replace) {
        return { err: `${id} is already resolved (${item.state}) — pass --replace to replace that disposition` };
      }
      if (proof) {
        const dc = await loadLib('declared-checks.mjs');
        const now = await dc.currentEntryHash({ workRoot, checkId: value });
        if (now !== proof.hash) return { err: `check "${value}" changed while it was being proven — nothing recorded; run the resolve again` };
      }
      const stored = await lib.storeText(stateRoot, reasonText);
      const actor = await envActingSid();
      const ev = await spine.append(stateRoot, {
        type: spine.EVENT_TYPES.OPERATOR_FEEDBACK,
        actor,
        data: { kind: 'disposition', target: id, verdict, digest: stored.digest },
      });
      return { ev, replaced: !!(item && item.dispositions.length) };
    } catch (e) { return { err: e && e.message ? e.message : String(e) }; }
  }, { maxWaitMs: LOCK_WAIT_MS });

  let outcome;
  try {
    await mkdir(stateDir, { recursive: true });
    if (proof) {
      const cfgDir = join(workRoot, '.maddu', 'config');
      const baseDir = join(workRoot, '.maddu', 'state', 'checks');
      await mkdir(baseDir, { recursive: true });
      outcome = await withAppendLock(join(cfgDir, 'checks.lock'), () =>
        withAppendLock(join(baseDir, 'baseline.lock'), appendUnderLock, { maxWaitMs: LOCK_WAIT_MS }), { maxWaitMs: LOCK_WAIT_MS });
    } else {
      outcome = await appendUnderLock();
    }
  } catch {
    fail('could not take the corrections lock (.maddu/state/corrections.lock) — another resolve is running; retry', 1);
  }
  if (outcome.err) fail(outcome.err, 1);

  // The learn block follows the dispositions: --prose adds this correction's
  // bullet; any other verdict may drop one it had. Rebuilt from one snapshot.
  let block = null;
  try {
    if (bullet !== null) {
      const cid = 'cor_c_' + createHash('sha256').update(id).digest('hex').slice(0, 12);
      await spine.append(stateRoot, {
        type: spine.EVENT_TYPES.LEARN_CORRECTION_WRITTEN,
        actor: await envActingSid(),
        data: { correctionId: cid, category: 'correction', destination: 'agent-file', target: id, correction: { id: cid, text: bullet, category: 'correction' } },
      });
    }
    const events = await spine.readAll(stateRoot);
    if (events.some((e) => e.type === 'LEARN_CORRECTION_WRITTEN' && e.data?.destination === 'agent-file')) {
      const learn = await loadLib('learn.mjs');
      block = await learn.rebuildAgentBlockLocked({ workRoot, stateRoot, readEvents: () => spine.readAll(stateRoot) });
    }
  } catch (e) {
    console.error(`${C.warn}the disposition is recorded, but the learn block was not rewritten: ${e.message}${C.reset}`);
  }

  console.log(`correction ${id}  ${C.ok}${verdict}${C.reset}${outcome.replaced ? ' (replaces the earlier disposition)' : ''}`);
  console.log(`${C.dim}disposition: ${outcome.ev.id}${C.reset}`);
  if (proof) console.log(`${C.dim}proven: the example fails the check (${proof.planted.summary}); the real tree passes it${C.reset}`);
  if (block) console.log(`${C.dim}learn block: ${block.action} ${block.path}${C.reset}`);
}

export default async function correct(argv) {
  const sub = argv[0];
  if (sub === 'status') return status(argv.slice(1));
  if (sub === 'resolve') return resolveCmd(argv.slice(1));
  return record(argv);
}

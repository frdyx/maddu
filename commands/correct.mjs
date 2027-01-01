// `maddu correct` — record the operator's correction (v1.161.0, slice C1 of
// the corrections-become-checks RFC).
//
//   maddu correct "<text>" [--target <evt-id|path>] [--tag <t>]…
//   maddu correct status [--json] [--all] [--verify]          (read-only)
//   maddu correct resolve <id> (--eliminated <commit> [--note "<text>"]
//                              | --prose "<why>" | --rejected "<why>") [--replace]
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
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { parseFlags } from './_args.mjs';
import { loadSpineLib, resolveWorkAndStateRoots, envActingSid } from './_spine.mjs';
import { loadLib, loadLibOptional } from './_libroot.mjs';

const C = { bold: '\x1b[1m', dim: '\x1b[2m', reset: '\x1b[0m', ok: '\x1b[32m', warn: '\x1b[33m', accent: '\x1b[36m' };
const LOCK_WAIT_MS = 3000;
const EVT_ID_RE = /^evt_[\w.-]{1,120}$/;

const USAGE = [
  'Usage:',
  '  maddu correct "<text>" [--target <evt-id|path>] [--tag <t>]...',
  '  maddu correct status [--json] [--all] [--verify]',
  '  maddu correct resolve <id> (--eliminated <commit> [--note "<text>"] | --prose "<why>" | --rejected "<why>") [--replace]',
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
    if (typeof t !== 'string' || !t.trim()) fail('--target needs a value: an event id or a repo-relative path', 2);
    if (EVT_ID_RE.test(t)) {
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
  const { items, counts } = lib.deriveCorrections(events);

  // v1.162.0: which declared checks name each correction (shown, never counted).
  let declared = {}, checksInvalid = false;
  const dc = await loadLibOptional('declared-checks.mjs');
  if (dc && typeof lib.declaredBy === 'function') {
    const loaded = await dc.loadChecks(workRoot);
    if (loaded.error) checksInvalid = true;
    else declared = lib.declaredBy(items, loaded.checks);
  }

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

  const shown = flags.all ? items : items.filter((i) => i.state === 'open');
  const rows = [];
  for (const it of shown) {
    const text = await lib.readText(stateRoot, it.digest);
    const row = {
      id: it.id, ts: it.ts, actor: it.actor, state: it.state, target: it.target, tags: it.tags,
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
  console.log(`${C.bold}Corrections:${C.reset} ${counts.open} open · ${counts.eliminated} eliminated · ${counts.prose} prose · ${counts.rejected} rejected`);
  if (checksInvalid) console.log(`  ${C.warn}checks.json is invalid — declared checks not shown${C.reset} (maddu check list says why)`);
  if (!rows.length) {
    console.log(`  ${C.dim}${flags.all ? '(none recorded)' : '(no open corrections)'}${C.reset}`);
    return;
  }
  for (const r of rows) {
    const mark = r.state === 'open' ? `${C.warn}○ open${C.reset}` : `${C.ok}● ${r.state}${C.reset}`;
    const what = r.textStored ? `"${r.firstLine}"` : `${C.dim}(text not stored here)${C.reset}`;
    console.log(`  ${mark}  ${r.id}  ${C.dim}${age(r.ts)}${C.reset}  ${what}${r.target ? `  ${C.dim}→ ${r.target}${C.reset}` : ''}`);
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
async function resolveCmd(argv) {
  const lib = await loadLib('corrections.mjs');
  const { flags, positional } = parseFlags(argv);
  if (positional.length === 0) fail('resolve needs the correction id', 2);
  if (positional.length > 1) fail(`unexpected argument for resolve (got ${positional.length})`, 2);
  const id = positional[0];
  // Read statically: the flag-allowlist generator scans for `flags.<name>`.
  const given = { eliminated: flags.eliminated, prose: flags.prose, rejected: flags.rejected };
  const chosen = lib.VERDICTS.filter((k) => given[k] !== undefined);
  if (chosen.length !== 1) fail('exactly one of --eliminated <commit>, --prose "<why>" or --rejected "<why>" is required', 2);
  const verdict = chosen[0];
  const value = given[verdict];
  if (typeof value !== 'string' || !value.length) fail(`--${verdict} needs a value`, 2);
  if (flags.note !== undefined && (verdict !== 'eliminated' || typeof flags.note !== 'string')) fail('--note goes with --eliminated and needs a value', 2);

  const { paths, spine } = await loadSpineLib();
  const { workRoot, stateRoot } = await roots(paths);

  let reasonText;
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
    } else {
      reasonText = lib.checkText(value, `the --${verdict} reason`);
    }
  } catch (e) { fail(e.message, e.code || 1); }

  // The fresh-snapshot check and the append run under one state-root lock, so
  // two concurrent resolves of one open correction cannot both close it.
  const { withAppendLock } = await loadLib('append-lock.mjs');
  const stateDir = join(stateRoot, '.maddu', 'state');
  let outcome;
  try {
    await mkdir(stateDir, { recursive: true });
    outcome = await withAppendLock(join(stateDir, 'corrections.lock'), async () => {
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
  } catch {
    fail('could not take the corrections lock (.maddu/state/corrections.lock) — another resolve is running; retry', 1);
  }
  if (outcome.err) fail(outcome.err, 1);
  console.log(`correction ${id}  ${C.ok}${verdict}${C.reset}${outcome.replaced ? ' (replaces the earlier disposition)' : ''}`);
  console.log(`${C.dim}disposition: ${outcome.ev.id}${C.reset}`);
}

export default async function correct(argv) {
  const sub = argv[0];
  if (sub === 'status') return status(argv.slice(1));
  if (sub === 'resolve') return resolveCmd(argv.slice(1));
  return record(argv);
}

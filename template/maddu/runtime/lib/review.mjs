// Review parser + persistence — Governance Phase 5.
//
// Reviewers emit either JSON or YAML-frontmatter markdown. Parser normalizes
// to { verdict, findings, body }. Persistence writes the review markdown
// archive at .maddu/reviews/<slice-event-id>.md with a YAML frontmatter.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { append, EVENT_TYPES } from './spine.mjs';
import { readRuntime } from './runtimes.mjs';
import { redactText } from './secret-scan.mjs';
import { resolveWorkerEnv } from './worker-env.mjs';
import { captureProc, stopTree } from './process-tree.mjs';

const VALID_VERDICTS = new Set(['CLEAN', 'P1', 'P2', 'P3', 'INFO']);

function parseReview(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return normalize({ verdict: 'INFO', findings: [], body: '' });

  // JSON branch
  if (trimmed.startsWith('{')) {
    try { return normalize(JSON.parse(trimmed)); } catch {}
  }

  // YAML-frontmatter + body branch
  const m = trimmed.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (m) {
    const front = parseSimpleYaml(m[1]);
    return normalize({ ...front, body: m[2] });
  }

  // Plain text → INFO with body
  return normalize({ verdict: 'INFO', findings: [], body: trimmed });
}

function parseSimpleYaml(src) {
  // Minimal: key: value pairs; arrays via `- ` lines under a key.
  const out = {};
  const lines = src.split('\n');
  let currentArrKey = null;
  for (const ln of lines) {
    if (/^\s*$/.test(ln) || ln.startsWith('#')) continue;
    const arr = ln.match(/^\s*-\s+(.*)$/);
    if (arr && currentArrKey) {
      if (!Array.isArray(out[currentArrKey])) out[currentArrKey] = [];
      out[currentArrKey].push(arr[1].trim());
      continue;
    }
    const kv = ln.match(/^([\w-]+)\s*:\s*(.*)$/);
    if (kv) {
      currentArrKey = null;
      const k = kv[1];
      let v = kv[2].trim();
      if (v === '' || v === null) { currentArrKey = k; continue; }
      if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
      else if (v === 'true') v = true;
      else if (v === 'false') v = false;
      else v = v.replace(/^['"]|['"]$/g, '');
      out[k] = v;
    }
  }
  return out;
}

function normalize(o) {
  const verdict = String(o.verdict || 'INFO').toUpperCase();
  const safe = VALID_VERDICTS.has(verdict) ? verdict : 'INFO';
  const findings = Array.isArray(o.findings) ? o.findings : [];
  return { verdict: safe, findings, body: typeof o.body === 'string' ? o.body : '' };
}

async function writeReviewArchive(repoRoot, sliceEventId, { verdict, findings, body, reviewerRuntime, reviewedAt }) {
  const dir = path.join(repoRoot, '.maddu', 'reviews');
  await fs.mkdir(dir, { recursive: true });
  const yaml = [
    '---',
    `verdict: ${verdict}`,
    `findings: ${findings.length}`,
    `sliceEventId: ${sliceEventId}`,
    `reviewerRuntime: ${reviewerRuntime}`,
    `reviewedAt: ${reviewedAt}`,
    '---',
    '',
  ].join('\n');
  const findingsBlock = findings.length
    ? '\n## Findings\n\n' + findings.map((f, i) => formatFinding(f, i + 1)).join('\n') + '\n'
    : '';
  const out = yaml + (body || `# Review of ${sliceEventId}`) + findingsBlock;
  const rel = path.posix.join('.maddu', 'reviews', `${sliceEventId}.md`);
  // Write-boundary redaction: reviewer body/findings are runtime-produced prose
  // that can echo a secret. Value-pattern scrub of the markdown; clean text is
  // returned unchanged.
  await fs.writeFile(path.join(dir, `${sliceEventId}.md`), redactText(out).text);
  return rel;
}

function formatFinding(f, n) {
  if (typeof f === 'string') return `${n}. ${f}`;
  const sev = f.severity ? `**[${f.severity}]** ` : '';
  const loc = f.location ? `${f.location} — ` : '';
  return `${n}. ${sev}${loc}${f.message || JSON.stringify(f)}`;
}

// Map verdict → follow-up severity (default policy).
const VERDICT_TO_FOLLOWUP = {
  CLEAN: null,
  P1:    'P1',
  P2:    'P2',
  P3:    'P3',
  INFO:  null,
};

async function readReviewPolicy(repoRoot) {
  try {
    return JSON.parse(await fs.readFile(path.join(repoRoot, '.maddu', 'config', 'review-policy.json'), 'utf8'));
  } catch {
    return { defaultReviewer: null, lanesRequiringReview: [], severityToFollowupMap: {} };
  }
}

// S02.1: the reviewer gets the same filtered environment as a worker (never
// the raw parent env), and a timeout stops the reviewer's whole process tree
// through process-tree.stopTree, which checks identity before signalling.
//
// The reviewer is NOT detached: it stays in Maddu's own process group, as it
// always has, so the terminal's Ctrl-C / hangup and the parent's exit reach it
// with no handlers of ours (review round 2: detaching it made every one of those
// a handler race). stopTree follows parent links, so descendants are found
// without a group; a descendant that reparents itself before the stop is not
// (the documented limit of process-tree.mjs).
//
// A stop that could not list processes is retried a bounded number of times
// BEFORE the reviewer is killed, because killing it first would orphan its
// descendants and lose the parent links that identify them. 'stopped' means
// every descendant found by following parent links is gone (coverage:
// 'parent-links'); a grandchild reparented away before the stop is outside it.
// What the stop
// achieved is returned as `stop` and lands in SLICE_REVIEWED evidence; the
// verdict on timeout stays INFO (advisory, unchanged).
const STOP_RETRIES = 3;
const STOP_RETRY_MS = 500;
// Retry ONLY when nothing was signalled: listing refused, or stopTree threw.
// A 'failed' result means signals were already sent; a second call would see
// the root gone and report 'ended', erasing the unresolved outcome (round 3).
const RETRYABLE_STOP = (r) => r.thrown === true || (r.status === 'refused' && r.code === 'cannot-list-processes');

// `deps.stopTree` is a test seam only (the refusal path cannot be provoked on
// demand); production callers never pass it.
export async function spawnReviewer(repoRoot, binary, args, env, timeoutMs, deps = {}) {
  const stopTreeFn = deps.stopTree || stopTree;
  const retryMs = Number.isFinite(deps.retryMs) ? deps.retryMs : STOP_RETRY_MS;
  const filtered = await resolveWorkerEnv(repoRoot, process.env, null);
  if (filtered.degraded) process.stderr.write(`maddu: ${filtered.degraded}\n`);
  return new Promise((resolve) => {
    const from = Date.now();
    const proc = spawn(binary, args, { env: { ...filtered.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const rec = captureProc(proc.pid, { from, to: Date.now(), group: false });
    let out = '', err = '', settled = false, timingOut = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    proc.stdout.on('data', (b) => { out += b.toString('utf8'); });
    proc.stderr.on('data', (b) => { err += b.toString('utf8'); });
    const t = setTimeout(async () => {
      timingOut = true; // an exit caused by our own stop is still a timeout
      let stop = { status: 'failed', detail: 'not attempted' };
      let attempts = 0;
      for (; attempts < STOP_RETRIES; attempts++) {
        if (attempts) await new Promise((r) => setTimeout(r, retryMs));
        try { stop = await stopTreeFn(proc.pid, rec); } catch (e) { stop = { status: 'failed', detail: e.message, thrown: true }; }
        if (!RETRYABLE_STOP(stop)) break;
      }
      // Still not stopped: kill the reviewer itself through its ChildProcess
      // handle. Node signals only a child it has not yet seen exit, so this
      // cannot reach a reused pid. Descendants may have survived, and the
      // recorded status says so.
      if (stop.status !== 'stopped' && stop.status !== 'ended') { try { proc.kill('SIGKILL'); } catch {} }
      done({ code: null, out, err, timedOut: true, stop: { status: stop.status, attempts: Math.min(attempts + 1, STOP_RETRIES), coverage: 'parent-links', ...(stop.code ? { code: stop.code } : {}), ...(stop.detail ? { detail: String(stop.detail).slice(0, 300) } : {}) } });
    }, timeoutMs);
    proc.on('exit', (code) => { clearTimeout(t); if (!timingOut) done({ code, out, err, timedOut: false }); });
    proc.on('error', (e) => { clearTimeout(t); if (!timingOut) done({ code: -1, out, err: err + String(e), timedOut: false }); });
  });
}

// Reusable review-run core (v1.4.0). Extracted from commands/review.mjs so both
// the CLI and auto-triggers (slice-stop, coordinator) share one path. Returns
// { skipped, reason } when no reviewer is configured/usable (callers treat this
// as a graceful no-op), or { ok, verdict, findingsCount, reviewPath, eventId,
// followupId }. `triggeredBy` rides the SLICE_REVIEWED event for rule-#9
// provenance when this runs as an auto-trigger.
export async function runSliceReview(repoRoot, { sliceEventId, reviewer = null, triggeredBy = null, timeoutMs = 10 * 60 * 1000 } = {}) {
  if (!sliceEventId) return { skipped: true, reason: 'no-slice-event-id' };
  const policy = await readReviewPolicy(repoRoot);
  const reviewerName = reviewer || policy.defaultReviewer;
  if (!reviewerName) return { skipped: true, reason: 'no-reviewer-configured' };
  const desc = await readRuntime(repoRoot, reviewerName);
  if (!desc) return { skipped: true, reason: `runtime-not-found:${reviewerName}` };
  if (desc.kind && desc.kind !== 'reviewer') return { skipped: true, reason: `wrong-kind:${desc.kind}` };

  const args = (desc.args || []).map((a) =>
    String(a).replace('${SLICE_EVENT_ID}', sliceEventId).replace('${REPO_ROOT}', repoRoot));
  const env = { MADDU_SLICE_EVENT_ID: sliceEventId, MADDU_REPO_ROOT: repoRoot };
  const result = await spawnReviewer(repoRoot, desc.binary || 'node', args, env, timeoutMs);

  const parsed = (result.timedOut || result.code !== 0)
    ? { verdict: 'INFO', findings: [], body: result.timedOut ? `# Reviewer timeout after ${timeoutMs}ms` : `# Reviewer exited ${result.code}\n\n${result.err}` }
    : parseReview(result.out);

  const reviewPath = await writeReviewArchive(repoRoot, sliceEventId, {
    verdict: parsed.verdict, findings: parsed.findings, body: parsed.body,
    reviewerRuntime: reviewerName, reviewedAt: new Date().toISOString(),
  });

  const ev = await append(repoRoot, {
    type: EVENT_TYPES.SLICE_REVIEWED,
    triggered_by: triggeredBy,
    data: {
      sliceEventId, verdict: parsed.verdict, findingsCount: parsed.findings.length,
      reviewerRuntime: reviewerName, reviewPath,
      ...(result.timedOut || result.code !== 0 ? { evidence: { error: result.err || `exit ${result.code}`, ...(result.timedOut ? { timeoutStop: result.stop || null } : {}) } } : {}),
    },
  });

  let followupId = null;
  const severity = (policy.severityToFollowupMap && policy.severityToFollowupMap[parsed.verdict]) || VERDICT_TO_FOLLOWUP[parsed.verdict];
  if (severity) {
    const draftScope = parsed.findings
      .map((f) => (typeof f === 'object' && f.location ? String(f.location).split(':')[0] : null))
      .filter(Boolean);
    const fev = await append(repoRoot, {
      type: EVENT_TYPES.FOLLOWUP_OPENED,
      triggered_by: triggeredBy,
      data: { fromReviewEventId: ev.id, severity, draftScope },
    });
    followupId = fev.id;
  }

  return { ok: true, verdict: parsed.verdict, findingsCount: parsed.findings.length, reviewPath, eventId: ev.id, followupId };
}

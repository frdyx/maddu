// Path resolution. Walks up from cwd to find the .maddu/ root.
//
// v1.93.0 (roadmap #12a phase 1): the WORK root and the STATE root are two
// different concepts. Inside a git worktree spawned under
// .maddu/worktrees/<lane>/, the checkout carries its own tracked copy of
// .maddu/ — a naive walk-up finds that copy and every spine append lands in
// the checkout instead of the primary repo's record. `resolveRoots` keeps
// them apart: the work root is where git diffs run; the state root is where
// the spine lives. Redirection is opt-in via a `.maddu-state-root` pointer
// file (written by lane-worktree attach) or the MADDU_STATE_ROOT env var —
// absent both, work root and state root are the same directory and behavior
// is exactly the legacy `findRepoRoot`.

import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { belongsToStateRoot, canonicalKey, foreignStateRootMessage, isInsideOrSame, pathKey as kinPathKey } from './state-root-kinship.mjs';

const MARK = '.maddu';
export const STATE_ROOT_POINTER = '.maddu-state-root';

async function isDir(p) {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}
async function isFile(p) {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

// Legacy walk-up: nearest ancestor holding a .maddu/ directory. Kept verbatim
// — callers that only ever meant "where is the local checkout's .maddu"
// (init, upgrade) still get exactly that.
export async function findRepoRoot(startDir = process.cwd()) {
  let dir = resolve(startDir);
  while (true) {
    try {
      const st = await stat(join(dir, MARK));
      if (st.isDirectory()) return dir;
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// Canonical root resolution. Returns { workRoot, stateRoot, redirected } or
// null when no root marker is found anywhere up the tree.
//
// workRoot  — nearest ancestor holding a .maddu/ directory OR a
//             .maddu-state-root pointer file (the checkout the agent is
//             operating in; git diffs are scoped here).
// stateRoot — where .maddu/ state (spine, sessions, lanes) is bound.
//             Precedence: MADDU_STATE_ROOT env > pointer file at workRoot >
//             workRoot itself.
//
// A pointer/env target that does not hold a .maddu/ directory is a
// MISCONFIGURATION and throws — silently falling back to the work root would
// re-create the exact split-spine bug this exists to prevent.
export async function resolveRoots(startDir = process.cwd(), env = process.env) {
  let dir = resolve(startDir);
  let workRoot = null;
  let hasLocalState = false;
  while (true) {
    if (await isDir(join(dir, MARK))) { workRoot = dir; hasLocalState = true; break; }
    if (await isFile(join(dir, STATE_ROOT_POINTER))) { workRoot = dir; break; }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!workRoot) return null;

  const validate = async (target, source) => {
    const t = resolve(target);
    if (!(await isDir(join(t, MARK)))) {
      throw new Error(`${source} points to "${t}" but no ${MARK}/ directory exists there — refusing to guess a state root`);
    }
    return t;
  };

  const envTarget = env && typeof env.MADDU_STATE_ROOT === 'string' && env.MADDU_STATE_ROOT.trim()
    ? env.MADDU_STATE_ROOT.trim() : null;
  if (envTarget) {
    const stateRoot = await validate(envTarget, 'MADDU_STATE_ROOT');
    // v1.163.1: honored only when this checkout belongs to the target (inside
    // it, or a worktree of the same git repository) — see state-root-kinship.
    if (!belongsToStateRoot(workRoot, stateRoot)) throw new Error(foreignStateRootMessage(stateRoot, workRoot));
    return { workRoot, stateRoot, redirected: stateRoot !== workRoot };
  }

  const pointerPath = join(workRoot, STATE_ROOT_POINTER);
  if (await isFile(pointerPath)) {
    const raw = (await readFile(pointerPath, 'utf8')).split(/\r?\n/)[0].trim();
    if (!raw) throw new Error(`${pointerPath} is empty — refusing to guess a state root`);
    const target = isAbsolute(raw) ? raw : join(workRoot, raw);
    const stateRoot = await validate(target, pointerPath);
    return { workRoot, stateRoot, redirected: stateRoot !== workRoot };
  }

  if (!hasLocalState) {
    // Unreachable in practice (workRoot was set by one of the two markers),
    // but guard the invariant: never return a stateRoot without .maddu/.
    throw new Error(`${workRoot} has neither ${MARK}/ nor a readable ${STATE_ROOT_POINTER}`);
  }
  return { workRoot, stateRoot: workRoot, redirected: false };
}

// The git COMMON dir of the checkout at `root` (the shared `.git` every
// worktree of one repository points into), read from the filesystem only — no
// git process, so a hook can afford it on every tool call. `.git` is a
// directory in a primary checkout, or a `gitdir: <path>` file in a linked
// worktree whose admin dir carries a `commondir` file. Returns an absolute
// path, or null when `root` is not a git checkout we can read.
// The result is canonicalized with realpath, so a checkout reached through a
// junction or symlink compares equal to the physical path its worktrees name.
export async function gitCommonDir(root) {
  const canon = async (p) => { try { return await realpath(p); } catch { return null; } };
  const dotGit = join(resolve(root), '.git');
  if (await isDir(dotGit)) return canon(dotGit);
  if (!(await isFile(dotGit))) return null;
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, 'utf8'));
    if (!m) return null;
    const adminDir = isAbsolute(m[1]) ? m[1] : resolve(dirname(dotGit), m[1]);
    const commonFile = join(adminDir, 'commondir');
    if (!(await isFile(commonFile))) return canon(adminDir);
    const raw = (await readFile(commonFile, 'utf8')).split(/\r?\n/)[0].trim();
    if (!raw) return null;
    return canon(isAbsolute(raw) ? raw : resolve(adminDir, raw));
  } catch { return null; }
}

// True when two checkouts are worktrees of the SAME git repository. Unknown
// (either side unreadable) is false: callers use this to admit a root, and an
// unprovable kinship must never admit one.
export async function sameGitRepository(a, b) {
  const [ca, cb] = await Promise.all([gitCommonDir(a), gitCommonDir(b)]);
  if (!ca || !cb) return false;
  const norm = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return norm(ca) === norm(cb);
}

// v1.163.1: which checkouts' events on a spine are this repository's own.
// GATE_RAN records its workRoot; a spine can also hold runs from checkouts that
// never belonged to it (test fixtures that inherited MADDU_STATE_ROOT before
// resolveRoots refused that). Own: the state root itself, a folder inside it
// (the .claude/worktrees checkouts, even after they were removed), and any
// live checkout of the same git repository. Everything else — another
// repository, a vanished temp folder — is foreign. An event with no recorded
// root is own (spines written before the field existed). Returns a
// synchronous predicate so the pure miners can take it.
export async function ownRootPredicate(stateRoot, events = []) {
  const known = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    const wr = e && e.data && e.data.workRoot;
    if (typeof wr !== 'string' || !wr) continue;
    const k = kinPathKey(wr);
    if (!known.has(k)) known.set(k, belongsToStateRoot(wr, stateRoot));
  }
  return (wr) => {
    if (typeof wr !== 'string' || !wr) return true;
    const k = kinPathKey(wr);
    return known.has(k) ? known.get(k) : isInsideOrSame(wr, stateRoot);
  };
}

// v1.163.1: the key a miner pairs one checkout's gate runs under. The same
// checkout reached through a junction, symlink or another Windows spelling
// gets one key (its physical path, when the folder still exists). Computed
// once per distinct recorded root; returns a synchronous function.
export function rootKeyFor(events = []) {
  const keys = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    const wr = e && e.data && e.data.workRoot;
    if (typeof wr === 'string' && wr && !keys.has(wr)) keys.set(wr, canonicalKey(wr));
  }
  return (wr) => (keys.has(wr) ? keys.get(wr) : canonicalKey(wr));
}

export function pathsFor(repoRoot) {
  const root = repoRoot;
  const m = join(root, MARK);
  return {
    repoRoot: root,
    state: m,
    events: join(m, 'events'),
    statePrjDir: join(m, 'state'),
    sessions: join(m, 'sessions'),
    lanes: join(m, 'lanes'),
    laneCatalog: join(m, 'lanes', 'catalog.json'),
    laneClaims: join(m, 'lanes', 'claims.json'),
    inbox: join(m, 'inbox'),
    inboxCurrent: join(m, 'inbox', 'current.ndjson'),
    archive: join(m, 'archive'),
    briefs: join(m, 'briefs'),
    wiki: join(m, 'wiki'),
    harness: join(m, 'harness'),
    counters: join(m, 'state', 'counters.json')
  };
}

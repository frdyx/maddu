// Lightweight standalone repo-root walk-up. Doesn't depend on the runtime
// library being installed yet — used by `init`, `upgrade`, `doctor`.

import { readFile, stat } from 'node:fs/promises';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export async function findRepoRoot(startDir = process.cwd()) {
  let dir = resolve(startDir);
  while (true) {
    try {
      const st = await stat(join(dir, '.maddu'));
      if (st.isDirectory()) return dir;
    } catch {}
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// The STATE root, honoring the attached-worktree pointer (gate funnel r2 #1):
// a `.maddu-state-root` file names the primary checkout whose `.maddu/` this
// tree shares, and a consumer that walks past it reads a local/empty spine
// instead of the shared record. Same standalone discipline as findRepoRoot —
// no runtime-library dependency. A non-blank pointer or env target that does
// not hold `.maddu/` THROWS — canonical resolveRoots calls that a
// misconfiguration, and silently retargeting (or silently falling back)
// would report against a state every other command refuses to use.
export async function findStateRoot(startDir = process.cwd(), env = process.env) {
  // FULL canonical parity with paths.mjs resolveRoots (funnel r3 #3, r5 #1):
  // the WORK-ROOT MARKER is found first (nearest dir holding `.maddu/` or the
  // pointer file — no marker anywhere ⇒ null, and the env override is never
  // consulted for a tree that is not a Máddu checkout); then stateRoot
  // precedence is env → pointer-at-workRoot → workRoot itself. A NON-BLANK
  // env or pointer target that does not hold `.maddu/` THROWS — canonical
  // calls that a misconfiguration, and a consumer that silently fell back
  // would report health against a state every other command refuses to use.
  // The thrown message never echoes the configured value.
  const hasStateDir = async (p) => {
    try { return (await stat(join(p, '.maddu'))).isDirectory(); } catch { return false; }
  };
  const isPointerFile = async (p) => {
    try { return (await stat(p)).isFile(); } catch { return false; }
  };
  let dir = resolve(startDir);
  let workRoot = null;
  while (true) {
    if (await hasStateDir(dir)) { workRoot = dir; break; }
    if (await isPointerFile(join(dir, '.maddu-state-root'))) { workRoot = dir; break; }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (!workRoot) return null;
  const envRoot = typeof env.MADDU_STATE_ROOT === 'string' ? env.MADDU_STATE_ROOT.trim() : '';
  if (envRoot) {
    const target = resolve(envRoot);
    if (!(await hasStateDir(target))) {
      throw new Error('MADDU_STATE_ROOT is set but its target holds no .maddu/ directory — fix or unset it (value not echoed)');
    }
    // v1.163.1: only for a checkout that belongs to the target (see
    // runtime/lib/state-root-kinship.mjs, copied below verbatim).
    if (!belongsToStateRoot(workRoot, target)) {
      throw new Error(`MADDU_STATE_ROOT points to "${target}", a different repository from "${workRoot}" — refusing, so this checkout's events cannot land in that spine. Unset MADDU_STATE_ROOT here; it is only for a worktree of that repository.`);
    }
    return target;
  }
  // The pointer read mirrors paths.mjs VERBATIM (funnel r6 #1): FILE only,
  // FIRST line, blank ⇒ throw, read failures propagate — an interrupted
  // attachment's empty pointer must refuse, not silently select the local
  // state every other command refuses to use.
  const pointerPath = join(workRoot, '.maddu-state-root');
  if (await isPointerFile(pointerPath)) {
    const raw = (await readFile(pointerPath, 'utf8')).split(/\r?\n/)[0].trim();
    if (!raw) throw new Error('.maddu-state-root is empty — refusing to guess a state root');
    const target = resolve(workRoot, raw);
    if (!(await hasStateDir(target))) {
      throw new Error('.maddu-state-root points at a directory with no .maddu/ — fix or remove the pointer (target not echoed)');
    }
    return target;
  }
  return (await hasStateDir(workRoot)) ? workRoot : null;
}

// ── v1.163.1 · VERBATIM COPY of runtime/lib/state-root-kinship.mjs ──────────
// (from `const isDirSync` to the end of belongsToStateRoot). This file must run
// before the runtime library is installed, so it cannot import it;
// scripts/test/spine-isolation.mjs checks the copy is byte-identical.
const isDirSync = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFileSync = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// Comparable form of a path: resolved, case-folded on Windows. Lexical only.
function pathKey(p) {
  return process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
}

// The physical path when the folder exists (junctions, symlinks and Windows
// namespace spellings collapse to one form), else the lexical one — a removed
// worktree keeps a stable key. Case-folded on Windows like pathKey.
function canonicalKey(p) {
  let out = resolve(p);
  try { out = realpathSync.native(out); } catch {}
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

// True when `p` is `base` or a folder inside it. Compares the lexical keys and,
// when both exist, the physical ones. A child named `..cache` is inside: only a
// leading `..` PATH COMPONENT means outside.
function isInsideOrSame(p, base) {
  const inside = (k, b) => {
    if (k === b) return true;
    const rel = relative(b, k);
    if (!rel || isAbsolute(rel)) return false;
    return rel.split(/[\\/]/)[0] !== '..';
  };
  return inside(pathKey(p), pathKey(base)) || inside(canonicalKey(p), canonicalKey(base));
}

// The git COMMON dir of the checkout at `root`, read from the filesystem (a
// synchronous mirror of paths.gitCommonDir). null when `root` is not a git
// checkout we can read.
function gitCommonDirSync(root) {
  const canon = (p) => { try { return realpathSync.native(p); } catch { return null; } };
  const dotGit = join(resolve(root), '.git');
  if (isDirSync(dotGit)) return canon(dotGit);
  if (!isFileSync(dotGit)) return null;
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!m) return null;
    const adminDir = isAbsolute(m[1]) ? m[1] : resolve(dirname(dotGit), m[1]);
    const commonFile = join(adminDir, 'commondir');
    if (!isFileSync(commonFile)) return canon(adminDir);
    const raw = readFileSync(commonFile, 'utf8').split(/\r?\n/)[0].trim();
    if (!raw) return null;
    return canon(isAbsolute(raw) ? raw : resolve(adminDir, raw));
  } catch { return null; }
}

// Does the checkout at `workRoot` belong to the state root `target`? Unknown
// (no readable git on either side, not inside) is NO: this admits a root, and
// an unprovable kinship must never admit one.
function belongsToStateRoot(workRoot, target) {
  if (isInsideOrSame(workRoot, target)) return true;
  const a = gitCommonDirSync(workRoot), b = gitCommonDirSync(target);
  if (!a || !b) return false;
  const k = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return k(a) === k(b);
}
// ── end of copy ──

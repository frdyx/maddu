// state-root-kinship.mjs — does a checkout belong to a state root? (v1.163.1)
//
// MADDU_STATE_ROOT exists so a worktree can use its primary checkout's spine.
// Before v1.163.1 any folder holding .maddu/ was accepted, so a value exported
// in a developer's shell and inherited by an unrelated checkout — a test
// fixture, another project — wrote that checkout's events into the developer's
// real spine (10,140 of 16,413 GATE_RAN on Máddu's own spine came from
// throwaway test repos).
//
// A checkout BELONGS to a target when it is the target, sits inside the target
// folder (Máddu's .maddu/worktrees layout), or is a worktree of the same git
// repository. Every resolver that honors MADDU_STATE_ROOT asks this one
// question: paths.resolveRoots, invocation-receipts.resolveStateRootSync (which
// also gates the CLI's breach drain), and the standalone commands/_resolve.mjs
// findStateRoot, which keeps a verbatim copy because it must run before the
// runtime library is installed (scripts/test/spine-isolation.mjs pins that the
// three agree).
//
// Synchronous and filesystem-only (no git process): receipts are written from
// a sync path, and hooks can afford it on every tool call. Node builtins only.

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

const isDirSync = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isFileSync = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// Comparable form of a path: resolved, case-folded on Windows. Lexical only.
export function pathKey(p) {
  return process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
}

// The physical path when the folder exists (junctions, symlinks and Windows
// namespace spellings collapse to one form), else the lexical one — a removed
// worktree keeps a stable key. Case-folded on Windows like pathKey.
export function canonicalKey(p) {
  let out = resolve(p);
  try { out = realpathSync.native(out); } catch {}
  return process.platform === 'win32' ? out.toLowerCase() : out;
}

// True when `p` is `base` or a folder inside it. Compares the lexical keys and,
// when both exist, the physical ones. A child named `..cache` is inside: only a
// leading `..` PATH COMPONENT means outside.
export function isInsideOrSame(p, base) {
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
export function belongsToStateRoot(workRoot, target) {
  if (isInsideOrSame(workRoot, target)) return true;
  const a = gitCommonDirSync(workRoot), b = gitCommonDirSync(target);
  if (!a || !b) return false;
  const k = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  return k(a) === k(b);
}

// The refusal every resolver throws (or, for the best-effort receipt writer,
// treats as "no state root").
export function foreignStateRootMessage(target, workRoot) {
  return `MADDU_STATE_ROOT points to "${target}", a different repository from "${workRoot}" — refusing, so this checkout's events cannot land in that spine. Unset MADDU_STATE_ROOT here; it is only for a worktree of that repository.`;
}

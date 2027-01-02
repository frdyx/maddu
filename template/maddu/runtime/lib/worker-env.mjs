// v1.2.0 Phase 2 — worker env allowlist.
//
// Reads `.maddu/config/worker-env.json` and filters `process.env` before
// it is handed to a spawned worker (`runtimes.spawnWorker` calls
// `filterEnvForWorker`). Defaults deny known secret-keyed vars and allow
// a known-safe baseline. Operator can extend per-lane.
//
// Config schema:
//   {
//     "schemaVersion": 1,
//     "default_allow":        ["PATH", "HOME", "USER", "USERPROFILE", "TEMP", "TMP", "LANG", "LC_*", "NODE_*", "MADDU_*"],
//     "default_deny_secrets": ["AWS_*", "OPENAI_*", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "GH_TOKEN", "GITLAB_*", "AZURE_*", "GCP_*", "STRIPE_*"],
//     "per_lane": { "<lane-id>": { "allow": ["…"] } }
//   }
//
// Hard-rule compliance: rule #1 — files-only. rule #6 — strengthened
// (workers no longer inherit secret-keyed vars by default).

import { writeFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathsFor } from './paths.mjs';

const DEFAULT_WORKER_ENV_CONFIG = {
  schemaVersion: 1,
  default_allow: [
    'PATH', 'HOME', 'USER', 'USERPROFILE', 'TEMP', 'TMP',
    'LANG', 'LC_*', 'NODE_*', 'MADDU_*',
    // Windows path-resolution baseline so spawned npm/node etc resolve.
    'SystemRoot', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'PROCESSOR_*',
    // OS-X locale extras.
    'TERM', 'SHELL',
    // Provider CLI context (NOT secrets — auth tokens stay under ~/.config).
    'CLAUDE_*', 'CLAUDECODE', 'CODEX_*', 'GEMINI_*',
    // Windows shell + git basics that workers commonly need.
    'HOMEDRIVE', 'HOMEPATH', 'PWD', 'OLDPWD', 'COMPUTERNAME', 'USERDOMAIN',
    'USERNAME', 'PUBLIC', 'PROGRAMFILES', 'PROGRAMDATA', 'PSModulePath',
    'COMMONPROGRAMFILES', 'SYSTEMDRIVE', 'OS', 'PATHEXT',
  ],
  default_deny_secrets: [
    'AWS_*', 'OPENAI_*', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN',
    'GITLAB_*', 'AZURE_*', 'GCP_*', 'STRIPE_*',
  ],
  per_lane: {},
};


function configPath(repoRoot) {
  return join(pathsFor(repoRoot).state, 'config', 'worker-env.json');
}

export async function readWorkerEnvConfig(repoRoot) {
  return readWorkerEnvConfigSync(repoRoot);
}

// Sync twin (S02.2): success-condition verify runs inside a sync evaluator.
// The async reader above delegates here so there is one normalization.
export function readWorkerEnvConfigSync(repoRoot) {
  const p = configPath(repoRoot);
  if (!existsSync(p)) {
    return { ...structuredClone(DEFAULT_WORKER_ENV_CONFIG), __source: 'default' };
  }
  try {
    const cfg = JSON.parse(readFileSync(p, 'utf8'));
    // A MISSING field takes the default (legacy). A field that is PRESENT with
    // the wrong type is recorded, not silently replaced: replacing it would let
    // the rest of an invalid file (per-lane secret opt-ins) apply (S02.2 r1).
    const shape = [];
    if (cfg.schemaVersion !== undefined && cfg.schemaVersion !== 1) shape.push(`schemaVersion is ${JSON.stringify(cfg.schemaVersion)}, not 1`);
    if (cfg.per_lane && typeof cfg.per_lane === 'object' && !Array.isArray(cfg.per_lane)) {
      for (const [lane, v] of Object.entries(cfg.per_lane)) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) shape.push(`per_lane.${lane} is not an object`);
        else if (v.allow !== undefined && !Array.isArray(v.allow)) shape.push(`per_lane.${lane}.allow is not an array`);
      }
    }
    if (cfg.default_allow !== undefined && !Array.isArray(cfg.default_allow)) shape.push('default_allow is not an array');
    if (cfg.default_deny_secrets !== undefined && !Array.isArray(cfg.default_deny_secrets)) shape.push('default_deny_secrets is not an array');
    if (cfg.per_lane !== undefined && (cfg.per_lane === null || typeof cfg.per_lane !== 'object' || Array.isArray(cfg.per_lane))) shape.push('per_lane is not an object');
    if (shape.length) cfg.__shapeError = shape.join('; ');
    if (!Array.isArray(cfg.default_allow)) cfg.default_allow = DEFAULT_WORKER_ENV_CONFIG.default_allow.slice();
    if (!Array.isArray(cfg.default_deny_secrets)) cfg.default_deny_secrets = DEFAULT_WORKER_ENV_CONFIG.default_deny_secrets.slice();
    if (!cfg.per_lane || typeof cfg.per_lane !== 'object') cfg.per_lane = {};
    cfg.schemaVersion = 1;
    cfg.__source = 'file';
    return cfg;
  } catch (err) {
    return { ...structuredClone(DEFAULT_WORKER_ENV_CONFIG), __source: `default-on-parse-error:${err.message}` };
  }
}

async function writeWorkerEnvConfig(repoRoot, cfg) {
  const p = configPath(repoRoot);
  await mkdir(dirname(p), { recursive: true });
  const clean = {
    schemaVersion: 1,
    default_allow: Array.isArray(cfg.default_allow) ? cfg.default_allow : DEFAULT_WORKER_ENV_CONFIG.default_allow.slice(),
    default_deny_secrets: Array.isArray(cfg.default_deny_secrets) ? cfg.default_deny_secrets : DEFAULT_WORKER_ENV_CONFIG.default_deny_secrets.slice(),
    per_lane: cfg.per_lane && typeof cfg.per_lane === 'object' ? cfg.per_lane : {},
  };
  await writeFile(p, JSON.stringify(clean, null, 2) + '\n');
  return clean;
}

// Glob-ish pattern: matches if pattern equals var, or pattern is `PFX_*`
// and var starts with `PFX_`.
// Windows environment names are case-insensitive: `Path` IS `PATH`, and a
// child reads `MADDU_session_id` as MADDU_SESSION_ID. Matching (allow, deny,
// scrub) is therefore case-insensitive on win32 (S02.2 r1).
const ENV_CASE_INSENSITIVE = process.platform === 'win32';
function patternMatches(pattern, varName) {
  if (ENV_CASE_INSENSITIVE && typeof pattern === 'string' && typeof varName === 'string') {
    pattern = pattern.toUpperCase(); varName = varName.toUpperCase();
  }
  if (!pattern || !varName) return false;
  if (pattern === varName) return true;
  if (pattern.endsWith('_*')) {
    const prefix = pattern.slice(0, -1); // includes the trailing _
    return varName.startsWith(prefix);
  }
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1);
    return varName.startsWith(prefix);
  }
  return false;
}

function anyPatternMatches(patterns, varName) {
  for (const p of patterns) if (patternMatches(p, varName)) return true;
  return false;
}

// Pure filter: given an env object and a config, return
// `{ env: filteredEnv, allowed: string[], denied: string[] }`. Allowed
// vars retain their values. Denied vars are dropped entirely.
//
// Resolution order (per spawn):
//   1. If var matches `default_deny_secrets` AND is NOT in
//      `per_lane[<lane>].allow` (operator opt-in), it is DENIED.
//   2. If var matches `default_allow` OR `per_lane[<lane>].allow`, it is
//      ALLOWED.
//   3. Otherwise DENIED (default-deny).
//
// Inject keys (added by spawnWorker AFTER filtering) bypass filtering —
// MADDU_* is in the allowlist by default anyway.
export function filterEnvForWorker(rawEnv, cfg, lane) {
  const allowed = [];
  const denied = [];
  const out = {};
  const laneCfg = (lane && cfg.per_lane && cfg.per_lane[lane]) || null;
  const laneAllow = (laneCfg && Array.isArray(laneCfg.allow)) ? laneCfg.allow : [];
  for (const key of Object.keys(rawEnv || {})) {
    // Step 1: secret-deny unless operator opted in per-lane.
    const isSecret = anyPatternMatches(cfg.default_deny_secrets, key);
    if (isSecret && !anyPatternMatches(laneAllow, key)) {
      denied.push(key);
      continue;
    }
    // Step 2: allowed by default or per-lane.
    if (anyPatternMatches(cfg.default_allow, key) || anyPatternMatches(laneAllow, key)) {
      out[key] = rawEnv[key];
      allowed.push(key);
      continue;
    }
    // Step 3: default-deny.
    denied.push(key);
  }
  return { env: out, allowed, denied };
}

export function defaultWorkerEnvConfig() {
  return structuredClone(DEFAULT_WORKER_ENV_CONFIG);
}

// A pattern is an env-var name, or a name prefix followed by `*`. The prefix
// must be at least two characters, so `*`, `A*` or `_*` (which would match
// everything or nearly everything) are rejected rather than honoured.
const PATTERN_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function describe(p) {
  try { const s = JSON.stringify(p); return s === undefined ? String(typeof p) : s.slice(0, 60); } catch { return typeof p; }
}
function invalidPattern(p) {
  if (typeof p !== 'string' || !p) return `pattern ${describe(p)} is not a non-empty string`;
  const name = p.endsWith('*') ? p.slice(0, -1) : p;
  if (!PATTERN_RE.test(name)) return `pattern ${describe(p)} is not a variable name or NAME_* prefix`;
  if (p.endsWith('*') && name.length < 2) return `pattern ${describe(p)} is too broad`;
  return null;
}
function invalidList(list, where) {
  if (!Array.isArray(list)) return `${where} is not an array`;
  for (const p of list) { const bad = invalidPattern(p); if (bad) return `${where}: ${bad}`; }
  return null;
}
// Returns a reason string when the config must not be applied, else null.
export function validateWorkerEnvConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return 'config is not an object';
  const bad = invalidList(cfg.default_allow, 'default_allow') || invalidList(cfg.default_deny_secrets, 'default_deny_secrets');
  if (bad) return bad;
  if (cfg.per_lane == null) return null;
  if (typeof cfg.per_lane !== 'object' || Array.isArray(cfg.per_lane)) return 'per_lane is not an object';
  for (const [lane, v] of Object.entries(cfg.per_lane)) {
    if (!v || typeof v !== 'object') return `per_lane.${lane} is not an object`;
    if (v.allow != null) { const b = invalidList(v.allow, `per_lane.${lane}.allow`); if (b) return b; }
  }
  return null;
}

// The one entry point every effectful launch uses (S02.1). It never falls
// back to the raw parent environment:
//   - a config that cannot be read, or fails validateWorkerEnvConfig (wrong
//     types, non-string or over-broad patterns), is replaced by the SHIPPED
//     default config, and `degraded` says why. Per-lane opt-ins are lost while
//     degraded; that is the safe direction.
//   - the shipped secret-deny list is a floor: a valid config's own deny list
//     is added to it, never substituted for it. Re-allowing a secret stays an
//     explicit per-lane opt-in.
// If even the shipped default cannot be applied it throws, and the caller must
// refuse to launch.
export async function resolveWorkerEnv(repoRoot, rawEnv, lane) {
  return resolveWorkerEnvSync(repoRoot, rawEnv, lane);
}

export function resolveWorkerEnvSync(repoRoot, rawEnv, lane) {
  let cfg = null;
  let problem = null;
  try { cfg = readWorkerEnvConfigSync(repoRoot); } catch (err) { problem = `could not be read (${err.message})`; }
  if (cfg && typeof cfg.__source === 'string' && cfg.__source.startsWith('default-on-parse-error')) {
    problem = `could not be read (${cfg.__source.slice('default-on-parse-error:'.length) || 'parse error'})`;
    cfg = null;
  }
  if (cfg) {
    let bad;
    try { bad = cfg.__shapeError || validateWorkerEnvConfig(cfg); } catch (err) { bad = `could not be checked (${err.message})`; }
    if (bad) { problem = `is invalid (${bad})`; cfg = null; }
  }
  if (cfg) {
    const floor = DEFAULT_WORKER_ENV_CONFIG.default_deny_secrets;
    const effective = { ...cfg, default_deny_secrets: [...new Set([...floor, ...cfg.default_deny_secrets])] };
    try {
      return { ...filterEnvForWorker(rawEnv, effective, lane), source: cfg.__source || 'file', degraded: null };
    } catch (err) { problem = `could not be applied (${err.message})`; }
  }
  const r = filterEnvForWorker(rawEnv, defaultWorkerEnvConfig(), lane);
  const source = problem ? 'default-on-invalid-config' : 'default';
  return { ...r, source, degraded: problem ? `worker-env.json ${problem}; the shipped default allowlist was used` : null };
}

// ── operator-declared commands (S02.2) ──────────────────────────────────────
// Declared `cmd` checks, verify-replay install/verify, and goal success
// `verify` commands run shell commands the operator (or a candidate commit)
// declared. They get the worker allowlist under a pseudo-lane (`@checks`,
// `@replay`, `@goal-verify`; an operator re-allows a variable for one of them
// with `maddu trust env-allow VAR --lane @checks`), and then lose every Máddu
// identity/location variable, so a command that itself runs `maddu` resolves
// its own checkout and session instead of writing to the caller's spine or
// acting as the caller's session. Policy is read from `repoRoot`, which must be
// the real (trusted) root, never a replay clone.
export const COMMAND_PURPOSES = Object.freeze(['@checks', '@replay', '@goal-verify']);
const COMMAND_ENV_SCRUB = [
  'MADDU_SESSION_ID', 'MADDU_PARENT_SESSION_ID', 'MADDU_WORKER_ID', 'MADDU_SLICE_ID',
  'MADDU_SLICE_EVENT_ID', 'MADDU_LANE', 'MADDU_REPO_ROOT', 'MADDU_STATE_ROOT',
  'MADDU_TASK', 'MADDU_RUNTIME', 'MADDU_BRIDGE_URL', 'MADDU_PRICING_AUTHORITY', 'MADDU_MODEL_HINT',
  'CLAUDE_ENV_FILE',
];

function scrubKeys(env) {
  const want = new Set(ENV_CASE_INSENSITIVE ? COMMAND_ENV_SCRUB.map((k) => k.toUpperCase()) : COMMAND_ENV_SCRUB);
  return Object.keys(env).filter((k) => want.has(ENV_CASE_INSENSITIVE ? k.toUpperCase() : k));
}

export function resolveCommandEnvSync(repoRoot, rawEnv, purpose) {
  if (!COMMAND_PURPOSES.includes(purpose)) throw new Error(`unknown command purpose ${JSON.stringify(purpose)}`);
  const r = resolveWorkerEnvSync(repoRoot, rawEnv, purpose);
  const scrubbed = [];
  for (const k of scrubKeys(r.env)) { delete r.env[k]; scrubbed.push(k); }
  return { ...r, scrubbed };
}

// For a caller that has no trusted root at hand: the shipped default config,
// same scrub. Never the raw parent env.
export function defaultCommandEnv(rawEnv) {
  const r = filterEnvForWorker(rawEnv, defaultWorkerEnvConfig(), null);
  for (const k of scrubKeys(r.env)) delete r.env[k];
  return r.env;
}

export async function resolveCommandEnv(repoRoot, rawEnv, purpose) {
  return resolveCommandEnvSync(repoRoot, rawEnv, purpose);
}

// Convenience: add a key to a lane's allowlist.
export async function envAllow(repoRoot, varName, lane) {
  const cfg = await readWorkerEnvConfig(repoRoot);
  if (!lane) {
    // Global allow: add to default_allow.
    if (!cfg.default_allow.includes(varName)) cfg.default_allow.push(varName);
  } else {
    cfg.per_lane[lane] = cfg.per_lane[lane] || { allow: [] };
    if (!Array.isArray(cfg.per_lane[lane].allow)) cfg.per_lane[lane].allow = [];
    if (!cfg.per_lane[lane].allow.includes(varName)) cfg.per_lane[lane].allow.push(varName);
  }
  await writeWorkerEnvConfig(repoRoot, cfg);
  return cfg;
}

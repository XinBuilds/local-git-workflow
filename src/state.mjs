import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";

import { writeFileAtomic } from "./atomic-write.mjs";

const LOCK_DIR_NAME = "lock";
const STATE_FILE_NAME = "state.json";

// A lock older than this is treated as stale and may be reclaimed.
export const LOCK_STALE_MS = 10 * 60 * 1000;

// Resolves a runtime state directory as `<git-dir>/<dirName>/`.
// `git rev-parse --git-dir` is the single source of truth for the git dir,
// so the lock and state live inside `.git/` and never show up in git status.
export function resolveStateDir(repoRoot, dirName = "git-workflow") {
  const result = spawnSync(
    "git",
    ["-C", repoRoot, "rev-parse", "--git-dir"],
    { encoding: "utf8" },
  );
  const code = result.status === null ? 1 : result.status;
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (code !== 0) {
    const err = new Error(
      `git rev-parse --git-dir failed: ${stderr.trim() || `exit ${code}`}`,
    );
    err.code = "NOT_A_REPO";
    throw err;
  }
  const raw = stdout.trim();
  if (!raw) {
    throw new Error("git rev-parse --git-dir returned empty output");
  }
  const gitDir = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
  return path.join(gitDir, dirName);
}

// A policy configures `state_dir` relative to itself.
export function resolvePolicyStateDir(policy) {
  if (policy.stateDir) return policy.stateDir;
  const err = new Error("policy requires state_dir");
  err.code = "STATE_DIR_REQUIRED";
  throw err;
}

// Runs `fn` while holding the global mutex at `<stateDir>/lock`. The mutex is
// a directory created with `mkdirSync` (atomic on POSIX). A lock whose mtime
// is older than LOCK_STALE_MS is considered stale and reclaimed.
export function withGlobalLock(stateDir, fn) {
  mkdirSync(stateDir, { recursive: true });
  const lockDir = path.join(stateDir, LOCK_DIR_NAME);
  const staleBefore = Date.now() - LOCK_STALE_MS;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      let mtimeMs = Date.now();
      try {
        mtimeMs = statSync(lockDir).mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs < staleBefore) {
        rmSync(lockDir, { recursive: true, force: true });
        continue;
      }
      const held = new Error("sync global lock is held by another process");
      held.code = "LOCK_HELD";
      throw held;
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

// Reads the saved state, or returns undefined before any state was written.
export function readState(stateDir) {
  const statePath = path.join(stateDir, STATE_FILE_NAME);
  if (!existsSync(statePath)) return undefined;
  return JSON.parse(readFileSync(statePath, "utf8"));
}

export function writeState(stateDir, state, { fsOps = {} } = {}) {
  const ops = { mkdirSync, ...fsOps };
  ops.mkdirSync(stateDir, { recursive: true });
  writeFileAtomic(
    path.join(stateDir, STATE_FILE_NAME),
    JSON.stringify(state, null, 2) + "\n",
    { mode: 0o600, fsOps },
  );
}

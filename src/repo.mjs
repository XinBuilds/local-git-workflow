import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

import { matchesScope, allowsUntracked } from "./policy.mjs";

// Git status enum codes (XY in porcelain v1). We only need the first
// character to distinguish renames/copies from ordinary entries.
const RENAME_CODES = new Set(["R", "C"]);

const GIT_DIR_MARKERS = {
  merge: "MERGE_HEAD",
  cherryPick: "CHERRY_PICK_HEAD",
  revert: "REVERT_HEAD",
  rebaseMerge: "rebase-merge",
  rebaseApply: "rebase-apply",
};

function escapeRegExpChar(c) {
  if ("\\^$.*+?()[]{}|".includes(c)) {
    return "\\" + c;
  }
  return c;
}

// Branch glob: `*` stays within one path segment, `**` crosses segments,
// `?` matches a single non-slash character. Kept in line with policy.mjs.
function branchGlobToRegExp(pattern) {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += escapeRegExpChar(c);
    }
  }
  re += "$";
  return new RegExp(re);
}

function branchAllowed(branch, pushBranches) {
  if (!branch) return false;
  for (const pattern of pushBranches) {
    if (branchGlobToRegExp(pattern).test(branch)) return true;
  }
  return false;
}

// Runs `git -C <repoRoot> <args>`. Returns { code, stdout, stderr } and
// never throws, so callers decide how to interpret a non-zero exit.
export function git(repoRoot, args, opts = {}) {
  const result = spawnSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    ...opts,
  });
  return {
    code: result.status === null ? 1 : result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function gitDir(repoRoot) {
  const { code, stdout } = git(repoRoot, ["rev-parse", "--git-dir"]);
  if (code !== 0) return undefined;
  const raw = stdout.trim();
  if (!raw) return undefined;
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
}

function currentBranch(repoRoot) {
  const { code, stdout } = git(repoRoot, ["branch", "--show-current"]);
  if (code !== 0) return undefined;
  const branch = stdout.trim();
  return branch === "" ? undefined : branch;
}

// Parses `git status --porcelain=v1 -z --untracked-files=all`.
// With -z, an ordinary entry is `XY path\0`; a rename/copy entry is
// `XY to\0from\0` (the destination path first, source path second).
function parseStatusZ(stdout) {
  const changes = [];
  if (!stdout) return changes;
  const entries = stdout.split("\0");
  let i = 0;
  while (i < entries.length) {
    const entry = entries[i];
    if (entry === "" || entry.length < 4) {
      i += 1;
      continue;
    }
    const x = entry[0];
    const y = entry[1];
    const change = {
      status: x + y,
      path: entry.slice(3),
      untracked: x === "?" && y === "?",
      origPath: undefined,
    };
    if (RENAME_CODES.has(x)) {
      const orig = entries[i + 1];
      change.origPath = orig ? orig : undefined;
      i += 2;
    } else {
      i += 1;
    }
    changes.push(change);
  }
  return changes;
}

// Lists working-tree changes relative to the repo root. A rename/copy keeps
// both the destination (`path`) and the source (`origPath`) so downstream
// staging can record the move as a whole.
export function listChanges(repoRoot, { readOnly = false } = {}) {
  const args = [
    ...(readOnly ? ["--no-optional-locks"] : []),
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ];
  const opts = readOnly ? { env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } } : {};
  const { code, stdout, stderr } = git(repoRoot, args, opts);
  if (code !== 0) {
    const err = new Error(`git status failed: ${stderr.trim() || `exit ${code}`}`);
    err.code = "GIT_STATUS_FAILED";
    throw err;
  }
  return parseStatusZ(stdout);
}

// Splits a change list against a compiled ScopePlan. Tracked paths enter
// `tracked` only when `matchesScope` accepts them (exclude wins). Untracked
// paths enter `untracked` only when `allow_untracked` accepts them and no
// exclude pattern rejects them; everything else increments `excluded`.
export function selectScopeChanges(changes, plan) {
  const tracked = [];
  const untracked = [];
  let excluded = 0;
  for (const change of changes) {
    if (change.untracked) {
      if (allowsUntracked(plan, change.path) && !plan.exclude.some((re) => re.test(change.path))) {
        untracked.push(change.path);
      } else {
        excluded += 1;
      }
      continue;
    }
    const paths = change.origPath ? [change.path, change.origPath] : [change.path];
    const scoped = paths.filter((p) => matchesScope(plan, p));
    if (scoped.length === 0) {
      excluded += 1;
    } else {
      tracked.push(...scoped);
    }
  }
  return { tracked, untracked, excluded };
}

function lockResult(reason) {
  return { ok: false, code: "ACTIVE_LOCK", reason };
}

// Readiness checks, in order: repo git-dir, index.lock, caller-supplied
// coordination locks, merge/rebase/cherry-pick state, clean staged index,
// allowed branch. Adapters inject host-specific locks via `extraLocks`.
export function inspectReady({ repoRoot, plan, extraLocks = [] }) {
  const gitdir = gitDir(repoRoot);
  if (!gitdir) {
    return { ok: false, code: "NOT_A_REPO", reason: "not a git repository" };
  }

  if (existsSync(path.join(gitdir, "index.lock"))) {
    return lockResult(".git/index.lock exists");
  }

  for (const lockPath of extraLocks) {
    if (existsSync(lockPath)) {
      return lockResult(`${lockPath} exists`);
    }
  }

  if (
    existsSync(path.join(gitdir, GIT_DIR_MARKERS.merge)) ||
    existsSync(path.join(gitdir, GIT_DIR_MARKERS.cherryPick)) ||
    existsSync(path.join(gitdir, GIT_DIR_MARKERS.revert)) ||
    existsSync(path.join(gitdir, GIT_DIR_MARKERS.rebaseMerge)) ||
    existsSync(path.join(gitdir, GIT_DIR_MARKERS.rebaseApply))
  ) {
    return { ok: false, code: "GIT_OPERATION_IN_PROGRESS", reason: "git operation in progress" };
  }

  const staged = git(repoRoot, ["diff", "--cached", "--name-only"]);
  if (staged.code !== 0) {
    return { ok: false, code: "GIT_STATUS_FAILED", reason: staged.stderr.trim() || "git diff failed" };
  }
  if (staged.stdout.trim() !== "") {
    return { ok: false, code: "INDEX_NOT_CLEAN", reason: "staged index is not clean" };
  }

  const branch = currentBranch(repoRoot);
  const allowedBranches = plan.commitBranches ?? plan.pushBranches;
  if (!branchAllowed(branch, allowedBranches)) {
    return {
      ok: false,
      code: "BRANCH_NOT_ALLOWED",
      reason: `branch ${branch ?? "(detached)"} is not allowed by policy`,
      branch,
    };
  }

  return { ok: true, code: "READY", branch };
}

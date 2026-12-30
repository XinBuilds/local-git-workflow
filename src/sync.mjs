import { spawnSync } from "node:child_process";

import { compileBundle, compileScope, loadPolicy } from "./policy.mjs";
import { git, inspectReady, listChanges, selectScopeChanges } from "./repo.mjs";
import { prepareOwnedCommit, verifyOwnedStaged } from "./manifest.mjs";
import { resolvePolicyStateDir, withGlobalLock, writeState } from "./state.mjs";

// Runs a single gate command (`command` is an argv array) with the given
// working directory. Never throws; the caller inspects `code`.
export function runGate(command, cwd) {
  if (!Array.isArray(command) || command.length === 0) {
    return { code: -1, stdout: "", stderr: "gate command is empty" };
  }
  const result = spawnSync(command[0], command.slice(1), { cwd, encoding: "utf8" });
  const stderr = result.error
    ? `${result.error.message}\n${result.stderr ?? ""}`
    : (result.stderr ?? "");
  return {
    code: result.status === null ? 1 : result.status,
    stdout: result.stdout ?? "",
    stderr,
  };
}

// Parses `git diff --cached --name-status -z`. A rename/copy record is
// `R100\0old\0new\0`; every other record is `X\0path\0`. Both sides of a
// rename are returned so the staged set can be compared to the selected set.
function parseNameStatusZ(stdout) {
  const paths = [];
  if (!stdout) return paths;
  const entries = stdout.split("\0");
  let i = 0;
  while (i < entries.length) {
    const field = entries[i];
    if (field === "") {
      i += 1;
      continue;
    }
    if (field.startsWith("R") || field.startsWith("C")) {
      const oldPath = entries[i + 1];
      const newPath = entries[i + 2];
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
      i += 3;
    } else {
      const p = entries[i + 1];
      if (p) paths.push(p);
      i += 2;
    }
  }
  return paths;
}

// Restores only index paths that both belong to this controller's candidate
// set and are currently staged. This makes partial `git add` failures safe to
// undo without touching the user's pre-existing index entries.
function restoreOwnedStagedPaths(repoRoot, candidates) {
  const allowed = new Set(candidates);
  const staged = git(repoRoot, ["diff", "--cached", "--name-status", "-z"]);
  if (staged.code !== 0) return false;
  const paths = [...new Set(parseNameStatusZ(staged.stdout).filter((p) => allowed.has(p)))];
  if (paths.length === 0) return true;
  return git(repoRoot, ["restore", "--staged", "--", ...paths]).code === 0;
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

function blocked(reason, warnings = []) {
  return { status: "blocked", reason, warnings };
}

function blockedOwned(result) {
  return {
    status: "blocked",
    reason: result.reason,
    warnings: result.warnings ?? [],
    ...(result.path ? { path: result.path } : {}),
  };
}

function escapeRegExpChar(c) {
  if ("\\^$.*+?()[]{}|".includes(c)) {
    return "\\" + c;
  }
  return c;
}

// Branch glob, kept in line with repo.mjs: `*` stays within one path segment,
// `**` crosses segments, `?` matches a single non-slash character.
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
  return pushBranches.some((pattern) => branchGlobToRegExp(pattern).test(branch));
}

function currentBranch(repoRoot) {
  const { code, stdout } = git(repoRoot, ["branch", "--show-current"]);
  if (code !== 0) return undefined;
  const branch = stdout.trim();
  return branch === "" ? undefined : branch;
}

// Commits exactly the paths selected for one scope, after running the
// policy-declared external project gates and existing git hooks.
export function commitScoped({
  policyPath,
  repo,
  scope,
  project,
  stateDir,
  extraLocks,
  ownedManifest,
  commitPrefix = "git-workflow",
} = {}) {
  const policy = loadPolicy(policyPath, { defaultStateDir: stateDir });
  const plan = compileScope(policy, { repo, scope, project });
  const repoRoot = plan.root;
  const resolvedStateDir = stateDir ?? resolvePolicyStateDir(policy);

  try {
    return withGlobalLock(resolvedStateDir, () => {
      const warnings = [];

      const ready = inspectReady({ repoRoot, plan, extraLocks });
      if (!ready.ok) {
        return blocked(ready.code, warnings);
      }

      let ownedSelection = null;
      let scopeSelection = null;
      if (ownedManifest) {
        const prepared = prepareOwnedCommit({ repoRoot, plan, manifestPath: ownedManifest });
        if (!prepared.ok) return blockedOwned(prepared);
        ownedSelection = prepared;
      } else {
        scopeSelection = selectScopeChanges(listChanges(repoRoot), plan);
      }

      if (plan.gateRequired) {
        if (plan.gates.length === 0) {
          return blocked("GATE_NOT_CONFIGURED", warnings);
        }
        for (const command of plan.gates) {
          const result = runGate(command, plan.gateCwd);
          if (result.code !== 0) {
            warnings.push(`gate failed: ${command.join(" ")}`);
            return blocked("GATE_FAILED", warnings);
          }
        }
      }

      let candidates;
      if (ownedManifest) {
        const prepared = prepareOwnedCommit({ repoRoot, plan, manifestPath: ownedManifest });
        if (!prepared.ok) return blockedOwned(prepared);
        ownedSelection = prepared;
        candidates = prepared.candidates;
      } else {
        candidates = [...scopeSelection.tracked, ...scopeSelection.untracked];
      }

      if (candidates.length === 0) {
        return { status: "no_changes", paths: [], warnings };
      }

      const add = git(repoRoot, ["add", "--", ...candidates]);
      if (add.code !== 0) {
        if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
          warnings.push("failed to restore partially staged paths");
        }
        return blocked("STAGE_FAILED", warnings);
      }

      const staged = git(repoRoot, ["diff", "--cached", "--name-status", "-z"]);
      if (staged.code !== 0) {
        if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
          warnings.push("failed to restore staged paths");
        }
        return blocked("GIT_STATUS_FAILED", warnings);
      }
      if (!setsEqual(new Set(parseNameStatusZ(staged.stdout)), new Set(candidates))) {
        if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
          warnings.push("failed to restore staged paths");
        }
        return blocked("STAGE_MISMATCH", warnings);
      }

      if (ownedSelection) {
        const verified = verifyOwnedStaged({
          repoRoot,
          manifest: ownedSelection.manifest,
          paths: candidates,
        });
        if (!verified.ok) {
          if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
            warnings.push("failed to restore staged paths");
          }
          return blockedOwned(verified);
        }
      }

      const message = `${commitPrefix}: ${repo} ${scope}`;
      const commit = git(repoRoot, ["commit", "-m", message]);
      if (commit.code !== 0) {
        if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
          warnings.push("failed to restore staged paths");
        }
        warnings.push(`commit failed: ${commit.stderr.trim() || `exit ${commit.code}`}`);
        return { status: "commit_failed", reason: "COMMIT_FAILED", warnings };
      }

      const shaResult = git(repoRoot, ["rev-parse", "--short", "HEAD"]);
      const shortSha = shaResult.code === 0 ? shaResult.stdout.trim() : undefined;

      writeState(resolvedStateDir, {
        repo,
        scope,
        project: plan.project,
        commit: shortSha,
        committedAt: new Date().toISOString(),
        branch: ready.branch,
        ...(ownedSelection
          ? {
            sessionId: ownedSelection.manifest.sessionId,
            ownedPaths: candidates,
          }
          : {}),
      });

      return { status: "committed", commit: shortSha, paths: candidates, warnings };
    });
  } catch (err) {
    if (err && err.code === "LOCK_HELD") {
      return { status: "blocked", reason: "LOCKED", warnings: [] };
    }
    throw err;
  }
}

// Commits one explicit bundle of scopes as a single Git commit. Every
// component gate runs before anything is staged; an owned manifest must map
// each path to exactly one component scope.
export function commitBundle({
  policyPath,
  bundle,
  stateDir,
  extraLocks,
  ownedManifest,
  commitPrefix = "git-workflow",
} = {}) {
  const policy = loadPolicy(policyPath, { defaultStateDir: stateDir });
  const compiled = compileBundle(policy, { bundle });
  const repoRoot = compiled.root;
  const resolvedStateDir = stateDir ?? resolvePolicyStateDir(policy);

  try {
    return withGlobalLock(resolvedStateDir, () => {
      const warnings = [];
      for (const plan of compiled.plans) {
        const ready = inspectReady({ repoRoot, plan, extraLocks });
        if (!ready.ok) return blocked(ready.code, warnings);
      }

      let ownedSelection = null;
      let candidates;
      if (ownedManifest) {
        const prepared = prepareOwnedCommit({
          repoRoot,
          plans: compiled.plans,
          manifestPath: ownedManifest,
        });
        if (!prepared.ok) return blockedOwned(prepared);
        ownedSelection = prepared;
        candidates = prepared.candidates;
      } else {
        const changes = listChanges(repoRoot);
        const ownerByPath = new Map();
        const selected = [];
        for (const plan of compiled.plans) {
          const scopeSelection = selectScopeChanges(changes, plan);
          for (const relPath of [...scopeSelection.tracked, ...scopeSelection.untracked]) {
            const previous = ownerByPath.get(relPath);
            if (previous) {
              return blocked(
                "BUNDLE_SCOPE_OVERLAP",
                [`bundle ${bundle} scopes overlap on ${relPath}: ${previous}, ${plan.scopeKey}`],
              );
            }
            ownerByPath.set(relPath, plan.scopeKey);
            selected.push(relPath);
          }
        }
        candidates = selected.sort();
      }

      for (const plan of compiled.plans) {
        if (!plan.gateRequired) continue;
        if (plan.gates.length === 0) {
          return blocked("GATE_NOT_CONFIGURED", [`scope ${plan.scopeKey} has no configured gate`]);
        }
        for (const command of plan.gates) {
          const result = runGate(command, plan.gateCwd);
          if (result.code !== 0) {
            warnings.push(`gate failed for ${plan.scopeKey}: ${command.join(" ")}`);
            return blocked("GATE_FAILED", warnings);
          }
        }
      }

      if (ownedSelection) {
        const prepared = prepareOwnedCommit({
          repoRoot,
          plans: compiled.plans,
          manifestPath: ownedManifest,
        });
        if (!prepared.ok) return blockedOwned(prepared);
        ownedSelection = prepared;
        candidates = prepared.candidates;
      }

      if (candidates.length === 0) {
        return { status: "no_changes", bundle, paths: [], warnings };
      }

      const add = git(repoRoot, ["add", "--", ...candidates]);
      if (add.code !== 0) {
        if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
          warnings.push("failed to restore partially staged paths");
        }
        return blocked("STAGE_FAILED", warnings);
      }

      const staged = git(repoRoot, ["diff", "--cached", "--name-status", "-z"]);
      if (staged.code !== 0) {
        if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
          warnings.push("failed to restore staged paths");
        }
        return blocked("GIT_STATUS_FAILED", warnings);
      }
      if (!setsEqual(new Set(parseNameStatusZ(staged.stdout)), new Set(candidates))) {
        if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
          warnings.push("failed to restore staged paths");
        }
        return blocked("STAGE_MISMATCH", warnings);
      }
      if (ownedSelection) {
        const verified = verifyOwnedStaged({
          repoRoot,
          manifest: ownedSelection.manifest,
          paths: candidates,
        });
        if (!verified.ok) {
          if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
            warnings.push("failed to restore staged paths");
          }
          return blockedOwned(verified);
        }
      }

      const message = `${commitPrefix}: ${compiled.repo} bundle ${bundle}`;
      const commit = git(repoRoot, ["commit", "-m", message]);
      if (commit.code !== 0) {
        if (!restoreOwnedStagedPaths(repoRoot, candidates)) {
          warnings.push("failed to restore staged paths");
        }
        warnings.push(`commit failed: ${commit.stderr.trim() || `exit ${commit.code}`}`);
        return { status: "commit_failed", reason: "COMMIT_FAILED", warnings };
      }
      const shortSha = git(repoRoot, ["rev-parse", "--short", "HEAD"]).stdout.trim();
      writeState(resolvedStateDir, {
        repo: compiled.repo,
        bundle,
        scopes: compiled.plans.map((plan) => plan.scopeKey),
        commit: shortSha,
        committedAt: new Date().toISOString(),
        ...(ownedSelection
          ? { sessionId: ownedSelection.manifest.sessionId, ownedPaths: candidates }
          : {}),
      });
      return {
        status: "committed",
        repo: compiled.repo,
        bundle,
        scopes: compiled.plans.map((plan) => plan.scopeKey),
        commit: shortSha,
        paths: candidates,
        warnings,
      };
    });
  } catch (err) {
    if (err && err.code === "LOCK_HELD") {
      return { status: "blocked", reason: "LOCKED", warnings: [] };
    }
    throw err;
  }
}

// Pushes the current branch to its configured remote only when the branch is
// allowed, the remote is reachable, and the remote branch is an ancestor of
// HEAD (a fast-forward). Never merges, rebases, or force-pushes: a remote that
// is ahead or diverged returns `blocked_remote` and keeps the local commit.
export function pushRepo({ policyPath, repo, stateDir } = {}) {
  const policy = loadPolicy(policyPath, { defaultStateDir: stateDir });
  const repoConf = Object.hasOwn(policy.repos, repo) ? policy.repos[repo] : undefined;
  if (!repoConf) {
    const err = new Error(`unknown repo: ${repo}`);
    err.code = "POLICY_INVALID";
    throw err;
  }
  const repoRoot = repoConf.root;
  const remote = repoConf.remote;
  const pushBranches = repoConf.pushBranches;
  const resolvedStateDir = stateDir ?? resolvePolicyStateDir(policy);

  const branch = currentBranch(repoRoot);
  if (!branchAllowed(branch, pushBranches)) {
    return {
      status: "blocked_branch",
      reason: `branch ${branch ?? "(detached)"} is not allowed by push_branches`,
    };
  }

  const fetch = git(repoRoot, ["fetch", remote, branch]);
  if (fetch.code !== 0) {
    // `git fetch <remote> <branch>` fails both when the upstream branch is
    // missing and when the remote is unreachable. Disambiguate with
    // `ls-remote --exit-code` (exit 2 == no matching ref) so a missing
    // upstream is reported as a remote block, not a network failure.
    const ls = git(repoRoot, ["ls-remote", "--exit-code", "--heads", remote, branch]);
    if (ls.code === 2) {
      return {
        status: "blocked_remote",
        reason: `remote branch ${remote}/${branch} does not exist`,
      };
    }
    return {
      status: "blocked_network",
      reason: (fetch.stderr || fetch.stdout).trim() || `git fetch ${remote} ${branch} failed`,
    };
  }

  const remoteRef = `${remote}/${branch}`;
  const remoteSha = git(repoRoot, ["rev-parse", "--verify", `${remoteRef}^{commit}`]);
  if (remoteSha.code !== 0) {
    return { status: "blocked_remote", reason: `cannot read ${remoteRef}` };
  }
  const headSha = git(repoRoot, ["rev-parse", "HEAD"]);
  if (headSha.code !== 0) {
    return { status: "blocked_remote", reason: "cannot resolve HEAD" };
  }

  const remoteCommit = remoteSha.stdout.trim();
  const headCommit = headSha.stdout.trim();

  if (remoteCommit === headCommit) {
    return { status: "up_to_date" };
  }

  const ancestor = git(repoRoot, ["merge-base", "--is-ancestor", remoteRef, "HEAD"]);
  if (ancestor.code !== 0) {
    return {
      status: "blocked_remote",
      reason: `remote ${remoteRef} is ahead of or diverged from HEAD`,
    };
  }

  const push = git(repoRoot, ["push", remote, `HEAD:${branch}`]);
  if (push.code !== 0) {
    return {
      status: "blocked_remote",
      reason: (push.stderr || push.stdout).trim() || `git push ${remote} failed`,
    };
  }

  writeState(resolvedStateDir, {
    repo,
    pushed: true,
    branch,
    remote,
    commit: headCommit,
    pushedAt: new Date().toISOString(),
  });

  return { status: "pushed", commit: headCommit };
}

// Receives commits produced elsewhere (for example by mobile Obsidian Git)
// into the current branch. By default it fast-forwards only. With an explicit
// `merge: true` it may create a merge commit when the histories diverged; it
// never rebases or rewrites history, and it refuses when an incoming path
// would collide with any local staged, unstaged, or untracked work. A merge
// that produces conflicts is aborted and reported as `blocked_conflict`.
export function receiveRepo({ policyPath, repo, stateDir, extraLocks = [], merge = false } = {}) {
  const policy = loadPolicy(policyPath, { defaultStateDir: stateDir });
  const repoConf = Object.hasOwn(policy.repos, repo) ? policy.repos[repo] : undefined;
  if (!repoConf) {
    const err = new Error(`unknown repo: ${repo}`);
    err.code = "POLICY_INVALID";
    throw err;
  }
  const repoRoot = repoConf.root;
  const remote = repoConf.remote;
  const resolvedStateDir = stateDir ?? resolvePolicyStateDir(policy);

  return withGlobalLock(resolvedStateDir, () => {
    const ready = inspectReady({
      repoRoot,
      plan: { pushBranches: repoConf.pushBranches },
      extraLocks,
    });
    if (!ready.ok) {
      return { status: "blocked", reason: ready.code };
    }
    const branch = ready.branch;

    const fetch = git(repoRoot, ["fetch", remote, branch]);
    if (fetch.code !== 0) {
      const ls = git(repoRoot, ["ls-remote", "--exit-code", "--heads", remote, branch]);
      if (ls.code === 2) {
        return {
          status: "blocked_remote",
          reason: `remote branch ${remote}/${branch} does not exist`,
        };
      }
      return {
        status: "blocked_network",
        reason: (fetch.stderr || fetch.stdout).trim() || `git fetch ${remote} ${branch} failed`,
      };
    }

    const remoteRef = `${remote}/${branch}`;
    const remoteSha = git(repoRoot, ["rev-parse", "--verify", `${remoteRef}^{commit}`]);
    if (remoteSha.code !== 0) {
      return { status: "blocked_remote", reason: `cannot read ${remoteRef}` };
    }
    const headSha = git(repoRoot, ["rev-parse", "HEAD"]);
    if (headSha.code !== 0) {
      return { status: "blocked_remote", reason: "cannot resolve HEAD" };
    }
    const remoteCommit = remoteSha.stdout.trim();
    const headCommit = headSha.stdout.trim();
    if (remoteCommit === headCommit) {
      return { status: "up_to_date" };
    }

    const fastForwardable = git(repoRoot, ["merge-base", "--is-ancestor", "HEAD", remoteRef]);
    if (fastForwardable.code !== 0) {
      if (!merge) {
        return {
          status: "blocked_remote",
          reason: `remote ${remoteRef} diverged from HEAD`,
        };
      }

      // Explicit merge mode: local is ahead or the histories diverged. When
      // the remote is already an ancestor of HEAD there is nothing to bring
      // in, so report up_to_date without creating an empty merge commit.
      const remoteIsAncestor = git(repoRoot, ["merge-base", "--is-ancestor", remoteRef, "HEAD"]);
      if (remoteIsAncestor.code === 0) {
        return { status: "up_to_date" };
      }

      const base = git(repoRoot, ["merge-base", "HEAD", remoteRef]);
      const mergeBase = base.code === 0 ? base.stdout.trim().split("\n")[0].trim() : "";
      if (!mergeBase) {
        return {
          status: "blocked_remote",
          reason: `cannot find merge base between HEAD and ${remoteRef}`,
        };
      }

      // Paths changed on the remote side since the merge base. The same
      // overlap rule as the fast-forward path applies: incoming paths must
      // not collide with local staged, unstaged, or untracked work.
      const incoming = git(repoRoot, ["diff", "--name-only", "-z", mergeBase, remoteRef]);
      if (incoming.code !== 0) {
        return { status: "blocked_remote", reason: "cannot inspect incoming paths" };
      }
      const incomingPaths = incoming.stdout.split("\0").filter(Boolean);
      const localPaths = new Set();
      for (const change of listChanges(repoRoot)) {
        localPaths.add(change.path);
        if (change.origPath) localPaths.add(change.origPath);
      }
      const collisions = incomingPaths.filter((path) => localPaths.has(path));
      if (collisions.length > 0) {
        return {
          status: "blocked_local_changes",
          reason: "incoming paths overlap local uncommitted work",
          paths: collisions,
        };
      }

      // Create one ordinary merge commit. Git itself signals content
      // conflicts by exiting non-zero; we abort any merge left in progress,
      // restore the pre-merge state, and report the conflicting paths.
      const mergeResult = git(repoRoot, ["merge", "--no-ff", "--no-edit", remoteRef]);
      if (mergeResult.code !== 0) {
        const conflictList = git(repoRoot, ["diff", "--name-only", "--diff-filter=U", "-z"]);
        const conflictPaths = conflictList.code === 0
          ? conflictList.stdout.split("\0").filter(Boolean)
          : [];
        const inProgress = git(repoRoot, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
        if (inProgress.code === 0) {
          const abort = git(repoRoot, ["merge", "--abort"]);
          if (abort.code !== 0) {
            return {
              status: "blocked_conflict",
              reason: "merge produced conflicts and automatic abort failed; resolve the merge manually",
              paths: conflictPaths,
            };
          }
        }
        if (conflictPaths.length > 0) {
          return {
            status: "blocked_conflict",
            reason: `merge produced conflicts; aborted: ${conflictPaths.join(", ")}`,
            paths: conflictPaths,
          };
        }
        return {
          status: "blocked",
          reason: `merge failed; aborted: ${(mergeResult.stderr || mergeResult.stdout).trim() || `git merge exit ${mergeResult.code}`}`,
        };
      }

      const mergedHead = git(repoRoot, ["rev-parse", "HEAD"]);
      if (mergedHead.code !== 0) {
        return { status: "blocked", reason: "cannot resolve HEAD after merge" };
      }
      const mergeCommit = mergedHead.stdout.trim();
      writeState(resolvedStateDir, {
        repo,
        merged: true,
        branch,
        remote,
        commit: mergeCommit,
        mergedRemote: remoteCommit,
        previous: headCommit,
        mergedAt: new Date().toISOString(),
      });
      return {
        status: "merged",
        commit: mergeCommit,
        previous: headCommit,
        remoteCommit,
      };
    }

    const incoming = git(repoRoot, ["diff", "--name-only", "-z", "HEAD", remoteRef]);
    if (incoming.code !== 0) {
      return { status: "blocked_remote", reason: "cannot inspect incoming paths" };
    }
    const incomingPaths = incoming.stdout.split("\0").filter(Boolean);
    const localPaths = new Set();
    for (const change of listChanges(repoRoot)) {
      localPaths.add(change.path);
      if (change.origPath) localPaths.add(change.origPath);
    }
    const collisions = incomingPaths.filter((path) => localPaths.has(path));
    if (collisions.length > 0) {
      return {
        status: "blocked_local_changes",
        reason: "incoming paths overlap local uncommitted work",
        paths: collisions,
      };
    }

    const ffMerge = git(repoRoot, ["merge", "--ff-only", "--no-edit", remoteRef]);
    if (ffMerge.code !== 0) {
      return {
        status: "blocked_local_changes",
        reason: (ffMerge.stderr || ffMerge.stdout).trim() || "fast-forward receive failed",
      };
    }

    writeState(resolvedStateDir, {
      repo,
      received: true,
      branch,
      remote,
      commit: remoteCommit,
      receivedAt: new Date().toISOString(),
    });
    return { status: "received", commit: remoteCommit, previous: headCommit };
  });
}

// Commits one scope, then (optionally) pushes. A `--push` request runs even
// when the commit phase found no changes, so an existing unpushed local
// commit is still eligible; only a hard commit-phase block suppresses it.
export function syncRepo({
  policyPath,
  repo,
  scope,
  project,
  push = false,
  stateDir,
  extraLocks,
  ownedManifest,
  commitPrefix,
} = {}) {
  const commitResult = commitScoped({
    policyPath,
    repo,
    scope,
    project,
    stateDir,
    extraLocks,
    ownedManifest,
    commitPrefix,
  });

  if (!push) {
    return commitResult;
  }

  if (commitResult.status === "blocked" || commitResult.status === "commit_failed") {
    return commitResult;
  }

  const pushResult = pushRepo({ policyPath, repo, stateDir });
  return { ...commitResult, ...pushResult, commitResult };
}

import { compileScope, loadPolicy, matchesScope } from "./policy.mjs";
import { git, inspectReady, listChanges, selectScopeChanges } from "./repo.mjs";
import { prepareOwnedCommit } from "./manifest.mjs";

function addBlocking(blocking, code, message, relPath) {
  blocking.push({
    code,
    message,
    ...(relPath ? { path: relPath } : {}),
  });
}

function addDeferred(groups, reason, relPath) {
  if (!relPath) return;
  if (!groups.has(reason)) groups.set(reason, new Set());
  groups.get(reason).add(relPath);
}

function finishDeferred(repo, groups) {
  return [...groups.entries()]
    .map(([reason, paths]) => ({ repo, paths: [...paths].sort(), reason }))
    .sort((a, b) => a.reason.localeCompare(b.reason));
}

// Read-only preview of one sync scope. It reads policy, Git state, existing
// owned-manifest facts and current dirty paths, but never runs gates, takes
// locks, writes state, stages files, commits, pushes or fetches.
export function planSync({
  policyPath,
  policy: providedPolicy,
  repo,
  scope,
  project,
  stateDir,
  extraLocks = [],
  ownedManifest,
} = {}) {
  const policy = providedPolicy ?? loadPolicy(policyPath, { defaultStateDir: stateDir });
  const plan = compileScope(policy, { repo, scope, project });
  const repoRoot = plan.root;
  const blocking = [];

  const ready = inspectReady({ repoRoot, plan, extraLocks });
  if (!ready.ok) addBlocking(blocking, ready.code, ready.reason);

  let branch = ready.branch;
  if (!branch) {
    const branchResult = git(repoRoot, ["branch", "--show-current"]);
    if (branchResult.code === 0) branch = branchResult.stdout.trim() || undefined;
  }
  const headResult = git(repoRoot, ["rev-parse", "HEAD"]);
  const head = headResult.code === 0 ? headResult.stdout.trim() : undefined;

  let changes = [];
  if (ready.code !== "NOT_A_REPO") {
    try {
      changes = listChanges(repoRoot, { readOnly: true });
    } catch (err) {
      addBlocking(blocking, "GIT_STATUS_FAILED", err.message);
    }
  }
  const allDirtyPaths = new Set();
  const untracked = [];
  for (const change of changes) {
    allDirtyPaths.add(change.path);
    if (change.origPath) allDirtyPaths.add(change.origPath);
    if (change.untracked) untracked.push(change.path);
  }
  untracked.sort();

  let candidates = [];
  const deferredGroups = new Map();
  if (ownedManifest && ready.code !== "NOT_A_REPO") {
    const prepared = prepareOwnedCommit({
      repoRoot,
      plan,
      manifestPath: ownedManifest,
      readOnly: true,
    });
    if (!prepared.ok) {
      addBlocking(blocking, prepared.reason, prepared.warnings?.[0] || prepared.reason, prepared.path);
      for (const relPath of allDirtyPaths) addDeferred(deferredGroups, "MANIFEST_BLOCKED", relPath);
    } else {
      candidates = [...prepared.candidates].sort();
      const selected = new Set(candidates);
      for (const relPath of allDirtyPaths) {
        if (selected.has(relPath)) continue;
        addDeferred(
          deferredGroups,
          matchesScope(plan, relPath) ? "NOT_IN_OWNED_MANIFEST" : "OUT_OF_SCOPE",
          relPath,
        );
      }
    }
  } else if (ready.code !== "NOT_A_REPO") {
    const selection = selectScopeChanges(changes, plan);
    const selected = new Set([...selection.tracked, ...selection.untracked]);
    candidates = [...selected].sort();
    for (const relPath of allDirtyPaths) {
      if (selected.has(relPath)) continue;
      const reason = !matchesScope(plan, relPath)
        ? "OUT_OF_SCOPE"
        : "UNTRACKED_NOT_ALLOWED";
      addDeferred(deferredGroups, reason, relPath);
    }
  }

  const deferred = finishDeferred(repo, deferredGroups);
  return {
    exitCode: blocking.length ? 1 : 0,
    command: "sync",
    status: "planned",
    scope,
    committed: [],
    deferred,
    blocking,
    plan: {
      targetScopes: [plan.scopeKey],
      repo,
      scope,
      project: plan.project,
      branch,
      head,
      candidates,
      untracked,
      deferred,
      blocking,
    },
  };
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { loadPolicy, compileScope } from "../src/policy.mjs";
import { git, listChanges, selectScopeChanges, inspectReady } from "../src/repo.mjs";

function canonicalPath(value) {
  let resolved = realpathSync.native(value);
  if (process.platform === "win32") {
    resolved = resolved.startsWith("\\\\?\\UNC\\")
      ? `\\\\${resolved.slice(8)}`
      : resolved.replace(/^\\\\\?\\/, "");
    resolved = resolved.toLowerCase();
  }
  return resolved;
}

function gitRun(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function initRepo(dir, branch) {
  mkdirSync(dir, { recursive: true });
  gitRun(dir, ["init", "-q", "-b", branch]);
  gitRun(dir, ["config", "user.email", "test@example.com"]);
  gitRun(dir, ["config", "user.name", "test"]);
}

function writeAndCommit(dir, relPath, content = "content") {
  const abs = join(dir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  gitRun(dir, ["add", relPath]);
  gitRun(dir, ["commit", "-q", "-m", `add ${relPath}`]);
}

const POLICY_OBJ = {
  schema_version: 2,
  state_dir: "../.git/primary-sync",
  repos: {
    primary: { root: "..", remote: "origin", push_branches: ["main"] },
    external: { root: "../../external-repo", remote: "origin", push_branches: ["codex/*"] },
  },
  scopes: {
    "primary-content": {
      repo: "primary",
      include: ["00-inbox/**", "10-journal/**", "20-sources/**", "30-wiki/**"],
      exclude: [],
    },
    "external-project": {
      repo: "external",
      include: ["projects/{project}/**"],
      exclude: ["projects/{project}/**/out/**"],
      allow_untracked: ["projects/{project}/**/*.log"],
    },
  },
  gates: {},
};

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "vs-repo-"));
  const primaryRoot = join(dir, "primary-repo");
  const externalRoot = join(dir, "external-repo");
  initRepo(primaryRoot, "main");
  initRepo(externalRoot, "codex/primary-sync-b-lite");
  writeAndCommit(primaryRoot, "README.md", "# primary");
  writeAndCommit(externalRoot, "README.md", "# external");

  const policyDir = join(primaryRoot, "90-system");
  mkdirSync(policyDir, { recursive: true });
  const policyPath = join(policyDir, "primary-sync-policy.json");
  writeFileSync(policyPath, JSON.stringify(POLICY_OBJ, null, 2));

  const policy = loadPolicy(policyPath);
  const externalPlan = compileScope(policy, {
    repo: "external",
    scope: "project",
    project: "demo-app",
  });
  const primaryPlan = compileScope(policy, { repo: "primary", scope: "content" });
  return { primaryRoot, externalRoot, policy, externalPlan, primaryPlan };
}

function inspectExternal(fx, extraLocks = []) {
  return inspectReady({
    repoRoot: fx.externalRoot,
    plan: fx.externalPlan,
    extraLocks,
  });
}

test("git() returns code/stdout/stderr without throwing", () => {
  const fx = makeFixture();
  const result = git(fx.externalRoot, ["rev-parse", "--show-toplevel"]);
  assert.equal(result.code, 0);
  assert.equal(canonicalPath(result.stdout.trim()), canonicalPath(fx.externalRoot));
  const failing = git(fx.externalRoot, ["status", "--definitely-not-a-flag"]);
  assert.notEqual(failing.code, 0);
  assert.notEqual(failing.stderr, "");
});

test("selectScopeChanges keeps only scoped tracked changes and excludes out media", () => {
  const { externalPlan } = makeFixture();
  const changes = [
    { status: " M", path: "projects/demo-app/runtime/a.mjs", untracked: false },
    { status: "??", path: "projects/demo-app/runtime/out/a.mp4", untracked: true },
    { status: "??", path: "projects/other/new.mjs", untracked: true },
  ];
  const selected = selectScopeChanges(changes, externalPlan);
  assert.deepEqual(selected.tracked, ["projects/demo-app/runtime/a.mjs"]);
  assert.deepEqual(selected.untracked, []);
  assert.equal(selected.excluded, 2);
});

test("selectScopeChanges admits allowed untracked files and exclude wins", () => {
  const { externalPlan } = makeFixture();
  const changes = [
    { status: "??", path: "projects/demo-app/notes.log", untracked: true },
    { status: "??", path: "projects/demo-app/out/notes.log", untracked: true },
  ];
  const selected = selectScopeChanges(changes, externalPlan);
  assert.deepEqual(selected.tracked, []);
  assert.deepEqual(selected.untracked, ["projects/demo-app/notes.log"]);
  assert.equal(selected.excluded, 1);
});

test("selectScopeChanges scopes each rename path independently", () => {
  const { externalPlan } = makeFixture();
  const changes = [
    { status: "R ", path: "projects/demo-app/runtime/b.mjs", origPath: "projects/demo-app/runtime/a.mjs", untracked: false },
    { status: "R ", path: "projects/other/b.mjs", origPath: "projects/demo-app/runtime/c.mjs", untracked: false },
    { status: "R ", path: "projects/other/x.mjs", origPath: "projects/other/y.mjs", untracked: false },
  ];
  const selected = selectScopeChanges(changes, externalPlan);
  assert.deepEqual(selected.tracked, [
    "projects/demo-app/runtime/b.mjs",
    "projects/demo-app/runtime/a.mjs",
    "projects/demo-app/runtime/c.mjs",
  ]);
  assert.equal(selected.excluded, 1);
});

test("listChanges parses renames with both paths and untracked files", () => {
  const fx = makeFixture();
  const dir = join(fx.externalRoot, "projects", "demo-app", "runtime");
  writeAndCommit(fx.externalRoot, "projects/demo-app/runtime/a.mjs", "a");
  gitRun(fx.externalRoot, ["mv", "projects/demo-app/runtime/a.mjs", "projects/demo-app/runtime/b.mjs"]);
  mkdirSync(join(dir, "out"), { recursive: true });
  writeFileSync(join(dir, "out", "a.mp4"), "media");

  const changes = listChanges(fx.externalRoot);
  const rename = changes.find((c) => c.path.endsWith("b.mjs"));
  assert.ok(rename, "expected a rename entry for b.mjs");
  assert.equal(rename.origPath, "projects/demo-app/runtime/a.mjs");
  assert.equal(rename.untracked, false);
  const untracked = changes.find((c) => c.untracked && c.path.endsWith("a.mp4"));
  assert.ok(untracked, "expected an untracked entry for a.mp4");
});

test("inspectReady blocks pre-staged index, active lock and merge state", () => {
  {
    const fx = makeFixture();
    writeAndCommit(fx.externalRoot, "projects/demo-app/runtime/a.mjs", "v1");
    writeFileSync(join(fx.externalRoot, "projects/demo-app/runtime/a.mjs"), "v2");
    gitRun(fx.externalRoot, ["add", "projects/demo-app/runtime/a.mjs"]);
    assert.equal(inspectExternal(fx).code, "INDEX_NOT_CLEAN");
  }
  {
    const fx = makeFixture();
    mkdirSync(join(fx.primaryRoot, "90-system", "state"), { recursive: true });
    writeFileSync(join(fx.primaryRoot, "90-system", "state", "closeout.lock"), "locked");
    const lock = join(fx.primaryRoot, "90-system", "state", "closeout.lock");
    assert.equal(inspectExternal(fx, [lock]).code, "ACTIVE_LOCK");
  }
  {
    const fx = makeFixture();
    writeFileSync(join(fx.externalRoot, ".git", "MERGE_HEAD"), "deadbeef");
    assert.equal(inspectExternal(fx).code, "GIT_OPERATION_IN_PROGRESS");
  }
});

test("inspectReady enforces branch policy", () => {
  const fx = makeFixture();
  gitRun(fx.externalRoot, ["checkout", "-q", "-b", "main"]);
  assert.equal(inspectExternal(fx).code, "BRANCH_NOT_ALLOWED");
});

test("inspectReady blocks index.lock and caller-supplied coordination locks", () => {
  {
    const fx = makeFixture();
    writeFileSync(join(fx.externalRoot, ".git", "index.lock"), "lock");
    assert.equal(inspectExternal(fx).code, "ACTIVE_LOCK");
  }
  {
    const fx = makeFixture();
    mkdirSync(join(fx.primaryRoot, "90-system", "state"), { recursive: true });
    writeFileSync(join(fx.primaryRoot, "90-system", "state", "lane-session.lock"), "locked");
    const lock = join(fx.primaryRoot, "90-system", "state", "lane-session.lock");
    assert.equal(inspectExternal(fx, [lock]).code, "ACTIVE_LOCK");
  }
});

test("inspectReady returns READY on a clean allowed branch", () => {
  const fx = makeFixture();
  const result = inspectExternal(fx);
  assert.equal(result.ok, true);
  assert.equal(result.code, "READY");
  assert.equal(result.branch, "codex/primary-sync-b-lite");
});

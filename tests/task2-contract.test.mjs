import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import * as core from "../src/index.mjs";
import { runCli } from "../src/cli.mjs";
import { commitScoped, pushRepo, syncRepo } from "../src/sync.mjs";
import { compileScope, loadPolicy } from "../src/policy.mjs";

const BIN = fileURLToPath(new URL("../bin/git-workflow.mjs", import.meta.url));

function gitRun(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function initRepo(dir, branch = "main") {
  mkdirSync(dir, { recursive: true });
  gitRun(dir, ["init", "-q", "-b", branch]);
  gitRun(dir, ["config", "user.email", "test@example.com"]);
  gitRun(dir, ["config", "user.name", "test"]);
}

function writeAndCommit(dir, relPath, content = "content") {
  const abs = join(dir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  gitRun(dir, ["add", relPath]);
  gitRun(dir, ["commit", "-q", "-m", `add ${relPath}`]);
}

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function makeFixture({
  branch = "main",
  commitBranches,
  pushBranches = ["main"],
  include = ["runtime/**"],
  exclude = ["runtime/out/**"],
  allowUntracked = ["runtime/**/*.log"],
  gateCommand = ["node", "-e", ""],
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gw-task2-"));
  const appRoot = join(dir, "app-repo");
  initRepo(appRoot, branch);
  writeAndCommit(appRoot, "README.md", "# app");
  writeAndCommit(appRoot, "runtime/a.mjs", "v1");
  writeAndCommit(appRoot, "runtime/del.mjs", "delete");
  const repo = {
    root: ".",
    remote: "missing-remote",
    push_branches: pushBranches,
    project: "app",
    ...(commitBranches === undefined ? {} : { commit_branches: commitBranches }),
  };
  const policyPath = join(appRoot, "git-workflow.config.json");
  writeFileSync(policyPath, JSON.stringify({
    schema_version: 2,
    state_dir: "workflow-state",
    repos: { app: repo },
    scopes: {
      "app-project": {
        repo: "app",
        include,
        exclude,
        allow_untracked: allowUntracked,
      },
    },
    gates: { "app-project": { app: [gateCommand] } },
  }, null, 2), "utf8");
  gitRun(appRoot, ["add", "git-workflow.config.json"]);
  gitRun(appRoot, ["commit", "-q", "-m", "add policy"]);
  return { dir, appRoot, policyPath, stateDir: join(appRoot, "workflow-state") };
}

test("manifest generates hashes only from explicit paths and current HEAD", () => {
  assert.equal(typeof core.generateOwnedManifest, "function", "缺少 generateOwnedManifest");
  const fx = makeFixture();
  const baseHead = gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2", "utf8");
  writeFileSync(join(fx.appRoot, "runtime/new.mjs"), "new-file", "utf8");
  rmSync(join(fx.appRoot, "runtime/del.mjs"));

  const manifest = core.generateOwnedManifest({
    policyPath: fx.policyPath,
    repo: "app",
    scope: "project",
    sessionId: "session-alpha",
    paths: ["runtime/a.mjs", "runtime/new.mjs", "runtime/del.mjs"],
  });

  assert.equal(manifest.schema_version, 1);
  assert.equal(manifest.session_id, "session-alpha");
  assert.equal(manifest.base_head, baseHead);
  assert.deepEqual(manifest.files, [
    { path: "runtime/a.mjs", before_sha256: sha256Text("v1"), after_sha256: sha256Text("v2") },
    { path: "runtime/new.mjs", before_sha256: null, after_sha256: sha256Text("new-file") },
    { path: "runtime/del.mjs", before_sha256: sha256Text("delete"), after_sha256: null },
  ]);
  const outPath = join(fx.dir, "owned-manifest.json");
  const cli = spawnSync(process.execPath, [
    BIN, "manifest", "--repo", "app", "--scope", "project", "--policy", fx.policyPath,
    "--session-id", "session-cli", "--path", "runtime/a.mjs", "--path", "runtime/new.mjs",
    "--out", outPath, "--json",
  ], { encoding: "utf8" });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const payload = JSON.parse(cli.stdout);
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.manifest.schema_version, 1);
  assert.deepEqual(JSON.parse(readFileSync(outPath, "utf8")), payload.manifest);
});

test("manifest rejects out-of-scope, excluded, absolute, parent and duplicate paths", () => {
  assert.equal(typeof core.generateOwnedManifest, "function", "缺少 generateOwnedManifest");
  const fx = makeFixture();
  writeFileSync(join(fx.appRoot, "outside.txt"), "outside", "utf8");
  mkdirSync(join(fx.appRoot, "runtime", "out"), { recursive: true });
  writeFileSync(join(fx.appRoot, "runtime", "out", "x.mp4"), "media", "utf8");
  writeFileSync(join(fx.appRoot, "runtime", "a.mjs"), "v2", "utf8");
  const gen = (paths) => core.generateOwnedManifest({
    policyPath: fx.policyPath,
    repo: "app",
    scope: "project",
    sessionId: "session-a",
    paths,
  });
  assert.throws(() => gen(["outside.txt"]), { code: "MANIFEST_PATH_OUT_OF_SCOPE" });
  assert.throws(() => gen(["runtime/out/x.mp4"]), { code: "MANIFEST_PATH_OUT_OF_SCOPE" });
  assert.throws(() => gen(["/tmp/runtime/a.mjs"]), { code: "MANIFEST_PATH_INVALID" });
  assert.throws(() => gen(["runtime/../outside.txt"]), { code: "MANIFEST_PATH_INVALID" });
  assert.throws(() => gen(["runtime/a.mjs", "runtime/a.mjs"]), { code: "MANIFEST_PATH_DUPLICATE" });

  const outOfScope = runCli([
    "manifest", "--repo", "app", "--scope", "project", "--policy", fx.policyPath,
    "--path", "outside.txt",
  ]);
  assert.equal(outOfScope.exitCode, 2);
});

test("--plan is read-only, reports candidates/deferred/blockers and requires no reviews", () => {
  assert.equal(typeof core.planSync, "function", "缺少 planSync");
  const gateMarker = "gate-ran.txt";
  const fx = makeFixture({
    allowUntracked: ["runtime/**/*.log"],
    gateCommand: ["node", "-e", `require('node:fs').writeFileSync('${gateMarker}', 'ran')`],
  });
  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2", "utf8");
  writeFileSync(join(fx.appRoot, "runtime/new.log"), "log", "utf8");
  writeFileSync(join(fx.appRoot, "other.txt"), "foreign", "utf8");
  const headBefore = gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim();
  const statusBefore = gitRun(fx.appRoot, ["status", "--porcelain=v1"]);
  const stagedBefore = gitRun(fx.appRoot, ["diff", "--cached", "--name-only"]);
  const indexBefore = createHash("sha256")
    .update(readFileSync(join(fx.appRoot, ".git", "index")))
    .digest("hex");

  const r = runCli([
    "sync", "--repo", "app", "--scope", "project", "--policy", fx.policyPath,
    "--plan",
  ]);
  const indexAfter = createHash("sha256")
    .update(readFileSync(join(fx.appRoot, ".git", "index")))
    .digest("hex");
  assert.equal(indexAfter, indexBefore, "--plan 不得改写 index");
  assert.equal(r.exitCode, 0);
  assert.equal(r.command, "sync");
  assert.equal(r.status, "planned");
  assert.equal(r.scope, "project");
  assert.equal(existsSync(fx.stateDir), false, "--plan 不得创建 state_dir");
  assert.equal(existsSync(join(fx.appRoot, gateMarker)), false, "--plan 不得调用 gates");
  assert.equal(gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim(), headBefore);
  assert.equal(gitRun(fx.appRoot, ["status", "--porcelain=v1"]), statusBefore);
  assert.equal(gitRun(fx.appRoot, ["diff", "--cached", "--name-only"]), stagedBefore);
  assert.ok(r.plan.targetScopes.includes("app-project"));
  assert.ok(r.plan.candidates.includes("runtime/a.mjs"));
  assert.ok(r.plan.candidates.includes("runtime/new.log"));
  assert.ok(!r.plan.candidates.includes("other.txt"));
  const deferredPaths = r.deferred.flatMap((group) => group.paths);
  assert.ok(deferredPaths.includes("other.txt"));
  assert.deepEqual(r.committed, []);
  assert.deepEqual(r.blocking, []);

  const cliPlan = spawnSync(process.execPath, [
    BIN, "sync", "--repo", "app", "--scope", "project", "--policy", fx.policyPath,
    "--plan", "--json",
  ], { encoding: "utf8" });
  assert.equal(cliPlan.status, 0, cliPlan.stderr);
  const payload = JSON.parse(cliPlan.stdout);
  assert.equal(payload.status, "planned");
  assert.ok(payload.plan.candidates.includes("runtime/a.mjs"));

  const direct = core.planSync({
    policyPath: fx.policyPath,
    repo: "app",
    scope: "project",
  });
  assert.equal(direct.status, "planned");
  assert.deepEqual(direct.plan.candidates, r.plan.candidates);
  assert.equal(existsSync(fx.stateDir), false);
});

test("--plan with an owned manifest separates selected paths from same-scope foreign WIP", () => {
  assert.equal(typeof core.planSync, "function", "缺少 planSync");
  const fx = makeFixture();
  writeAndCommit(fx.appRoot, "runtime/b.mjs", "b1");
  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2", "utf8");
  writeFileSync(join(fx.appRoot, "runtime/b.mjs"), "foreign-wip", "utf8");
  const manifest = core.generateOwnedManifest({
    policyPath: fx.policyPath,
    repo: "app",
    scope: "project",
    sessionId: "session-a",
    paths: ["runtime/a.mjs"],
  });
  const manifestPath = join(fx.dir, "owned.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const planned = core.planSync({
    policyPath: fx.policyPath,
    repo: "app",
    scope: "project",
    ownedManifest: manifestPath,
  });
  assert.equal(planned.exitCode, 0);
  assert.deepEqual(planned.plan.candidates, ["runtime/a.mjs"]);
  const deferred = planned.deferred.find((group) => group.reason === "NOT_IN_OWNED_MANIFEST");
  assert.deepEqual(deferred?.paths, ["runtime/b.mjs"]);
  assert.equal(existsSync(fx.stateDir), false);
});

test("--plan reports current blockers with exit 1 and rejects --plan --push with exit 2", () => {
  assert.equal(typeof core.planSync, "function", "缺少 planSync");
  const fx = makeFixture();
  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2", "utf8");
  writeFileSync(join(fx.appRoot, "other.txt"), "staged", "utf8");
  gitRun(fx.appRoot, ["add", "other.txt"]);

  const blocked = runCli([
    "sync", "--repo", "app", "--scope", "project", "--policy", fx.policyPath,
    "--plan",
  ]);
  assert.equal(blocked.exitCode, 1);
  assert.equal(blocked.status, "planned");
  assert.ok(blocked.blocking.some((item) => item.code === "INDEX_NOT_CLEAN"), JSON.stringify(blocked.blocking));
  assert.equal(existsSync(fx.stateDir), false);

  const invalid = runCli([
    "sync", "--repo", "app", "--scope", "project", "--policy", fx.policyPath,
    "--plan", "--push",
  ]);
  assert.equal(invalid.exitCode, 2);
  const unknown = runCli(["sync", "--repo", "app", "--scope", "project", "--not-a-flag"]);
  assert.equal(unknown.exitCode, 2);
});

test("commit_branches allows feature commits while push_branches still blocks push (B1)", () => {
  const fx = makeFixture({
    branch: "feat/work",
    commitBranches: ["feat/*"],
    pushBranches: ["main"],
  });
  const policy = loadPolicy(fx.policyPath);
  const plan = compileScope(policy, { repo: "app", scope: "project" });
  assert.deepEqual(plan.commitBranches, ["feat/*"]);
  assert.deepEqual(plan.pushBranches, ["main"]);

  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2", "utf8");
  const commit = commitScoped({
    policyPath: fx.policyPath,
    repo: "app",
    scope: "project",
  });
  assert.equal(commit.status, "committed");

  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v3", "utf8");
  const beforeHead = gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim();
  const sync = syncRepo({
    policyPath: fx.policyPath,
    repo: "app",
    scope: "project",
    push: true,
  });
  assert.equal(sync.status, "blocked_branch");
  assert.notEqual(gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim(), beforeHead);

  const push = pushRepo({ policyPath: fx.policyPath, repo: "app" });
  assert.equal(push.status, "blocked_branch");
});

test("legacy policies without commit_branches still gate commits by push_branches (B2)", () => {
  const fx = makeFixture({ branch: "feat/work", pushBranches: ["main"] });
  const policy = loadPolicy(fx.policyPath);
  const plan = compileScope(policy, { repo: "app", scope: "project" });
  assert.deepEqual(plan.commitBranches, ["main"]);
  assert.deepEqual(plan.pushBranches, ["main"]);
  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2", "utf8");
  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "app",
    scope: "project",
  });
  assert.equal(r.status, "blocked");
  assert.equal(r.reason, "BRANCH_NOT_ALLOWED");
});

test("policy accepts the primary-state scope used by Primary state shards", () => {
  const fx = makeFixture();
  const policy = loadPolicy(fx.policyPath);
  assert.deepEqual(policy.repos.app.commitBranches, ["main"]);
  const statePolicyPath = join(fx.dir, "state-policy.json");
  writeFileSync(statePolicyPath, JSON.stringify({
    schema_version: 2,
    state_dir: "workflow-state",
    repos: { primary: { root: "app-repo", remote: "origin", push_branches: ["main"] } },
    scopes: {
      "primary-state": {
        repo: "primary",
        include: ["90-system/state/judgment-samples/**"],
        exclude: [],
        allow_untracked: [],
      },
    },
    gates: {},
  }, null, 2), "utf8");
  const statePolicy = loadPolicy(statePolicyPath);
  const statePlan = compileScope(statePolicy, { repo: "primary", scope: "state" });
  assert.equal(core.matchesScope(statePlan, "90-system/state/judgment-samples/a.jsonl"), true);
});

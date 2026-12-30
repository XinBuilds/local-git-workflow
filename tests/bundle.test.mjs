import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runCli } from "../src/cli.mjs";
import { loadPolicy } from "../src/policy.mjs";
import { readState } from "../src/state.mjs";

function gitRun(dir, args) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  gitRun(dir, ["init", "-q", "-b", "main"]);
  gitRun(dir, ["config", "user.email", "test@example.com"]);
  gitRun(dir, ["config", "user.name", "test"]);
}

function writeAndCommit(dir, relPath, content) {
  const abs = join(dir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
  gitRun(dir, ["add", relPath]);
  gitRun(dir, ["commit", "-q", "-m", `add ${relPath}`]);
}

function committedPaths(dir, sha = "HEAD") {
  return gitRun(dir, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha])
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort();
}

function makeBundleFixture({ failGate = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gw-bundle-"));
  const repoRoot = join(dir, "repo");
  initRepo(repoRoot);
  writeAndCommit(repoRoot, "README.md", "# repo");
  writeAndCommit(repoRoot, "content/a.md", "content-v1");
  writeAndCommit(repoRoot, "system/b.md", "system-v1");
  writeAndCommit(repoRoot, "projects/demo/README.md", "project-v1");
  const policyPath = join(repoRoot, "policy.json");
  writeFileSync(policyPath, JSON.stringify({
    schema_version: 2,
    state_dir: "workflow-state",
    repos: {
      app: { root: ".", remote: "origin", push_branches: ["main"] },
    },
    scopes: {
      "app-content": { repo: "app", include: ["content/**"], exclude: [], allow_untracked: [] },
      "app-system": { repo: "app", include: ["system/**"], exclude: [], allow_untracked: [] },
      "app-project": {
        repo: "app",
        include: ["projects/{project}/**"],
        exclude: [],
        allow_untracked: [],
      },
    },
    gates: {
      "app-project": {
        demo: [["node", "-e", failGate ? "process.exit(1)" : ""]],
      },
    },
    bundles: {
      maintenance: {
        repo: "app",
        parts: [
          { scope: "content" },
          { scope: "system" },
          { scope: "project", project: "demo" },
        ],
      },
    },
  }, null, 2), "utf8");
  gitRun(repoRoot, ["add", "policy.json"]);
  gitRun(repoRoot, ["commit", "-q", "-m", "add policy"]);
  return { dir, repoRoot, policyPath };
}

test("sync-bundle commits multiple scopes once after every component gate passes", () => {
  const fx = makeBundleFixture();
  writeFileSync(join(fx.repoRoot, "content/a.md"), "content-v2");
  writeFileSync(join(fx.repoRoot, "system/b.md"), "system-v2");
  writeFileSync(join(fx.repoRoot, "projects/demo/README.md"), "project-v2");
  const beforeCount = Number(gitRun(fx.repoRoot, ["rev-list", "--count", "HEAD"]).trim());

  const result = runCli([
    "sync-bundle", "--bundle", "maintenance", "--policy", fx.policyPath, "--reviewed",
  ]);

  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.status, "committed");
  assert.equal(Number(gitRun(fx.repoRoot, ["rev-list", "--count", "HEAD"]).trim()), beforeCount + 1);
  assert.deepEqual(committedPaths(fx.repoRoot), [
    "content/a.md",
    "projects/demo/README.md",
    "system/b.md",
  ]);
  assert.equal(gitRun(fx.repoRoot, ["log", "-1", "--format=%s"]).trim(), "git-workflow: app bundle maintenance");
  const state = readState(join(fx.repoRoot, "workflow-state"));
  assert.equal(state.repo, "app");
  assert.equal(state.bundle, "maintenance");
  assert.equal(state.commit, result.sync[0].commit);
});

test("sync-bundle runs all gates before staging and commits nothing when one fails", () => {
  const fx = makeBundleFixture({ failGate: true });
  writeFileSync(join(fx.repoRoot, "content/a.md"), "content-v2");
  writeFileSync(join(fx.repoRoot, "system/b.md"), "system-v2");
  writeFileSync(join(fx.repoRoot, "projects/demo/README.md"), "project-v2");
  const before = gitRun(fx.repoRoot, ["rev-parse", "HEAD"]).trim();

  const result = runCli([
    "sync-bundle", "--bundle", "maintenance", "--policy", fx.policyPath, "--reviewed",
  ]);

  assert.equal(result.exitCode, 1);
  assert.equal(result.sync[0].status, "blocked");
  assert.equal(result.sync[0].reason, "GATE_FAILED");
  assert.equal(gitRun(fx.repoRoot, ["rev-parse", "HEAD"]).trim(), before);
  assert.equal(gitRun(fx.repoRoot, ["diff", "--cached", "--name-only"]).trim(), "");
  assert.equal(readFileSync(join(fx.repoRoot, "content/a.md"), "utf8"), "content-v2");
  assert.equal(readFileSync(join(fx.repoRoot, "system/b.md"), "utf8"), "system-v2");
});

test("sync-bundle rejects a path claimed by more than one component scope", () => {
  const fx = makeBundleFixture();
  const policy = JSON.parse(readFileSync(fx.policyPath, "utf8"));
  policy.scopes["app-content"].include.push("system/**");
  writeFileSync(fx.policyPath, JSON.stringify(policy, null, 2), "utf8");
  gitRun(fx.repoRoot, ["add", "policy.json"]);
  gitRun(fx.repoRoot, ["commit", "-q", "-m", "overlap policy"]);
  writeFileSync(join(fx.repoRoot, "system/b.md"), "system-v2");
  const before = gitRun(fx.repoRoot, ["rev-parse", "HEAD"]).trim();

  const result = runCli([
    "sync-bundle", "--bundle", "maintenance", "--policy", fx.policyPath, "--reviewed",
  ]);

  assert.equal(result.exitCode, 1);
  assert.equal(result.sync[0].status, "blocked");
  assert.equal(result.sync[0].reason, "BUNDLE_SCOPE_OVERLAP");
  assert.equal(gitRun(fx.repoRoot, ["rev-parse", "HEAD"]).trim(), before);
  assert.equal(gitRun(fx.repoRoot, ["diff", "--cached", "--name-only"]).trim(), "");
});

test("manifest --bundle and sync-bundle opt in untracked files while preserving foreign WIP", () => {
  const fx = makeBundleFixture();
  writeFileSync(join(fx.repoRoot, "content/a.md"), "content-v2");
  writeFileSync(join(fx.repoRoot, "system/new.md"), "new-untracked");
  writeFileSync(join(fx.repoRoot, "content/foreign.md"), "foreign");
  const manifestPath = join(fx.dir, "bundle-owned.json");

  const created = runCli([
    "manifest", "--bundle", "maintenance", "--policy", fx.policyPath,
    "--path", "content/a.md", "--path", "system/new.md",
    "--out", manifestPath,
  ]);
  assert.equal(created.exitCode, 0, JSON.stringify(created));
  assert.equal(created.manifest.files.length, 2);

  const result = runCli([
    "sync-bundle", "--bundle", "maintenance", "--policy", fx.policyPath,
    "--owned-manifest", manifestPath, "--reviewed",
  ]);

  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(result.sync[0].status, "committed");
  assert.deepEqual(committedPaths(fx.repoRoot), ["content/a.md", "system/new.md"]);
  assert.equal(gitRun(fx.repoRoot, ["status", "--porcelain=v1", "--", "content/foreign.md"]).trim(), "?? content/foreign.md");
  assert.equal(existsSync(join(fx.repoRoot, "content/foreign.md")), true);
});

test("policy rejects malformed bundle declarations", () => {
  const fx = makeBundleFixture();
  const raw = JSON.parse(readFileSync(fx.policyPath, "utf8"));
  raw.bundles.bad = { repo: "app", parts: [{ scope: "missing" }] };
  writeFileSync(fx.policyPath, JSON.stringify(raw, null, 2), "utf8");
  assert.throws(() => loadPolicy(fx.policyPath), { code: "POLICY_INVALID" });
});


import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runCli } from "../src/cli.mjs";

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

function stagedPaths(dir) {
  return gitRun(dir, ["diff", "--cached", "--name-only"]).trim().split("\n").filter(Boolean);
}

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function writeOwnedManifest(dir, { baseHead, files }) {
  const manifestPath = join(dir, "owned-manifest.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema_version: 1,
      session_id: "cli-session",
      base_head: baseHead,
      files,
    }),
    "utf8",
  );
  return manifestPath;
}

function makeCliFixture() {
  const dir = mkdtempSync(join(tmpdir(), "gw-cli-"));
  const appRoot = join(dir, "app-repo");
  initRepo(appRoot, "main");
  writeAndCommit(appRoot, "README.md", "# app");
  const policyPath = join(appRoot, "git-workflow.config.json");
  writeFileSync(
    policyPath,
    JSON.stringify(
      {
        schema_version: 2,
        state_dir: ".git/git-workflow",
        repos: {
          app: { root: ".", remote: "origin", push_branches: ["main"], project: "app" },
        },
        scopes: {
          "app-project": {
            repo: "app",
            include: ["**"],
            exclude: [],
            allow_untracked: [],
          },
        },
        gates: { "app-project": { app: [["node", "-e", ""]] } },
      },
      null,
      2,
    ),
  );
  gitRun(appRoot, ["add", "git-workflow.config.json"]);
  gitRun(appRoot, ["commit", "-q", "-m", "add policy"]);
  return { dir, appRoot, policyPath };
}

test("sync without --reviewed blocks before Git writes", () => {
  const fx = makeCliFixture();
  writeAndCommit(fx.appRoot, "runtime/a.mjs", "v1");
  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2");
  const before = gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim();

  const r = runCli([
    "sync",
    "--repo",
    "app",
    "--scope",
    "project",
    "--policy",
    fx.policyPath,
  ]);

  assert.equal(r.exitCode, 1);
  assert.equal(r.reason, "REVIEW_REQUIRED");
  assert.equal(stagedPaths(fx.appRoot).length, 0);
  assert.equal(gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim(), before);
});

test("sync with --reviewed commits the scoped tracked change and status returns the state", () => {
  const fx = makeCliFixture();
  writeAndCommit(fx.appRoot, "runtime/a.mjs", "v1");
  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2");

  const r = runCli([
    "sync",
    "--repo",
    "app",
    "--scope",
    "project",
    "--reviewed",
    "--policy",
    fx.policyPath,
  ]);

  assert.equal(r.exitCode, 0);
  assert.equal(r.sync[0].status, "committed");
  assert.equal(
    gitRun(fx.appRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).trim(),
    "runtime/a.mjs",
  );
  assert.equal(stagedPaths(fx.appRoot).length, 0);

  const status = runCli(["status", "--policy", fx.policyPath]);
  assert.equal(status.exitCode, 0);
  assert.equal(status.state.repo, "app");
  assert.equal(status.state.commit, r.sync[0].commit);
});

test("sync --owned-manifest commits only the session-owned path", () => {
  const fx = makeCliFixture();
  writeAndCommit(fx.appRoot, "runtime/a.mjs", "v1");
  writeAndCommit(fx.appRoot, "runtime/b.mjs", "b1");
  const baseHead = gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(fx.appRoot, "runtime/a.mjs"), "v2");
  writeFileSync(join(fx.appRoot, "runtime/b.mjs"), "foreign-wip");
  const manifestPath = writeOwnedManifest(fx.dir, {
    baseHead,
    files: [{ path: "runtime/a.mjs", before_sha256: sha256Text("v1"), after_sha256: sha256Text("v2") }],
  });

  const r = runCli([
    "sync",
    "--repo",
    "app",
    "--scope",
    "project",
    "--reviewed",
    "--owned-manifest",
    manifestPath,
    "--policy",
    fx.policyPath,
  ]);

  assert.equal(r.exitCode, 0);
  assert.equal(r.sync[0].status, "committed");
  assert.equal(
    gitRun(fx.appRoot, ["diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD"]).trim(),
    "runtime/a.mjs",
  );
  assert.equal(gitRun(fx.appRoot, ["diff", "--name-only"]).trim(), "runtime/b.mjs");
});

test("malformed sync arguments exit 2", () => {
  const fx = makeCliFixture();
  assert.equal(runCli(["sync", "--repo", "app", "--scope", "project"]).exitCode, 2);
  assert.equal(
    runCli(["sync", "--repo", "bogus", "--scope", "project", "--policy", fx.policyPath]).exitCode,
    2,
  );
  assert.equal(
    runCli(["sync", "--repo", "app", "--scope", "project", "--owned-manifest"]).exitCode,
    2,
  );
});

test("generic sync rejects primary-only --doc-reviewed flag", () => {
  const fx = makeCliFixture();
  const r = runCli([
    "sync",
    "--repo",
    "app",
    "--scope",
    "project",
    "--doc-reviewed",
    "--policy",
    fx.policyPath,
  ]);
  assert.equal(r.exitCode, 2);
});

test("push publishes completed commits without staging or committing dirty WIP", () => {
  const fx = makeCliFixture();
  const remoteRoot = join(fx.dir, "remote.git");
  mkdirSync(remoteRoot, { recursive: true });
  gitRun(remoteRoot, ["init", "-q", "--bare", "-b", "main"]);
  gitRun(fx.appRoot, ["remote", "add", "origin", remoteRoot]);
  gitRun(fx.appRoot, ["push", "-q", "-u", "origin", "main"]);

  writeAndCommit(fx.appRoot, "runtime/done.mjs", "v1");
  writeFileSync(join(fx.appRoot, "README.md"), "foreign dirty WIP");
  const localHead = gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim();
  const beforeCount = gitRun(fx.appRoot, ["rev-list", "--count", "HEAD"]).trim();

  const r = runCli(["push", "--repo", "app", "--reviewed", "--policy", fx.policyPath]);

  assert.equal(r.exitCode, 0);
  assert.equal(r.sync[0].status, "pushed");
  assert.equal(gitRun(remoteRoot, ["rev-parse", "main"]).trim(), localHead);
  assert.equal(gitRun(fx.appRoot, ["rev-parse", "HEAD"]).trim(), localHead);
  assert.equal(gitRun(fx.appRoot, ["rev-list", "--count", "HEAD"]).trim(), beforeCount);
  assert.equal(gitRun(fx.appRoot, ["show", "HEAD:README.md"]).trim(), "# app");
  assert.equal(gitRun(fx.appRoot, ["diff", "--name-only"]).trim(), "README.md");
});

test("push without --reviewed does not push", () => {
  const fx = makeCliFixture();
  const r = runCli(["push", "--repo", "app", "--policy", fx.policyPath]);
  assert.equal(r.exitCode, 1);
  assert.equal(r.reason, "REVIEW_REQUIRED");
});

test("receive --merge is passed to receiveRepo and rejected for other commands", () => {
  const fx = makeCliFixture();
  let seen;
  const ok = runCli(
    ["receive", "--repo", "app", "--merge", "--policy", fx.policyPath],
    {
      receiveRepo: (opts) => {
        seen = opts;
        return { status: "merged", commit: "abc", previous: "def", remoteCommit: "ghi" };
      },
    },
  );
  assert.equal(ok.exitCode, 0);
  assert.equal(seen.merge, true);
  assert.equal(ok.sync[0].status, "merged");

  const bad = runCli([
    "push", "--repo", "app", "--reviewed", "--merge", "--policy", fx.policyPath,
  ]);
  assert.equal(bad.exitCode, 2);
});

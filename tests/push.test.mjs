import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { pushRepo, syncRepo } from "../src/sync.mjs";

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

function remoteHead(remoteRoot, branch = "main") {
  return gitRun(remoteRoot, ["rev-parse", branch]).trim();
}

const POLICY_OBJ = {
  schema_version: 2,
  state_dir: "../.git/primary-sync",
  repos: {
    primary: { root: "..", remote: "origin", push_branches: ["main"] },
  },
  scopes: {
    "primary-system": {
      repo: "primary",
      include: ["90-system/**", "AGENTS.md"],
      exclude: [],
      allow_untracked: [],
    },
  },
  gates: {},
};

// Builds a temp primary repo on `main` with a bare `origin` already holding the
// initial commit, plus a policy whose primary root resolves to that repo.
function makePushFixture() {
  const dir = mkdtempSync(join(tmpdir(), "vs-push-"));
  const primaryRoot = join(dir, "primary-repo");
  const remoteRoot = join(dir, "remote.git");

  mkdirSync(remoteRoot, { recursive: true });
  gitRun(remoteRoot, ["init", "-q", "--bare", "-b", "main"]);

  initRepo(primaryRoot, "main");
  gitRun(primaryRoot, ["remote", "add", "origin", remoteRoot]);
  writeAndCommit(primaryRoot, "README.md", "# primary");
  gitRun(primaryRoot, ["push", "-q", "-u", "origin", "main"]);

  const policyDir = join(primaryRoot, "90-system");
  mkdirSync(policyDir, { recursive: true });
  const policyPath = join(policyDir, "primary-sync-policy.json");
  writeFileSync(policyPath, JSON.stringify(POLICY_OBJ, null, 2));

  return { dir, primaryRoot, remoteRoot, policyPath };
}

test("pushRepo fast-forwards an existing upstream", () => {
  const fx = makePushFixture();
  const before = remoteHead(fx.remoteRoot);
  writeAndCommit(fx.primaryRoot, "90-system/new.md", "new");

  const r = pushRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "pushed");
  assert.equal(remoteHead(fx.remoteRoot), gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim());
  assert.notEqual(remoteHead(fx.remoteRoot), before);
});

test("pushRepo returns up_to_date when the upstream already matches HEAD", () => {
  const fx = makePushFixture();
  const r = pushRepo({ policyPath: fx.policyPath, repo: "primary" });
  assert.equal(r.status, "up_to_date");
});

test("pushRepo blocks a diverged remote without force and keeps the local commit", () => {
  const fx = makePushFixture();
  writeAndCommit(fx.primaryRoot, "90-system/local.md", "local");

  // Advance origin from a separate clone so it diverges from local HEAD.
  const clone = join(fx.dir, "clone");
  gitRun(fx.dir, ["clone", "-q", fx.remoteRoot, "clone"]);
  gitRun(clone, ["config", "user.email", "test@example.com"]);
  gitRun(clone, ["config", "user.name", "test"]);
  writeAndCommit(clone, "remote.md", "remote");
  gitRun(clone, ["push", "-q", "origin", "main"]);
  const remoteBefore = remoteHead(fx.remoteRoot);

  const r = pushRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "blocked_remote");
  assert.equal(remoteHead(fx.remoteRoot), remoteBefore);
  assert.equal(gitRun(fx.primaryRoot, ["rev-list", "--count", "HEAD"]).trim(), "2");
});

test("pushRepo blocks a remote that is strictly ahead", () => {
  const fx = makePushFixture();
  const before = remoteHead(fx.remoteRoot);

  const clone = join(fx.dir, "clone");
  gitRun(fx.dir, ["clone", "-q", fx.remoteRoot, "clone"]);
  gitRun(clone, ["config", "user.email", "test@example.com"]);
  gitRun(clone, ["config", "user.name", "test"]);
  writeAndCommit(clone, "remote.md", "remote");
  gitRun(clone, ["push", "-q", "origin", "main"]);

  const r = pushRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "blocked_remote");
  assert.equal(remoteHead(fx.remoteRoot), gitRun(clone, ["rev-parse", "HEAD"]).trim());
  assert.notEqual(remoteHead(fx.remoteRoot), before);
});

test("pushRepo blocks when the current branch is not in push_branches", () => {
  const fx = makePushFixture();
  gitRun(fx.primaryRoot, ["checkout", "-q", "-b", "feature/x"]);
  writeAndCommit(fx.primaryRoot, "90-system/x.md", "x");

  const r = pushRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "blocked_branch");
});

test("pushRepo blocks with blocked_network when the remote is unreachable", () => {
  const fx = makePushFixture();
  gitRun(fx.primaryRoot, ["remote", "set-url", "origin", join(fx.dir, "missing.git")]);

  const r = pushRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "blocked_network");
});

test("pushRepo blocks with blocked_remote when the upstream branch is missing", () => {
  const fx = makePushFixture();
  const emptyRemote = join(fx.dir, "empty.git");
  mkdirSync(emptyRemote, { recursive: true });
  gitRun(emptyRemote, ["init", "-q", "--bare"]);
  gitRun(fx.primaryRoot, ["remote", "set-url", "origin", emptyRemote]);

  const r = pushRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "blocked_remote");
});

test("pushRepo keeps the pre-push hook and blocks when it rejects", () => {
  const fx = makePushFixture();
  writeAndCommit(fx.primaryRoot, "90-system/hook.md", "hook");

  const hooksDir = join(fx.primaryRoot, ".git", "hooks");
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, "pre-push"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(hooksDir, "pre-push"), 0o755);
  const before = remoteHead(fx.remoteRoot);

  const r = pushRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "blocked_remote");
  assert.equal(remoteHead(fx.remoteRoot), before);
});

test("syncRepo with push:true pushes an existing local commit even with no new changes", () => {
  const fx = makePushFixture();
  writeAndCommit(fx.primaryRoot, "90-system/primary-sync.md", "# sync");

  const r = syncRepo({
    policyPath: fx.policyPath,
    repo: "primary",
    scope: "system",
    push: true,
  });

  assert.equal(r.status, "pushed");
  assert.equal(remoteHead(fx.remoteRoot), gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim());
});

test("syncRepo with push:true commits then pushes new scoped changes", () => {
  const fx = makePushFixture();
  writeAndCommit(fx.primaryRoot, "90-system/existing.md", "v1");
  writeFileSync(join(fx.primaryRoot, "90-system", "existing.md"), "v2");

  const r = syncRepo({
    policyPath: fx.policyPath,
    repo: "primary",
    scope: "system",
    push: true,
  });

  assert.equal(r.status, "pushed");
  assert.equal(remoteHead(fx.remoteRoot), gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim());
});

test("syncRepo without push only commits and leaves the remote untouched", () => {
  const fx = makePushFixture();
  writeAndCommit(fx.primaryRoot, "90-system/existing.md", "v1");
  writeFileSync(join(fx.primaryRoot, "90-system", "existing.md"), "v2");
  const before = remoteHead(fx.remoteRoot);

  const r = syncRepo({ policyPath: fx.policyPath, repo: "primary", scope: "system" });

  assert.equal(r.status, "committed");
  assert.equal(remoteHead(fx.remoteRoot), before);
  const status = gitRun(fx.primaryRoot, ["status", "--porcelain"]);
  assert.ok(!status.includes("existing.md"), "tracked change must be committed");
});

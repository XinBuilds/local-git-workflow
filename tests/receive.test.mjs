import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { pushRepo, receiveRepo } from "../src/sync.mjs";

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

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "vs-receive-"));
  const primaryRoot = join(dir, "primary");
  const remoteRoot = join(dir, "remote.git");
  mkdirSync(remoteRoot, { recursive: true });
  gitRun(remoteRoot, ["init", "-q", "--bare", "-b", "main"]);
  initRepo(primaryRoot, "main");
  gitRun(primaryRoot, ["remote", "add", "origin", remoteRoot]);
  writeAndCommit(primaryRoot, "README.md", "# primary\n");
  gitRun(primaryRoot, ["push", "-q", "-u", "origin", "main"]);

  const policyDir = join(primaryRoot, "90-system");
  mkdirSync(policyDir, { recursive: true });
  const policyPath = join(policyDir, "primary-sync-policy.json");
  writeFileSync(
    policyPath,
    JSON.stringify(
      {
        schema_version: 2,
        state_dir: "../.git/primary-sync",
        repos: {
          primary: { root: "..", remote: "origin", push_branches: ["main"] },
        },
        scopes: {
          "primary-content": {
            repo: "primary",
            include: ["00-inbox/**"],
            exclude: [],
            allow_untracked: [],
          },
        },
        gates: {},
      },
      null,
      2,
    ),
  );
  return { dir, primaryRoot, remoteRoot, policyPath };
}

function advanceRemote(fx, relPath) {
  const clone = join(fx.dir, `clone-${Math.random().toString(16).slice(2)}`);
  gitRun(fx.dir, ["clone", "-q", fx.remoteRoot, clone]);
  gitRun(clone, ["config", "user.email", "phone@example.com"]);
  gitRun(clone, ["config", "user.name", "phone"]);
  writeAndCommit(clone, relPath, "from phone");
  gitRun(clone, ["push", "-q", "origin", "main"]);
  return gitRun(clone, ["rev-parse", "HEAD"]).trim();
}

test("receiveRepo fast-forwards remote commits and preserves unrelated local work", () => {
  const fx = makeFixture();
  writeFileSync(join(fx.primaryRoot, "README.md"), "# local edit\n");
  writeFileSync(join(fx.primaryRoot, "notes.md"), "untracked\n");
  const remote = advanceRemote(fx, "00-inbox/from-phone.md");

  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "received");
  assert.equal(gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim(), remote);
  assert.equal(gitRun(fx.primaryRoot, ["show", "HEAD:00-inbox/from-phone.md"]), "from phone");
  assert.equal(gitRun(fx.primaryRoot, ["show", "HEAD:README.md"]), "# primary\n");
  assert.match(gitRun(fx.primaryRoot, ["status", "--porcelain"]), /M README\.md/);
  assert.match(gitRun(fx.primaryRoot, ["status", "--porcelain"]), /\?\? notes\.md/);
});

test("receiveRepo blocks diverged remote without rewriting local history", () => {
  const fx = makeFixture();
  writeAndCommit(fx.primaryRoot, "local.md", "local");
  const before = gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim();
  advanceRemote(fx, "remote.md");

  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "blocked_remote");
  assert.equal(gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim(), before);
});

test("receiveRepo blocks when incoming paths overlap local uncommitted work", () => {
  const fx = makeFixture();
  mkdirSync(join(fx.primaryRoot, "00-inbox"), { recursive: true });
  writeFileSync(join(fx.primaryRoot, "00-inbox", "from-phone.md"), "local draft");
  const before = gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim();
  advanceRemote(fx, "00-inbox/from-phone.md");

  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary" });

  assert.equal(r.status, "blocked_local_changes");
  assert.deepEqual(r.paths, ["00-inbox/from-phone.md"]);
  assert.equal(gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim(), before);
});

test("receiveRepo is idempotent when already up to date", () => {
  const fx = makeFixture();
  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary" });
  assert.equal(r.status, "up_to_date");
});

function advanceRemoteEdit(fx, relPath, content) {
  const clone = join(fx.dir, `edit-${Math.random().toString(16).slice(2)}`);
  gitRun(fx.dir, ["clone", "-q", fx.remoteRoot, clone]);
  gitRun(clone, ["config", "user.email", "phone@example.com"]);
  gitRun(clone, ["config", "user.name", "phone"]);
  writeAndCommit(clone, relPath, content);
  gitRun(clone, ["push", "-q", "origin", "main"]);
  return gitRun(clone, ["rev-parse", "HEAD"]).trim();
}

test("receiveRepo --merge creates a merge commit when histories diverged and preserves unrelated work", () => {
  const fx = makeFixture();
  writeAndCommit(fx.primaryRoot, "local.md", "local");
  const before = gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim();
  const remote = advanceRemote(fx, "00-inbox/from-phone.md");
  writeFileSync(join(fx.primaryRoot, "README.md"), "# local edit\n");
  writeFileSync(join(fx.primaryRoot, "notes.md"), "untracked\n");

  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary", merge: true });

  assert.equal(r.status, "merged");
  assert.equal(r.previous, before);
  assert.equal(r.remoteCommit, remote);
  const parents = gitRun(fx.primaryRoot, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ");
  assert.equal(parents.length, 3);
  assert.equal(parents[0], r.commit);
  assert.equal(parents[1], before);
  assert.equal(parents[2], remote);
  assert.equal(gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim(), r.commit);
  assert.equal(gitRun(fx.primaryRoot, ["show", "HEAD:00-inbox/from-phone.md"]), "from phone");
  assert.equal(gitRun(fx.primaryRoot, ["show", "HEAD:local.md"]), "local");
  assert.equal(gitRun(fx.primaryRoot, ["show", "HEAD:README.md"]), "# primary\n");
  assert.equal(gitRun(fx.primaryRoot, ["diff", "--cached", "--name-only"]).trim(), "");
  assert.match(gitRun(fx.primaryRoot, ["status", "--porcelain"]), / M README\.md/);
  assert.match(gitRun(fx.primaryRoot, ["status", "--porcelain"]), /\?\? notes\.md/);

  const pushed = pushRepo({ policyPath: fx.policyPath, repo: "primary" });
  assert.equal(pushed.status, "pushed");
  assert.equal(gitRun(fx.remoteRoot, ["rev-parse", "refs/heads/main"]).trim(), r.commit);
});

test("receiveRepo --merge still fast-forwards when the remote is simply ahead", () => {
  const fx = makeFixture();
  const remote = advanceRemote(fx, "00-inbox/from-phone.md");

  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary", merge: true });

  assert.equal(r.status, "received");
  assert.equal(gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim(), remote);
  const parents = gitRun(fx.primaryRoot, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ");
  assert.equal(parents.length, 2);
});

test("receiveRepo --merge reports up_to_date when local is ahead and the remote has nothing new", () => {
  const fx = makeFixture();
  writeAndCommit(fx.primaryRoot, "local.md", "local");
  const before = gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim();

  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary", merge: true });

  assert.equal(r.status, "up_to_date");
  assert.equal(gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim(), before);
});

test("receiveRepo --merge blocks incoming paths overlapping local uncommitted work before merging", () => {
  const fx = makeFixture();
  writeAndCommit(fx.primaryRoot, "local.md", "local");
  const before = gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim();
  mkdirSync(join(fx.primaryRoot, "00-inbox"), { recursive: true });
  writeFileSync(join(fx.primaryRoot, "00-inbox", "from-phone.md"), "local draft");
  advanceRemote(fx, "00-inbox/from-phone.md");

  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary", merge: true });

  assert.equal(r.status, "blocked_local_changes");
  assert.deepEqual(r.paths, ["00-inbox/from-phone.md"]);
  assert.equal(gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim(), before);
  assert.equal(existsSync(join(fx.primaryRoot, ".git", "MERGE_HEAD")), false);
});

test("receiveRepo --merge aborts conflicts and leaves history and index intact", () => {
  const fx = makeFixture();
  writeAndCommit(fx.primaryRoot, "README.md", "# local version\n");
  const before = gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim();
  advanceRemoteEdit(fx, "README.md", "# phone version\n");

  const r = receiveRepo({ policyPath: fx.policyPath, repo: "primary", merge: true });

  assert.equal(r.status, "blocked_conflict");
  assert.deepEqual(r.paths, ["README.md"]);
  assert.equal(gitRun(fx.primaryRoot, ["rev-parse", "HEAD"]).trim(), before);
  assert.equal(existsSync(join(fx.primaryRoot, ".git", "MERGE_HEAD")), false);
  assert.equal(gitRun(fx.primaryRoot, ["diff", "--name-only"]).trim(), "");
  assert.equal(gitRun(fx.primaryRoot, ["diff", "--cached", "--name-only"]).trim(), "");
  assert.equal(gitRun(fx.primaryRoot, ["status", "--porcelain"]).trim(), "?? 90-system/");
});

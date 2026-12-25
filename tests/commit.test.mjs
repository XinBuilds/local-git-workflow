import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { resolveStateDir, readState, writeState, withGlobalLock, LOCK_STALE_MS } from "../src/state.mjs";
import { commitScoped, runGate, syncRepo } from "../src/sync.mjs";
import { parseOwnedManifest, verifyOwnedStaged } from "../src/manifest.mjs";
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

function committedPaths(dir, sha = "HEAD") {
  return gitRun(dir, ["diff-tree", "--no-commit-id", "--name-only", "-r", sha])
    .trim()
    .split("\n")
    .filter(Boolean);
}

function sha256Text(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function writeOwnedManifest(dir, { sessionId = "session-alpha", baseHead, files }) {
  const manifestPath = join(dir, "owned-manifest.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({
      schema_version: 1,
      session_id: sessionId,
      base_head: baseHead,
      files,
    }),
    "utf8",
  );
  return manifestPath;
}

// Builds a temp primary repo (policy host + state dir) and a temp external repo
// on branch `codex/primary-sync-b-lite`, with an external-project scope and an
// optional per-project gate map.
function makeFixture({
  gates = { "demo-app": [["node", "-e", ""]] },
  allowUntracked = [],
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vs-commit-"));
  const primaryRoot = join(dir, "primary-repo");
  const externalRoot = join(dir, "external-repo");
  initRepo(primaryRoot, "main");
  initRepo(externalRoot, "codex/primary-sync-b-lite");
  writeAndCommit(primaryRoot, "README.md", "# primary");
  writeAndCommit(externalRoot, "README.md", "# external");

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
          external: { root: "../../external-repo", remote: "origin", push_branches: ["codex/*"] },
        },
        scopes: {
          "external-project": {
            repo: "external",
            include: ["projects/{project}/**"],
            exclude: ["projects/{project}/**/out/**"],
            allow_untracked: allowUntracked,
          },
        },
        gates: { "external-project": gates },
      },
      null,
      2,
    ),
  );
  return { dir, primaryRoot, externalRoot, policyPath };
}

// Builds a temp primary repo plus one standalone project repository whose
// repository entry declares its default project and owns its gate.
function makeStandaloneFixture({
  gates = {
    "demo-app": [
      ["node", "-e", "process.exit(require('node:fs').existsSync('runtime/a.mjs') ? 0 : 1)"],
    ],
  },
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vs-standalone-"));
  const primaryRoot = join(dir, "primary-repo");
  const projectRoot = join(dir, "demo-repo");
  initRepo(primaryRoot, "main");
  initRepo(projectRoot, "main");
  writeAndCommit(primaryRoot, "README.md", "# primary");
  writeAndCommit(projectRoot, "README.md", "# demo-app");
  writeAndCommit(projectRoot, "runtime/a.mjs", "v1");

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
          "demo-app": {
            root: "../../demo-repo",
            remote: "origin",
            push_branches: ["main"],
            project: "demo-app",
          },
        },
        scopes: {
          "demo-app-project": {
            repo: "demo-app",
            include: ["**"],
            exclude: ["**/out/**"],
            allow_untracked: [],
          },
        },
        gates: { "demo-app-project": gates },
      },
      null,
      2,
    ),
  );
  return { dir, primaryRoot, projectRoot, policyPath };
}

test("commitScoped stages only scope paths and creates one commit", () => {
  const fx = makeFixture();
  writeAndCommit(fx.externalRoot, "projects/demo-app/runtime/a.mjs", "v1");
  writeFileSync(join(fx.externalRoot, "projects/demo-app/runtime/a.mjs"), "v2");
  mkdirSync(join(fx.externalRoot, "projects", "other"), { recursive: true });
  writeFileSync(join(fx.externalRoot, "projects/other/z.mjs"), "other");
  mkdirSync(join(fx.externalRoot, "projects/demo-app/runtime/out"), { recursive: true });
  writeFileSync(join(fx.externalRoot, "projects/demo-app/runtime/out/x.mp4"), "media");

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "external",
    scope: "project",
    project: "demo-app",
  });

  assert.equal(r.status, "committed");
  assert.deepEqual(committedPaths(fx.externalRoot, r.commit), [
    "projects/demo-app/runtime/a.mjs",
  ]);
  assert.equal(gitRun(fx.externalRoot, ["rev-list", "--count", "HEAD"]).trim(), "3");
  assert.equal(gitRun(fx.externalRoot, ["log", "-1", "--format=%s"]).trim(), "git-workflow: external project");

  const state = readState(resolveStateDir(fx.primaryRoot, "primary-sync"));
  assert.equal(state.repo, "external");
  assert.equal(state.scope, "project");
  assert.equal(state.project, "demo-app");
  assert.equal(state.commit, r.commit);
});

test("pre-commit failure restores own staged paths and preserves worktree", () => {
  const fx = makeFixture();
  writeAndCommit(fx.externalRoot, "projects/demo-app/runtime/a.mjs", "v1");

  const hooksDir = join(fx.externalRoot, ".git", "hooks");
  mkdirSync(hooksDir, { recursive: true });
  writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 1\n");
  chmodSync(join(hooksDir, "pre-commit"), 0o755);

  const worktreeFile = join(fx.externalRoot, "projects/demo-app/runtime/a.mjs");
  writeFileSync(worktreeFile, "not lost");
  const before = gitRun(fx.externalRoot, ["rev-parse", "HEAD"]).trim();

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "external",
    scope: "project",
    project: "demo-app",
  });

  assert.equal(r.status, "commit_failed");
  assert.equal(gitRun(fx.externalRoot, ["diff", "--cached", "--name-only"]).trim(), "");
  assert.equal(readFileSync(worktreeFile, "utf8"), "not lost");
  assert.equal(gitRun(fx.externalRoot, ["rev-parse", "HEAD"]).trim(), before);
});

test("external gate failure or missing gate makes no commit", () => {
  {
    const fx = makeFixture({ gates: { "demo-app": [["node", "-e", "process.exit(1)"]] } });
    writeAndCommit(fx.externalRoot, "projects/demo-app/runtime/a.mjs", "v1");
    writeFileSync(join(fx.externalRoot, "projects/demo-app/runtime/a.mjs"), "v2");
    const before = gitRun(fx.externalRoot, ["rev-parse", "HEAD"]).trim();

    const r = commitScoped({
      policyPath: fx.policyPath,
      repo: "external",
      scope: "project",
      project: "demo-app",
    });

    assert.equal(r.status, "blocked");
    assert.equal(r.reason, "GATE_FAILED");
    assert.equal(gitRun(fx.externalRoot, ["rev-parse", "HEAD"]).trim(), before);
  }
  {
    const fx = makeFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
    writeAndCommit(fx.externalRoot, "projects/unconfigured/a.mjs", "v1");
    writeFileSync(join(fx.externalRoot, "projects/unconfigured/a.mjs"), "v2");
    const before = gitRun(fx.externalRoot, ["rev-parse", "HEAD"]).trim();

    const r = commitScoped({
      policyPath: fx.policyPath,
      repo: "external",
      scope: "project",
      project: "unconfigured",
    });

    assert.equal(r.status, "blocked");
    assert.equal(r.reason, "GATE_NOT_CONFIGURED");
    assert.equal(gitRun(fx.externalRoot, ["rev-parse", "HEAD"]).trim(), before);
  }
});

test("commitScoped returns no_changes when nothing is in scope", () => {
  const fx = makeFixture();
  mkdirSync(join(fx.externalRoot, "projects", "demo-app"), { recursive: true });
  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "external",
    scope: "project",
    project: "demo-app",
  });
  assert.equal(r.status, "no_changes");
  assert.equal(gitRun(fx.externalRoot, ["rev-list", "--count", "HEAD"]).trim(), "1");
});

test("standalone project repo commits scoped changes and runs its gate from repo root", () => {
  const fx = makeStandaloneFixture();
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2");
  writeFileSync(join(fx.projectRoot, "untracked.txt"), "not committed");

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
  });

  assert.equal(r.status, "committed");
  assert.deepEqual(committedPaths(fx.projectRoot, r.commit), ["runtime/a.mjs"]);
  assert.equal(gitRun(fx.projectRoot, ["status", "--porcelain"]).trim(), "?? untracked.txt");
  const state = readState(resolveStateDir(fx.primaryRoot, "primary-sync"));
  assert.equal(state.repo, "demo-app");
  assert.equal(state.scope, "project");
  assert.equal(state.project, "demo-app");
});

test("owned manifest commits only listed files and preserves foreign dirty WIP", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  writeAndCommit(fx.projectRoot, "runtime/b.mjs", "b1");
  const baseHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2");
  writeFileSync(join(fx.projectRoot, "runtime/b.mjs"), "foreign-wip");
  writeFileSync(join(fx.projectRoot, "runtime/new.mjs"), "new-file");
  writeFileSync(join(fx.projectRoot, "runtime/foreign-new.mjs"), "foreign-new");
  const manifestPath = writeOwnedManifest(fx.dir, {
    baseHead,
    files: [
      { path: "runtime/a.mjs", before_sha256: sha256Text("v1"), after_sha256: sha256Text("v2") },
      { path: "runtime/new.mjs", before_sha256: null, after_sha256: sha256Text("new-file") },
    ],
  });

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
    ownedManifest: manifestPath,
  });

  assert.equal(r.status, "committed");
  assert.deepEqual(committedPaths(fx.projectRoot, r.commit), ["runtime/a.mjs", "runtime/new.mjs"]);
  assert.equal(gitRun(fx.projectRoot, ["show", "HEAD:runtime/b.mjs"]).trim(), "b1");
  assert.equal(readFileSync(join(fx.projectRoot, "runtime/b.mjs"), "utf8"), "foreign-wip");
  assert.equal(readFileSync(join(fx.projectRoot, "runtime/foreign-new.mjs"), "utf8"), "foreign-new");
  const status = gitRun(fx.projectRoot, ["status", "--porcelain"]);
  assert.ok(status.includes(" M runtime/b.mjs"), status);
  assert.ok(status.includes("?? runtime/foreign-new.mjs"), status);
  assert.ok(!status.includes("runtime/a.mjs"), status);
  assert.ok(!status.includes("runtime/new.mjs"), status);
  const state = readState(resolveStateDir(fx.primaryRoot, "primary-sync"));
  assert.equal(state.sessionId, "session-alpha");
  assert.deepEqual(state.ownedPaths, ["runtime/a.mjs", "runtime/new.mjs"]);
});

test("owned manifest stays valid when another commit advances HEAD after baseline", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  writeAndCommit(fx.projectRoot, "runtime/other.mjs", "o1");
  const baseHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2");
  const manifestPath = writeOwnedManifest(fx.dir, {
    baseHead,
    files: [{ path: "runtime/a.mjs", before_sha256: sha256Text("v1"), after_sha256: sha256Text("v2") }],
  });
  writeFileSync(join(fx.projectRoot, "runtime/other.mjs"), "o2");
  gitRun(fx.projectRoot, ["add", "runtime/other.mjs"]);
  gitRun(fx.projectRoot, ["commit", "-q", "-m", "other session commit"]);

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
    ownedManifest: manifestPath,
  });

  assert.equal(r.status, "committed");
  assert.deepEqual(committedPaths(fx.projectRoot, r.commit), ["runtime/a.mjs"]);
  assert.equal(gitRun(fx.projectRoot, ["show", "HEAD:runtime/a.mjs"]).trim(), "v2");
  assert.equal(gitRun(fx.projectRoot, ["show", "HEAD:runtime/other.mjs"]).trim(), "o2");
});

test("owned manifest supports deleting a tracked file", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  const baseHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();
  rmSync(join(fx.projectRoot, "runtime/a.mjs"));
  const manifestPath = writeOwnedManifest(fx.dir, {
    baseHead,
    files: [{ path: "runtime/a.mjs", before_sha256: sha256Text("v1"), after_sha256: null }],
  });

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
    ownedManifest: manifestPath,
  });

  assert.equal(r.status, "committed");
  assert.deepEqual(committedPaths(fx.projectRoot, r.commit), ["runtime/a.mjs"]);
  assert.equal(gitRun(fx.projectRoot, ["ls-tree", "--name-only", "HEAD", "runtime/a.mjs"]).trim(), "");
  assert.equal(gitRun(fx.projectRoot, ["status", "--porcelain"]).trim(), "");
});

test("owned manifest blocks when content no longer matches the reviewed snapshot", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  const baseHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2");
  const manifestPath = writeOwnedManifest(fx.dir, {
    baseHead,
    files: [{ path: "runtime/a.mjs", before_sha256: sha256Text("v1"), after_sha256: sha256Text("v2") }],
  });
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "changed-by-another-session");
  const beforeHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
    ownedManifest: manifestPath,
  });

  assert.equal(r.status, "blocked");
  assert.equal(r.reason, "FOREIGN_CHANGE_DETECTED");
  assert.equal(r.path, "runtime/a.mjs");
  assert.equal(gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim(), beforeHead);
  assert.equal(gitRun(fx.projectRoot, ["diff", "--cached", "--name-only"]).trim(), "");
  assert.equal(readFileSync(join(fx.projectRoot, "runtime/a.mjs"), "utf8"), "changed-by-another-session");
});

test("owned manifest rejects a mismatched baseline and out-of-scope paths", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  const baseHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2");
  const badBase = writeOwnedManifest(fx.dir, {
    baseHead,
    files: [{ path: "runtime/a.mjs", before_sha256: sha256Text("not-v1"), after_sha256: sha256Text("v2") }],
  });
  const badBaseResult = commitScoped({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
    ownedManifest: badBase,
  });
  assert.equal(badBaseResult.status, "blocked");
  assert.equal(badBaseResult.reason, "OWNED_MANIFEST_BASE_INVALID");

  const external = makeFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  writeFileSync(join(external.externalRoot, "README.md"), "dirty");
  const outOfScope = writeOwnedManifest(external.dir, {
    baseHead: gitRun(external.externalRoot, ["rev-parse", "HEAD"]).trim(),
    files: [{ path: "README.md", before_sha256: sha256Text("# external"), after_sha256: sha256Text("dirty") }],
  });
  const outOfScopeResult = commitScoped({
    policyPath: external.policyPath,
    repo: "external",
    scope: "project",
    project: "demo-app",
    ownedManifest: outOfScope,
  });
  assert.equal(outOfScopeResult.status, "blocked");
  assert.equal(outOfScopeResult.reason, "OWNED_PATH_OUT_OF_SCOPE");
});

test("owned manifest is revalidated after the scope gate runs", () => {
  const fx = makeStandaloneFixture({
    gates: {
      "demo-app": [
        ["node", "-e", "require('node:fs').writeFileSync('runtime/a.mjs', 'changed-by-gate')"],
      ],
    },
  });
  const baseHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2");
  const manifestPath = writeOwnedManifest(fx.dir, {
    baseHead,
    files: [{ path: "runtime/a.mjs", before_sha256: sha256Text("v1"), after_sha256: sha256Text("v2") }],
  });
  const beforeHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
    ownedManifest: manifestPath,
  });

  assert.equal(r.status, "blocked");
  assert.equal(r.reason, "FOREIGN_CHANGE_DETECTED");
  assert.equal(gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim(), beforeHead);
  assert.equal(gitRun(fx.projectRoot, ["diff", "--cached", "--name-only"]).trim(), "");
});

test("invalid owned manifest blocks without staging or committing", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2");
  const manifestPath = join(fx.dir, "broken-manifest.json");
  writeFileSync(manifestPath, "{broken", "utf8");
  const beforeHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
    ownedManifest: manifestPath,
  });

  assert.equal(r.status, "blocked");
  assert.equal(r.reason, "OWNED_MANIFEST_INVALID");
  assert.equal(gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim(), beforeHead);
  assert.equal(gitRun(fx.projectRoot, ["diff", "--cached", "--name-only"]).trim(), "");
  assert.equal(readFileSync(join(fx.projectRoot, "runtime/a.mjs"), "utf8"), "v2");
});

test("verifyOwnedStaged detects a staged blob that differs from the reviewed after hash", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  const baseHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();
  const manifest = parseOwnedManifest({
    schema_version: 1,
    session_id: "session-alpha",
    base_head: baseHead,
    files: [
      { path: "runtime/a.mjs", before_sha256: sha256Text("v1"), after_sha256: sha256Text("v2") },
    ],
  });
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v3");
  gitRun(fx.projectRoot, ["add", "runtime/a.mjs"]);

  const r = verifyOwnedStaged({
    repoRoot: fx.projectRoot,
    manifest,
    paths: ["runtime/a.mjs"],
  });

  assert.equal(r.ok, false);
  assert.equal(r.reason, "FOREIGN_CHANGE_DETECTED");
  assert.equal(r.path, "runtime/a.mjs");
});

test("syncRepo pushes a standalone project repo to its own main remote", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  const remoteRoot = join(fx.dir, "demo-remote.git");
  mkdirSync(remoteRoot, { recursive: true });
  gitRun(remoteRoot, ["init", "-q", "--bare", "-b", "main"]);
  gitRun(fx.projectRoot, ["remote", "add", "origin", remoteRoot]);
  gitRun(fx.projectRoot, ["push", "-q", "-u", "origin", "main"]);
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2");

  const r = syncRepo({
    policyPath: fx.policyPath,
    repo: "demo-app",
    scope: "project",
    push: true,
    stateDir: join(fx.dir, "state"),
  });

  assert.equal(r.status, "pushed");
  assert.equal(
    gitRun(remoteRoot, ["rev-parse", "main"]).trim(),
    gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim(),
  );
});

test("syncRepo push blocks an external project with no configured gate", () => {
  const fx = makeFixture({ gates: {} });
  const remoteRoot = join(fx.dir, "remote.git");
  mkdirSync(remoteRoot, { recursive: true });
  gitRun(remoteRoot, ["init", "-q", "--bare", "-b", "codex/primary-sync-b-lite"]);
  gitRun(fx.externalRoot, ["remote", "add", "origin", remoteRoot]);
  gitRun(fx.externalRoot, ["push", "-q", "-u", "origin", "codex/primary-sync-b-lite"]);
  writeAndCommit(fx.externalRoot, "projects/unconfigured/a.mjs", "v1");
  const remoteBefore = gitRun(remoteRoot, ["rev-parse", "codex/primary-sync-b-lite"]).trim();

  const r = syncRepo({
    policyPath: fx.policyPath,
    repo: "external",
    scope: "project",
    project: "unconfigured",
    push: true,
    stateDir: join(fx.dir, "state"),
  });

  assert.equal(r.status, "blocked");
  assert.equal(r.reason, "GATE_NOT_CONFIGURED");
  assert.equal(gitRun(remoteRoot, ["rev-parse", "codex/primary-sync-b-lite"]).trim(), remoteBefore);
});

test("STAGE_FAILED restores paths partially staged before git add failed", () => {
  const fx = makeFixture({
    gates: {
      "demo-app": [
        ["node", "-e", "require('node:fs').appendFileSync('.gitignore', 'new.log\\n')"],
      ],
    },
    allowUntracked: ["projects/{project}/**/*.log"],
  });
  writeAndCommit(fx.externalRoot, "projects/demo-app/runtime/a.mjs", "v1");
  writeFileSync(join(fx.externalRoot, "projects/demo-app/runtime/a.mjs"), "v2");
  writeFileSync(join(fx.externalRoot, "projects/demo-app/runtime/new.log"), "log");

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "external",
    scope: "project",
    project: "demo-app",
  });

  assert.equal(r.status, "blocked");
  assert.equal(r.reason, "STAGE_FAILED");
  assert.equal(gitRun(fx.externalRoot, ["diff", "--cached", "--name-only"]).trim(), "");
  assert.equal(readFileSync(join(fx.externalRoot, "projects/demo-app/runtime/a.mjs"), "utf8"), "v2");
});

test("pre-staged unrelated index blocks without unstaging user work", () => {
  const fx = makeFixture();
  writeAndCommit(fx.externalRoot, "projects/demo-app/runtime/a.mjs", "v1");
  writeFileSync(join(fx.externalRoot, "README.md"), "user staged content");
  gitRun(fx.externalRoot, ["add", "README.md"]);
  writeFileSync(join(fx.externalRoot, "projects/demo-app/runtime/a.mjs"), "v2");
  const before = gitRun(fx.externalRoot, ["rev-parse", "HEAD"]).trim();

  const r = commitScoped({
    policyPath: fx.policyPath,
    repo: "external",
    scope: "project",
    project: "demo-app",
  });

  assert.equal(r.status, "blocked");
  assert.equal(r.reason, "INDEX_NOT_CLEAN");
  assert.equal(gitRun(fx.externalRoot, ["diff", "--cached", "--name-only"]).trim(), "README.md");
  assert.equal(gitRun(fx.externalRoot, ["rev-parse", "HEAD"]).trim(), before);
});

test("resolveStateDir resolves the repo git dir and stays out of git status", () => {
  const fx = makeFixture();
  const stateDir = resolveStateDir(fx.primaryRoot);
  assert.equal(stateDir, join(fx.primaryRoot, ".git", "git-workflow"));
  writeState(stateDir, { repo: "external", scope: "project" });
  const status = gitRun(fx.primaryRoot, ["status", "--porcelain"]);
  assert.ok(!status.includes("git-workflow"), "state dir must not appear in git status");
});

test("withGlobalLock acquires, releases, blocks fresh locks, and steals stale locks", () => {
  const fx = makeFixture();
  const stateDir = join(fx.primaryRoot, ".git", "primary-sync");

  let ran = false;
  withGlobalLock(stateDir, () => {
    ran = true;
  });
  assert.equal(ran, true);
  assert.equal(existsSync(join(stateDir, "lock")), false);

  mkdirSync(join(stateDir, "lock"), { recursive: true });
  try {
    withGlobalLock(stateDir, () => {});
    assert.fail("expected LOCK_HELD");
  } catch (err) {
    assert.equal(err.code, "LOCK_HELD");
  }
  rmSync(join(stateDir, "lock"), { recursive: true, force: true });

  mkdirSync(join(stateDir, "lock"), { recursive: true });
  const stale = new Date(Date.now() - LOCK_STALE_MS - 60_000);
  utimesSync(join(stateDir, "lock"), stale, stale);
  let ran2 = false;
  withGlobalLock(stateDir, () => {
    ran2 = true;
  });
  assert.equal(ran2, true);
  assert.equal(existsSync(join(stateDir, "lock")), false);
});

test("readState returns undefined before any write and round-trips after", () => {
  const fx = makeFixture();
  const stateDir = join(fx.primaryRoot, ".git", "primary-sync");
  assert.equal(readState(stateDir), undefined);
  const saved = { repo: "external", scope: "project", project: "demo-app", commit: "abc123" };
  writeState(stateDir, saved);
  assert.deepEqual(readState(stateDir), saved);
});

test("writeState replaces state atomically and preserves the old file on rename failure", () => {
  const fx = makeFixture();
  const stateDir = join(fx.primaryRoot, ".git", "primary-sync");
  const first = { repo: "external", scope: "project" };
  const second = { repo: "external", scope: "project", commit: "new" };
  writeState(stateDir, first);
  const statePath = join(stateDir, "state.json");
  const before = readFileSync(statePath, "utf8");
  const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });

  assert.throws(
    () => writeState(stateDir, second, {
      fsOps: {
        renameSync() {
          throw denied;
        },
      },
    }),
    (err) => err === denied,
  );
  assert.equal(readFileSync(statePath, "utf8"), before);
  assert.deepEqual(readdirSync(stateDir), ["state.json"]);

  writeState(stateDir, second);
  assert.deepEqual(readState(stateDir), second);
  assert.deepEqual(readdirSync(stateDir), ["state.json"]);
});

test("sync refuses before Git writes when state_dir cannot be created", () => {
  const fx = makeStandaloneFixture({ gates: { "demo-app": [["node", "-e", ""]] } });
  writeFileSync(join(fx.primaryRoot, ".git", "primary-sync"), "occupied", "utf8");
  writeFileSync(join(fx.projectRoot, "runtime/a.mjs"), "v2", "utf8");
  const beforeHead = gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim();
  const beforeStatus = gitRun(fx.projectRoot, ["status", "--porcelain"]);

  const r = runCli([
    "sync", "--policy", fx.policyPath, "--repo", "demo-app", "--scope", "project", "--reviewed",
  ]);

  assert.equal(r.exitCode, 2);
  assert.deepEqual(r.sync, []);
  assert.equal(gitRun(fx.projectRoot, ["rev-parse", "HEAD"]).trim(), beforeHead);
  assert.equal(gitRun(fx.projectRoot, ["status", "--porcelain"]), beforeStatus);
});

test("withGlobalLock releases its lock when the callback throws", () => {
  const fx = makeFixture();
  const stateDir = join(fx.primaryRoot, ".git", "primary-sync");
  assert.throws(() => withGlobalLock(stateDir, () => {
    throw new Error("failure inside lock");
  }), /failure inside lock/);
  assert.equal(existsSync(join(stateDir, "lock")), false);
});

test("runGate reports non-zero codes and spawn errors", () => {
  assert.equal(runGate(["node", "-e", "process.exit(7)"], tmpdir()).code, 7);
  const missing = runGate(["definitely-not-a-real-cmd-xyz"], tmpdir());
  assert.notEqual(missing.code, 0);
  assert.notEqual(missing.stderr, "");
});

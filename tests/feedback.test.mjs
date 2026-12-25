import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { formatCliFailure } from "../src/feedback.mjs";

const BIN = fileURLToPath(new URL("../bin/git-workflow.mjs", import.meta.url));

function makeDirtyRepo() {
  const root = mkdtempSync(join(tmpdir(), "gw-feedback-"));
  const repo = join(root, "app");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["-C", repo, "init", "-q", "-b", "main"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "test"]);
  writeFileSync(join(repo, "README.md"), "# app\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "initial"]);
  writeFileSync(join(repo, "README.md"), "# app v2\n");
  const policyPath = join(repo, "git-workflow.config.json");
  writeFileSync(policyPath, JSON.stringify({
    schema_version: 2,
    state_dir: ".git/git-workflow",
    repos: { app: { root: ".", remote: "origin", push_branches: ["main"], project: "app" } },
    scopes: { "app-project": { repo: "app", include: ["**"], exclude: [], allow_untracked: [] } },
    gates: { "app-project": { app: [["node", "-e", ""]] } },
  }, null, 2));
  return { root, repo, policyPath };
}

test("human CLI errors state what happened, what changed, and the next step", () => {
  const unknown = spawnSync(process.execPath, [BIN, "not-a-command"], { encoding: "utf8" });
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout.trim(), "");
  assert.match(unknown.stderr, /Error:/);
  assert.match(unknown.stderr, /Changed: nothing/);
  assert.match(unknown.stderr, /Next:/);
  assert.match(unknown.stderr, /unknown command/);
});

test("REVIEW_REQUIRED error says nothing was changed", () => {
  const fx = makeDirtyRepo();
  try {
    const result = spawnSync(process.execPath, [
      BIN, "sync", "--repo", "app", "--scope", "project", "--policy", fx.policyPath,
    ], { encoding: "utf8", cwd: fx.repo });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /REVIEW_REQUIRED/);
    assert.match(result.stderr, /Changed: nothing/);
    assert.match(result.stderr, /Next:.*--reviewed/i);
    assert.equal(result.stdout.trim(), "");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("--json keeps structured CLI errors and omits human text", () => {
  const result = spawnSync(process.execPath, [BIN, "not-a-command", "--json"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.equal(result.stderr.trim(), "");
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.exitCode, 2);
  assert.match(payload.reason, /unknown command/);
});

test("blocked conflict abort failure does not claim rollback succeeded", () => {
  const reason = "merge produced conflicts and automatic abort failed; resolve the merge manually";
  const text = formatCliFailure({
    exitCode: 1,
    reason,
    sync: [{ status: "blocked_conflict", reason }],
  }, "receive");
  assert.match(text, /abort failed/i);
  assert.match(text, /Detail:.*merge produced conflicts/);
  assert.doesNotMatch(text, /Changed: nothing/i);
  assert.match(text, /inspect/i);
});

test("unclassified failures do not claim that nothing changed", () => {
  const text = formatCliFailure({
    exitCode: 2,
    reason: "cannot write manifest: EACCES",
  }, "manifest");
  assert.doesNotMatch(text, /Changed: nothing/i);
  assert.match(text, /Changed: not verified/i);
});

test("triage failures use the three-part human error", () => {
  const result = spawnSync(process.execPath, [BIN, "triage", "--bad"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Error:/);
  assert.match(result.stderr, /Changed:/);
  assert.match(result.stderr, /Next:/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { inventoryRepo } from "../src/triage.mjs";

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

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "gw-triage-"));
  gitRun(dir, ["init", "-q", "-b", "main"]);
  gitRun(dir, ["config", "user.email", "test@example.com"]);
  gitRun(dir, ["config", "user.name", "test"]);
  const file = join(dir, "src/a.mjs");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "v1");
  gitRun(dir, ["add", "src/a.mjs"]);
  gitRun(dir, ["commit", "-q", "-m", "add a"]);
  writeFileSync(file, "v2");
  writeFileSync(join(dir, "draft.txt"), "untracked");
  return dir;
}

test("inventoryRepo reports state read-only", () => {
  const dir = makeRepo();
  const before = gitRun(dir, ["status", "--porcelain=v1"]).trim();
  const report = inventoryRepo(dir, { nestedDepth: 0 });

  assert.equal(report.branch, "main");
  assert.equal(report.counts.unstaged, 1);
  assert.equal(report.counts.untracked, 1);
  assert.equal(report.entries.find((e) => e.path === "draft.txt").kind, "untracked");
  assert.equal(gitRun(dir, ["status", "--porcelain=v1"]).trim(), before);
});

test("git-workflow triage --json emits parseable inventory without mutation", () => {
  const dir = makeRepo();
  const bin = fileURLToPath(new URL("../bin/git-workflow.mjs", import.meta.url));
  const r = spawnSync(process.execPath, [bin, "triage", "--json", dir], { encoding: "utf8" });

  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(canonicalPath(parsed[0].repo), canonicalPath(dir));
  assert.equal(parsed[0].counts.entries, 2);
});

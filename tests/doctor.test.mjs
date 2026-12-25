import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runCli } from "../src/cli.mjs";
import { formatDoctorReport, runDoctor } from "../src/doctor.mjs";

const BIN = fileURLToPath(new URL("../bin/git-workflow.mjs", import.meta.url));

function makePolicy() {
  const root = mkdtempSync(join(tmpdir(), "gw-doctor-"));
  const policyPath = join(root, "git-workflow.config.json");
  writeFileSync(policyPath, JSON.stringify({
    schema_version: 2,
    state_dir: ".git/git-workflow",
    repos: { app: { root: ".", remote: "origin", push_branches: ["main"], project: "app" } },
    scopes: { "app-project": { repo: "app", include: ["**"], exclude: [] } },
    gates: {},
  }, null, 2));
  return { root, policyPath };
}

test("doctor reports runtime, Git, platform and policy as healthy", () => {
  const fx = makePolicy();
  try {
    const result = runDoctor(
      { nodeVersion: "20.11.0", platform: "darwin", cwd: fx.root, policy: fx.policyPath },
      { gitCheck: () => ({ status: 0, stdout: "git version 2.45.2\n" }) },
    );
    assert.equal(result.exitCode, 0);
    assert.equal(result.command, "doctor");
    assert.equal(result.status, "ok");
    const byId = Object.fromEntries(result.checks.map((item) => [item.id, item]));
    assert.equal(byId.node.status, "ok");
    assert.match(byId.node.detail, /20\.11\.0/);
    assert.equal(byId.git.status, "ok");
    assert.match(byId.git.detail, /2\.45\.2/);
    assert.equal(byId.platform.status, "ok");
    assert.equal(byId.policy.status, "ok");
    assert.match(formatDoctorReport(result), /Node: ok/);
    assert.match(formatDoctorReport(result), /Policy: ok/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("doctor blocks old Node and missing Git with next steps", () => {
  const result = runDoctor(
    { nodeVersion: "18.19.0", platform: "win32" },
    { gitCheck: () => ({ status: null, error: new Error("spawnSync git ENOENT") }) },
  );
  assert.equal(result.exitCode, 1);
  assert.equal(result.status, "blocked");
  const byId = Object.fromEntries(result.checks.map((item) => [item.id, item]));
  assert.equal(byId.node.status, "fail");
  assert.match(byId.node.next, /Node\.js 20/);
  assert.equal(byId.git.status, "fail");
  assert.match(byId.git.next, /Git/);
  assert.equal(byId.platform.status, "warn");
  assert.match(byId.platform.detail, /not yet verified/i);
});

test("doctor reports a missing or invalid policy as blocked", () => {
  const fx = makePolicy();
  try {
    const missing = runDoctor(
      { nodeVersion: "20.11.0", platform: "linux", policy: join(fx.root, "missing.json") },
      { gitCheck: () => ({ status: 0, stdout: "git version 2.45.2\n" }) },
    );
    assert.equal(missing.exitCode, 1);
    const missingPolicy = missing.checks.find((item) => item.id === "policy");
    assert.equal(missingPolicy.status, "fail");
    assert.match(missingPolicy.next, /--policy|policy file/i);

    writeFileSync(fx.policyPath, "{bad json", "utf8");
    const invalid = runDoctor(
      { nodeVersion: "20.11.0", platform: "linux", policy: fx.policyPath },
      { gitCheck: () => ({ status: 0, stdout: "git version 2.45.2\n" }) },
    );
    assert.equal(invalid.exitCode, 1);
    assert.equal(invalid.checks.find((item) => item.id === "policy").status, "fail");
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

test("git-workflow doctor emits readable text and parseable JSON", () => {
  const text = spawnSync(process.execPath, [BIN, "doctor"], { encoding: "utf8" });
  assert.equal(text.status, 0, text.stderr + text.stdout);
  assert.match(text.stdout, /Node: ok/);
  assert.match(text.stdout, /Git: ok/);

  const json = spawnSync(process.execPath, [BIN, "doctor", "--json"], { encoding: "utf8" });
  assert.equal(json.status, 0, json.stderr + json.stdout);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.exitCode, 0);
  assert.equal(payload.command, "doctor");
  assert.equal(payload.status, "ok");
  assert.ok(payload.checks.some((item) => item.id === "node"));
});

test("doctor CLI passes --policy through and rejects unrelated flags", () => {
  const fx = makePolicy();
  try {
    let seen;
    const result = runCli(["doctor", "--policy", fx.policyPath, "--json"], {
      doctor: (options) => {
        seen = options;
        return { exitCode: 0, command: "doctor", status: "ok", checks: [] };
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(seen.policy, fx.policyPath);

    const bad = runCli(["doctor", "--push"]);
    assert.equal(bad.exitCode, 2);
    assert.match(bad.reason, /doctor does not accept/);
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const INSTALL = path.join(ROOT, "scripts", "install.mjs");
const PACKAGE_VERSION = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
const IS_WINDOWS = process.platform === "win32";
const dir = mkdtempSync(path.join(tmpdir(), "gw-smoke-install-"));
const binDir = path.join(dir, "bin");
const skillsDir = path.join(dir, "skills");

function withPath(extraDir) {
  const env = { ...process.env };
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  env[key] = `${extraDir}${path.delimiter}${env[key] ?? ""}`;
  return env;
}

function runInstall(args, options = {}) {
  const result = spawnSync(process.execPath, [INSTALL, ...args], {
    encoding: "utf8",
    ...options,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result;
}

function runInstalled(args, env) {
  const result = spawnSync("git-workflow", args, {
    encoding: "utf8",
    env,
    shell: IS_WINDOWS,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  return result;
}

try {
  runInstall(["--bin-dir", binDir, "--skills-dir", skillsDir]);
  const cliPath = path.join(binDir, IS_WINDOWS ? "git-workflow.cmd" : "git-workflow");
  const skillPath = path.join(skillsDir, "triaging-local-git-changes");
  assert.equal(existsSync(cliPath), true, `missing installed CLI: ${cliPath}`);
  assert.equal(existsSync(path.join(skillPath, "SKILL.md")), true, `missing installed Skill: ${skillPath}`);
  if (!IS_WINDOWS) {
    assert.equal(lstatSync(cliPath).isSymbolicLink(), true);
    assert.equal(lstatSync(skillPath).isSymbolicLink(), true);
  }

  const env = withPath(binDir);
  const check = runInstall(
    ["--check", "--bin-dir", binDir, "--skills-dir", skillsDir, "--json"],
    { env },
  );
  assert.equal(JSON.parse(check.stdout).ok, true);
  assert.equal(JSON.parse(runInstalled(["doctor", "--json"], env).stdout).command, "doctor");
  const version = JSON.parse(runInstalled(["--version", "--json"], env).stdout);
  assert.equal(version.command, "version");
  assert.equal(version.version, PACKAGE_VERSION);
  console.log(`Install smoke passed on ${process.platform}.`);
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

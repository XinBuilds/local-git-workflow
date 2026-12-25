import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { MIN_NODE_MAJOR } from "../src/environment.mjs";

test("package.json engines.node matches the runtime minimum definition", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const pkg = JSON.parse(readFileSync(`${root}package.json`, "utf8"));
  assert.equal(pkg.engines?.node, `>=${MIN_NODE_MAJOR}`);
});

test("CI matrix covers Ubuntu, macOS and Windows on Node 20 and 22", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const workflow = readFileSync(`${root}.github/workflows/test.yml`, "utf8");
  for (const entry of ["ubuntu-latest", "macos-15-intel", "windows-latest", "20", "22"]) {
    assert.ok(workflow.includes(entry), `CI matrix must include ${entry}`);
  }
  assert.match(workflow, /scripts\/smoke-install\.mjs/);
  assert.equal(existsSync(`${root}scripts/smoke-install.mjs`), true);
});

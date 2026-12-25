import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/git-workflow.mjs", import.meta.url));

function normalizeNewlines(value) {
  return value.replaceAll("\r\n", "\n");
}

function markdownFiles(relativeDir) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const target = join(dir, name);
      if (statSync(target).isDirectory()) walk(target);
      else if (name.endsWith(".md")) files.push(target);
    }
  };
  walk(join(ROOT, relativeDir));
  return files;
}

test("public product does not include a Vault adapter or vault subcommand", () => {
  assert.equal(existsSync(`${ROOT}adapters/vault`), false);
  const bin = readFileSync(`${ROOT}bin/git-workflow.mjs`, "utf8");
  assert.equal(bin.includes("vault"), false);
  const result = spawnSync(process.execPath, [BIN, "vault", "--json"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  const payload = JSON.parse(result.stdout.trim().split("\n").at(-1));
  assert.match(payload.reason, /unknown command: vault/);
});

test("generic core has no Vault-specific policy or state fallback", () => {
  for (const file of ["src/policy.mjs", "src/state.mjs", "src/sync.mjs"]) {
    const source = readFileSync(`${ROOT}${file}`, "utf8");
    assert.equal(/repoKey\s*===\s*["']vault["']/.test(source), false, file);
    assert.equal(source.includes("vault-sync:"), false, file);
    assert.equal(source.includes(".git/vault-sync"), false, file);
  }
});

test("installer only requires the generic CLI and Skill", () => {
  const installer = readFileSync(`${ROOT}scripts/install.mjs`, "utf8");
  assert.equal(installer.includes("adapters/vault"), false);
  assert.equal(installer.includes("Vault"), false);
});

test("public README, docs and Skill contain no host-only closeout commands or state paths", () => {
  const files = [
    join(ROOT, "README.md"),
    join(ROOT, "README.en.md"),
    join(ROOT, "CHANGELOG.md"),
    join(ROOT, "CONTRIBUTING.md"),
    join(ROOT, "SECURITY.md"),
    join(ROOT, "LICENSE"),
    ...markdownFiles("docs"),
    ...markdownFiles("skills"),
  ];
  const forbidden = [
    ["Vault name", /\bvault\b/i],
    ["--sync-scope", /--sync-scope\b/],
    ["--doc-reviewed", /--doc-reviewed\b/],
    ["state shard", /\bstate shard\b/i],
    ["handoff", /\bhandoff\b/i],
    ["Vault state path", /closeout-runs|doc-consistency|\bvault-session-|\bvault-sync\b/i],
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const [label, pattern] of forbidden) {
      assert.equal(pattern.test(source), false, `${file} contains ${label}`);
    }
  }
});

test("package and changelog publish the current breaking-change version", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  assert.equal(pkg.version, "0.10.0");
  assert.match(changelog, /^## 0\.10\.0 — 2026-12-25$/m);
  assert.doesNotMatch(changelog, /^## Unreleased$/m);
});

test("license, collaboration and release policy match the accepted P4 decision", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.private, true);
  assert.equal(pkg.license, "SEE LICENSE IN LICENSE");

  const license = normalizeNewlines(readFileSync(join(ROOT, "LICENSE"), "utf8"));
  assert.match(
    license,
    /^MIT \+ No Capture License \(MITNC-1\.1\)\nSPDX-License-Identifier: LicenseRef-MITNC-1\.1\nSource-Available License \(Not OSI Open Source\)\n\nCopyright \(c\) 2026 XinBuilds\n/,
  );
  assert.doesNotMatch(license, /Copyright \(c\) 2026 The Shop/);

  const skill = normalizeNewlines(
    readFileSync(join(ROOT, "skills/triaging-local-git-changes/SKILL.md"), "utf8"),
  );
  assert.match(skill, /^license: LicenseRef-MITNC-1\.1$/m);

  const contributing = readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8");
  assert.match(contributing, /issues/i);
  assert.match(contributing, /code pull requests/i);

  const security = readFileSync(join(ROOT, "SECURITY.md"), "utf8");
  assert.match(security, /GitHub private vulnerability reporting/i);
  assert.match(security, /no (?:guaranteed|fixed).*response/i);

  const versioning = readFileSync(join(ROOT, "docs/versioning.md"), "utf8");
  for (const requirement of ["Semantic Versioning", "CHANGELOG.md", "0.x", "No LTS"]) {
    assert.ok(versioning.includes(requirement), `versioning policy must mention ${requirement}`);
  }

  for (const file of ["README.md", "README.en.md"]) {
    const readme = readFileSync(join(ROOT, file), "utf8");
    for (const target of ["LICENSE", "CONTRIBUTING.md", "SECURITY.md", "docs/versioning.md", "MITNC-1.1"]) {
      assert.ok(readme.includes(target), `${file} must link or mention ${target}`);
    }
  }
});

test("CLI and bundled Skill publish the same version as the package", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const skill = normalizeNewlines(
    readFileSync(join(ROOT, "skills/triaging-local-git-changes/SKILL.md"), "utf8"),
  );
  const frontmatter = skill.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
  const skillVersion = frontmatter.match(/^  version: "([^"]+)"$/m)?.[1];
  assert.equal(skillVersion, pkg.version);

  const text = spawnSync(process.execPath, [BIN, "--version"], { encoding: "utf8" });
  assert.equal(text.status, 0, text.stderr + text.stdout);
  assert.equal(text.stdout.trim(), `git-workflow ${pkg.version}`);

  const json = spawnSync(process.execPath, [BIN, "--version", "--json"], { encoding: "utf8" });
  assert.equal(json.status, 0, json.stderr + json.stdout);
  assert.deepEqual(JSON.parse(json.stdout), {
    exitCode: 0,
    command: "version",
    status: "ok",
    version: pkg.version,
  });
});

test("English README and quick start expose first-use and recovery commands", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  const readmeEn = readFileSync(join(ROOT, "README.en.md"), "utf8");
  const quickstart = readFileSync(join(ROOT, "docs/quickstart.md"), "utf8");
  const skill = readFileSync(join(ROOT, "skills/triaging-local-git-changes/SKILL.md"), "utf8");

  assert.match(readme, /README\.en\.md/);
  assert.match(readmeEn, /README\.md/);
  assert.match(readmeEn, /docs\/quickstart\.md/);
  for (const command of [
    "node scripts/install.mjs",
    "git-workflow --version",
    "git-workflow doctor",
    "--plan",
    "--reviewed",
    "--push",
    "manifest",
    "--owned-manifest",
    "--no-verify",
    "FOREIGN_CHANGE_DETECTED",
    "blocked_conflict",
  ]) {
    assert.ok(quickstart.includes(command), `quick start must mention ${command}`);
  }
  for (const failureField of ["Error", "Changed", "Next"]) {
    assert.ok(quickstart.includes(failureField), `quick start must document ${failureField}`);
    assert.ok(skill.includes(failureField), `Skill must document ${failureField}`);
  }
  assert.match(skill, /## Failure recovery/);
  for (const boundary of ["--push", "--no-verify", "owned manifest", "single-writer"]) {
    assert.match(skill, new RegExp(boundary, "i"), `Skill must document ${boundary}`);
  }
});

test("Windows is documented as unverified and not supported despite windows-latest CI", () => {
  for (const file of ["README.md", "README.en.md", "docs/quickstart.md", "docs/versioning.md"]) {
    const source = normalizeNewlines(readFileSync(join(ROOT, file), "utf8"));
    assert.match(source, /Windows 10\/11/, `${file} must name Windows 10/11`);
    assert.match(source, /windows-latest/, `${file} must distinguish CI from real-machine verification`);
    assert.match(
      source,
      /(?:not claimed as supported|not supported|unverified target|未实测|尚未完成 Windows 10\/11 实机验证|不声明支持)/i,
      `${file} must keep Windows outside the supported scope`,
    );
  }
});

test("architecture documents the host adapter options exposed by core", () => {
  const architecture = readFileSync(join(ROOT, "docs/architecture.md"), "utf8");
  for (const option of ["commitPrefix", "defaultStateDir", "stateDir", "extraLocks", "ownedManifest"]) {
    assert.match(architecture, new RegExp(`\`${option}\``), `architecture must document ${option}`);
  }
  assert.doesNotMatch(architecture, /状态目录优先使用策略 `state_dir`/);
});

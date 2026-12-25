import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkInstall, executePlan, planInstall } from "../scripts/install-lib.mjs";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const INSTALL = join(ROOT, "scripts", "install.mjs");
const SOURCE_CLI = join(ROOT, "bin", "git-workflow.mjs");
const SOURCE_SKILL = join(ROOT, "skills", "triaging-local-git-changes");
const IS_WINDOWS = process.platform === "win32";

function installedCliPath(binDir) {
  return join(binDir, IS_WINDOWS ? "git-workflow.cmd" : "git-workflow");
}

function runInstalledCli(target, args = []) {
  return spawnSync(target, args, {
    encoding: "utf8",
    shell: IS_WINDOWS,
  });
}

function tempInstallPaths() {
  const root = mkdtempSync(join(tmpdir(), "gw-install-"));
  return {
    root,
    binDir: join(root, "bin"),
    skillsDir: join(root, "skills"),
    cleanup() { rmSync(root, { recursive: true, force: true }); },
  };
}

function runInstall(args, env = process.env) {
  return spawnSync(process.execPath, [INSTALL, ...args], { encoding: "utf8", env });
}

test("installer links generic CLI and Skill idempotently", () => {
  const fx = tempInstallPaths();
  try {
    const args = ["--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir];
    const first = runInstall(args);
    assert.equal(first.status, 0, first.stderr + first.stdout);
    const cliTarget = installedCliPath(fx.binDir);
    const skillTarget = join(fx.skillsDir, "triaging-local-git-changes");
    if (IS_WINDOWS) {
      assert.equal(lstatSync(cliTarget).isFile(), true);
      assert.match(readFileSync(cliTarget, "utf8"), /local-git-workflow shim/);
    } else {
      assert.equal(lstatSync(cliTarget).isSymbolicLink(), true);
      assert.equal(realpathSync(cliTarget), realpathSync(SOURCE_CLI));
    }
    assert.equal(realpathSync(skillTarget), realpathSync(SOURCE_SKILL));
    assert.match(first.stdout, /CLI.*(?:linked|installed shim)/i);
    assert.match(first.stdout, /Skill.*linked/i);
    const doctor = runInstalledCli(cliTarget, ["doctor", "--json"]);
    assert.equal(doctor.status, 0, doctor.stderr + doctor.stdout);
    assert.equal(JSON.parse(doctor.stdout).command, "doctor");

    const second = runInstall(args);
    assert.equal(second.status, 0, second.stderr + second.stdout);
    assert.match(second.stdout, /CLI.*already/i);
    assert.match(second.stdout, /Skill.*already/i);
    if (!IS_WINDOWS) assert.equal(realpathSync(cliTarget), realpathSync(SOURCE_CLI));
  } finally {
    fx.cleanup();
  }
});

test("installer --check reports environment and installation state without writing", () => {
  const fx = tempInstallPaths();
  try {
    const args = ["--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir, "--json"];
    const missing = runInstall(["--check", ...args]);
    assert.equal(missing.status, 1, missing.stderr + missing.stdout);
    const missingPayload = JSON.parse(missing.stdout);
    assert.equal(missingPayload.ok, false);
    assert.equal(missingPayload.checks.find((item) => item.id === "cli").status, "missing");
    assert.equal(missingPayload.checks.find((item) => item.id === "skill").status, "missing");
    assert.equal(missingPayload.checks.find((item) => item.id === "node").status, "ok");
    assert.equal(missingPayload.checks.find((item) => item.id === "git").status, "ok");
    assert.ok(missingPayload.next.length > 0);
    assert.equal(existsSync(fx.binDir), false);
    assert.equal(existsSync(fx.skillsDir), false);

    const installed = runInstall(["--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir]);
    assert.equal(installed.status, 0, installed.stderr + installed.stdout);
    assert.match(installed.stdout, /PATH|Next/i);

    const ok = runInstall(["--check", "--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir], {
      ...process.env,
      PATH: `${fx.binDir}${delimiter}${process.env.PATH ?? ""}`,
    });
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);
    assert.match(ok.stdout, /CLI.*installed/i);
    assert.match(ok.stdout, /Skill.*installed/i);
    assert.match(ok.stdout, /PATH.*ok/i);

    const jsonOk = runInstall(["--check", "--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir, "--json"], {
      ...process.env,
      PATH: `${fx.binDir}${delimiter}${process.env.PATH ?? ""}`,
    });
    assert.equal(jsonOk.status, 0, jsonOk.stderr + jsonOk.stdout);
    const okPayload = JSON.parse(jsonOk.stdout);
    assert.equal(okPayload.ok, true);
    assert.equal(okPayload.checks.find((item) => item.id === "path").status, "ok");
  } finally {
    fx.cleanup();
  }
});

test("installer refuses an unmanaged target before changing any other target", () => {
  const fx = tempInstallPaths();
  try {
    mkdirSync(fx.binDir, { recursive: true });
    const occupied = installedCliPath(fx.binDir);
    writeFileSync(occupied, "keep me\n");
    const result = runInstall(["--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir]);
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.equal(readFileSync(occupied, "utf8"), "keep me\n");
    assert.equal(existsSync(join(fx.skillsDir, "triaging-local-git-changes")), false);
    assert.match(result.stderr, /Problem:/);
    assert.match(result.stderr, /Changed: nothing/);
    assert.match(result.stderr, /Next:/);
    assert.match(result.stderr, new RegExp(occupied.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    fx.cleanup();
  }
});

test("Windows plan uses a .cmd shim and a directory junction", () => {
  const fx = tempInstallPaths();
  try {
    const plan = planInstall({
      repoRoot: ROOT,
      binDir: fx.binDir,
      skillsDir: fx.skillsDir,
      platform: "win32",
    });
    assert.deepEqual(plan.blockers, []);
    const cli = plan.actions.find((action) => action.id === "cli");
    const skill = plan.actions.find((action) => action.id === "skill");
    assert.equal(cli.kind, "shim");
    assert.equal(cli.target, join(fx.binDir, "git-workflow.cmd"));
    assert.match(cli.content, /^@echo off\r\n/);
    assert.match(cli.content, /local-git-workflow shim/);
    assert.match(cli.content, /node ".*bin[\\/]git-workflow\.mjs" %\*/);
    assert.equal(skill.kind, "junction");
    assert.equal(skill.target, join(fx.skillsDir, "triaging-local-git-changes"));
    assert.equal(skill.symlinkType, "junction");

    const executed = executePlan(plan, { platform: "win32" });
    assert.equal(executed.ok, true, executed.error?.message);
    assert.match(readFileSync(cli.target, "utf8"), /local-git-workflow shim/);
    assert.equal(realpathSync(skill.target), realpathSync(SOURCE_SKILL));
    assert.equal(existsSync(join(skill.target, "SKILL.md")), true);
    if (IS_WINDOWS) {
      const version = spawnSync(cli.target, ["--version", "--json"], {
        encoding: "utf8",
        shell: true,
      });
      assert.equal(version.status, 0, version.stderr + version.stdout);
      assert.equal(JSON.parse(version.stdout).command, "version");
    }
  } finally {
    fx.cleanup();
  }
});

test("executePlan reports a shim permission failure without replacing the old shim", () => {
  const fx = tempInstallPaths();
  try {
    mkdirSync(fx.binDir, { recursive: true });
    const cliTarget = join(fx.binDir, "git-workflow.cmd");
    const oldContent = "@echo off\r\n@rem local-git-workflow shim\r\nnode \"old.js\" %*\r\n";
    writeFileSync(cliTarget, oldContent, "utf8");
    const plan = planInstall({
      repoRoot: ROOT,
      binDir: fx.binDir,
      skillsDir: fx.skillsDir,
      platform: "win32",
    });
    assert.equal(plan.actions.find((action) => action.id === "cli").status, "replace");

    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const executed = executePlan(plan, {
      platform: "win32",
      fsOps: {
        renameSync() {
          throw denied;
        },
      },
    });

    assert.equal(executed.ok, false);
    assert.equal(executed.error.id, "cli");
    assert.equal(executed.partial, undefined);
    assert.equal(readFileSync(cliTarget, "utf8"), oldContent);
    assert.deepEqual(readdirSync(fx.binDir), ["git-workflow.cmd"]);
    assert.equal(existsSync(join(fx.skillsDir, "triaging-local-git-changes")), false);
  } finally {
    fx.cleanup();
  }
});

test("executePlan reports a permission failure before writing any target", () => {
  const fx = tempInstallPaths();
  try {
    const plan = planInstall({
      repoRoot: ROOT,
      binDir: fx.binDir,
      skillsDir: fx.skillsDir,
      platform: "win32",
    });
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const executed = executePlan(plan, {
      platform: "win32",
      fsOps: {
        mkdirSync() {
          throw denied;
        },
      },
    });

    assert.equal(executed.ok, false);
    assert.equal(executed.error.id, "cli");
    assert.equal(executed.partial, undefined);
    assert.deepEqual(executed.changed, []);
    assert.equal(existsSync(fx.binDir), false);
  } finally {
    fx.cleanup();
  }
});

test("executePlan reports newly created parent directories when a write fails", () => {
  const fx = tempInstallPaths();
  try {
    const plan = planInstall({
      repoRoot: ROOT,
      binDir: fx.binDir,
      skillsDir: fx.skillsDir,
      platform: "win32",
    });
    const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const executed = executePlan(plan, {
      platform: "win32",
      fsOps: {
        writeFileSync() {
          throw denied;
        },
      },
    });

    assert.equal(executed.ok, false);
    assert.deepEqual(executed.changed, []);
    assert.equal(executed.createdDirs.includes(fx.binDir), true);
    assert.equal(existsSync(fx.binDir), true);
    assert.deepEqual(readdirSync(fx.binDir), []);
  } finally {
    fx.cleanup();
  }
});

test("Windows installation PATH comparison is case-insensitive", () => {
  const fx = tempInstallPaths();
  try {
    const result = checkInstall(
      {
        repoRoot: ROOT,
        binDir: fx.binDir,
        skillsDir: fx.skillsDir,
        platform: "win32",
        env: { ...process.env, PATH: fx.binDir.toUpperCase() },
      },
      { gitCheck: () => ({ status: 0, stdout: "git version 2.45.2\n" }) },
    );
    assert.equal(result.checks.find((item) => item.id === "path").status, "ok");
  } finally {
    fx.cleanup();
  }
});

test("--check next command preserves disabled install components", () => {
  const fx = tempInstallPaths();
  try {
    const noBin = runInstall([
      "--check", "--no-bin", "--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir, "--json",
    ]);
    assert.equal(noBin.status, 1);
    const noBinPayload = JSON.parse(noBin.stdout);
    assert.equal(noBinPayload.checks.some((item) => item.id === "cli"), false);
    const noBinNext = noBinPayload.next.join(" ");
    assert.match(noBinNext, /--no-bin/);
    assert.match(noBinNext, /--skills-dir/);

    const noSkill = runInstall([
      "--check", "--no-skill", "--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir, "--json",
    ]);
    assert.equal(noSkill.status, 1);
    const noSkillPayload = JSON.parse(noSkill.stdout);
    assert.equal(noSkillPayload.checks.some((item) => item.id === "skill"), false);
    const noSkillNext = noSkillPayload.next.join(" ");
    assert.match(noSkillNext, /--no-skill/);
    assert.match(noSkillNext, /--bin-dir/);
  } finally {
    fx.cleanup();
  }
});

test("executePlan reports a relink that fails after removing the old link", { skip: IS_WINDOWS }, () => {
  const fx = tempInstallPaths();
  try {
    mkdirSync(fx.binDir, { recursive: true });
    const oldTarget = join(fx.root, "old-git-workflow.mjs");
    writeFileSync(oldTarget, "# old\n");
    const cliTarget = join(fx.binDir, "git-workflow");
    symlinkSync(oldTarget, cliTarget);
    const plan = planInstall({
      repoRoot: ROOT,
      binDir: fx.binDir,
      skillsDir: fx.skillsDir,
      noSkill: true,
    });
    const executed = executePlan(plan, {
      fsOps: {
        symlinkSync() {
          throw new Error("simulated symlink failure");
        },
      },
    });
    assert.equal(executed.ok, false);
    assert.equal(executed.partial?.id, "cli");
    assert.equal(existsSync(cliTarget), false);
  } finally {
    fx.cleanup();
  }
});

test("relinking an old symlink reports the previous target", { skip: IS_WINDOWS }, () => {
  const fx = tempInstallPaths();
  try {
    mkdirSync(fx.binDir, { recursive: true });
    mkdirSync(fx.skillsDir, { recursive: true });
    const oldTarget = join(fx.root, "old-git-workflow.mjs");
    writeFileSync(oldTarget, "# old\n");
    const cliTarget = join(fx.binDir, "git-workflow");
    symlinkSync(oldTarget, cliTarget);
    const result = runInstall(["--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(realpathSync(cliTarget), realpathSync(SOURCE_CLI));
    assert.match(result.stdout, /relink/i);
    assert.match(result.stdout, new RegExp(oldTarget.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  } finally {
    fx.cleanup();
  }
});

test("Windows installer updates a managed shim in place", { skip: !IS_WINDOWS }, () => {
  const fx = tempInstallPaths();
  try {
    mkdirSync(fx.binDir, { recursive: true });
    const cliTarget = join(fx.binDir, "git-workflow.cmd");
    writeFileSync(
      cliTarget,
      "@echo off\r\n@rem local-git-workflow shim\r\nnode \"old.js\" %*\r\n",
      "utf8",
    );
    const result = runInstall(["--bin-dir", fx.binDir, "--skills-dir", fx.skillsDir]);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.match(result.stdout, /CLI.*updated shim/i);
    assert.match(readFileSync(cliTarget, "utf8"), /local-git-workflow shim/);
    assert.equal(realpathSync(join(fx.skillsDir, "triaging-local-git-changes")), realpathSync(SOURCE_SKILL));
  } finally {
    fx.cleanup();
  }
});

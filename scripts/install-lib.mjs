import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeFileAtomic } from "../src/atomic-write.mjs";
import {
  checkGitRuntime,
  checkNodeRuntime,
  checkPlatform,
  formatChecks,
} from "../src/environment.mjs";

export const WINDOWS_SHIM_MARKER = "@rem local-git-workflow shim";

export function windowsShim(sourceCli) {
  const escaped = sourceCli.replaceAll("%", "%%");
  return `@echo off\r\n${WINDOWS_SHIM_MARKER}\r\nnode "${escaped}" %*\r\n`;
}

function linkPointsTo(target, source) {
  try {
    return realpathSync(target) === realpathSync(source);
  } catch {
    // A broken link still needs a readable comparison so reinstall can repair it.
  }
  try {
    const raw = readlinkSync(target);
    return path.resolve(path.dirname(target), raw) === path.resolve(source);
  } catch {
    return false;
  }
}

function inspectLink(target, source) {
  let stat;
  try {
    stat = lstatSync(target);
  } catch (err) {
    if (err.code === "ENOENT") return { status: "new" };
    return { status: "blocked", reason: `cannot inspect ${target}: ${err.message}` };
  }
  if (!stat.isSymbolicLink()) {
    return {
      status: "blocked",
      reason: `target already exists and is not a symbolic link or junction: ${target}`,
    };
  }
  if (linkPointsTo(target, source)) return { status: "already" };
  let previous;
  try {
    previous = readlinkSync(target);
  } catch {
    previous = target;
  }
  return { status: "relink", previous };
}

function inspectShim(target, content) {
  let stat;
  try {
    stat = lstatSync(target);
  } catch (err) {
    if (err.code === "ENOENT") return { status: "new" };
    return { status: "blocked", reason: `cannot inspect ${target}: ${err.message}` };
  }
  if (!stat.isFile()) {
    return { status: "blocked", reason: `target already exists and is not a regular file: ${target}` };
  }
  const existing = readFileSync(target, "utf8");
  if (existing === content) return { status: "already" };
  if (existing.includes(WINDOWS_SHIM_MARKER)) return { status: "replace" };
  return {
    status: "blocked",
    reason: `target already exists and is not a managed git-workflow shim: ${target}`,
  };
}

function sourceProblem(source, label) {
  if (!existsSync(source) || !statSync(source).isFile()) {
    return `${label} source is missing: ${source}`;
  }
  return undefined;
}

export function planInstall({
  repoRoot,
  binDir,
  skillsDir,
  platform = process.platform,
  noBin = false,
  noSkill = false,
} = {}) {
  const sourceCli = path.join(repoRoot, "bin", "git-workflow.mjs");
  const sourceSkill = path.join(repoRoot, "skills", "triaging-local-git-changes");
  const actions = [];
  const blockers = [];

  if (!noBin) {
    const problem = sourceProblem(sourceCli, "CLI");
    if (problem) {
      blockers.push({ id: "cli", problem, next: "Restore the local-git-workflow checkout and rerun the installer." });
    } else if (platform === "win32") {
      const target = path.join(binDir, "git-workflow.cmd");
      const content = windowsShim(sourceCli);
      const inspected = inspectShim(target, content);
      if (inspected.status === "blocked") {
        blockers.push({
          id: "cli",
          problem: inspected.reason,
          next: `Move or back up ${target}, then rerun the installer.`,
        });
      } else {
        actions.push({
          id: "cli",
          kind: "shim",
          target,
          source: sourceCli,
          content,
          status: inspected.status,
        });
      }
    } else {
      const target = path.join(binDir, "git-workflow");
      const inspected = inspectLink(target, sourceCli);
      if (inspected.status === "blocked") {
        blockers.push({
          id: "cli",
          problem: inspected.reason,
          next: `Move or back up ${target}, then rerun the installer.`,
        });
      } else {
        actions.push({
          id: "cli",
          kind: "symlink",
          target,
          source: sourceCli,
          symlinkType: "file",
          status: inspected.status,
          ...(inspected.previous ? { previous: inspected.previous } : {}),
        });
      }
    }
  }

  if (!noSkill) {
    if (!existsSync(sourceSkill) || !statSync(sourceSkill).isDirectory()) {
      blockers.push({
        id: "skill",
        problem: `Skill source is missing: ${sourceSkill}`,
        next: "Restore the local-git-workflow checkout and rerun the installer.",
      });
    } else {
      const target = path.join(skillsDir, "triaging-local-git-changes");
      const inspected = inspectLink(target, sourceSkill);
      if (inspected.status === "blocked") {
        blockers.push({
          id: "skill",
          problem: inspected.reason,
          next: `Move or back up ${target}, then rerun the installer.`,
        });
      } else {
        actions.push({
          id: "skill",
          kind: platform === "win32" ? "junction" : "symlink",
          target,
          source: sourceSkill,
          symlinkType: platform === "win32" ? "junction" : "dir",
          status: inspected.status,
          ...(inspected.previous ? { previous: inspected.previous } : {}),
        });
      }
    }
  }

  return { actions, blockers };
}

export function executePlan(plan, { platform = process.platform, fsOps = {} } = {}) {
  const ops = {
    chmodSync,
    existsSync,
    mkdirSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
    ...fsOps,
  };
  const changed = [];
  const already = [];
  const createdDirs = [];
  const recordCreatedDirs = (candidates) => {
    for (const dir of candidates) {
      if (ops.existsSync(dir) && !createdDirs.includes(dir)) createdDirs.push(dir);
    }
  };
  for (const action of plan.actions) {
    if (action.status === "already") {
      already.push(action);
      continue;
    }
    let partial;
    let missingParents = [];
    try {
      const parent = path.dirname(action.target);
      let cursor = parent;
      while (cursor && !ops.existsSync(cursor)) {
        missingParents.push(cursor);
        const next = path.dirname(cursor);
        if (next === cursor) break;
        cursor = next;
      }
      ops.mkdirSync(parent, { recursive: true });
      recordCreatedDirs(missingParents);
      if (action.kind === "shim") {
        writeFileAtomic(action.target, action.content, { fsOps: ops });
      } else {
        if (action.status === "relink") {
          partial = action;
          ops.unlinkSync(action.target);
        }
        if (action.id === "cli" && platform !== "win32" && (ops.statSync(action.source).mode & 0o111) === 0) {
          ops.chmodSync(action.source, 0o755);
        }
        ops.symlinkSync(action.source, action.target, action.symlinkType);
      }
      partial = undefined;
      changed.push(action);
    } catch (err) {
      recordCreatedDirs(missingParents);
      return {
        ok: false,
        changed,
        already,
        createdDirs,
        ...(partial ? { partial } : {}),
        error: {
          id: action.id,
          target: action.target,
          message: err.message,
          remaining: plan.actions.slice(plan.actions.indexOf(action) + 1).map((item) => item.target),
        },
      };
    }
  }
  return { ok: true, changed, already, createdDirs };
}

function gitCheck(env, deps = {}) {
  return checkGitRuntime({ env, gitCheck: deps.gitCheck });
}

function pathEntries(env, platform) {
  const raw = platform === "win32" ? env.PATH ?? env.Path : env.PATH ?? env.Path;
  return String(raw ?? "").split(path.delimiter).filter(Boolean);
}

function isBinDirOnPath(binDir, env, platform) {
  const normalize = (value) => {
    const resolved = path.resolve(value);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const wanted = normalize(binDir);
  return pathEntries(env, platform).some((entry) => normalize(entry) === wanted);
}

export function checkInstall({
  repoRoot,
  binDir,
  skillsDir,
  platform = process.platform,
  noBin = false,
  noSkill = false,
  env = process.env,
  nodeVersion = process.versions.node,
} = {}, deps = {}) {
  const checks = [];
  checks.push(checkNodeRuntime({ nodeVersion }));
  checks.push(gitCheck(env, deps));
  checks.push(checkPlatform(platform));

  const plan = planInstall({ repoRoot, binDir, skillsDir, platform, noBin, noSkill });
  for (const [id, enabled] of [["cli", !noBin], ["skill", !noSkill]]) {
    if (!enabled) continue;
    const blocked = plan.blockers.find((item) => item.id === id);
    if (blocked) {
      checks.push({ id, status: "blocked", detail: blocked.problem, next: blocked.next });
      continue;
    }
    const action = plan.actions.find((item) => item.id === id);
    const status = action.status === "already"
      ? "ok"
      : action.status === "new"
        ? "missing"
        : "outdated";
    const detail = status === "ok"
      ? `installed: ${action.target}`
      : status === "missing"
        ? `not installed: ${action.target}`
        : `needs update: ${action.target}${action.previous ? ` (currently ${action.previous})` : ""}`;
    const reinstall = `node scripts/install.mjs${
      noBin ? " --no-bin" : ` --bin-dir "${binDir}"`
    }${
      noSkill ? " --no-skill" : ` --skills-dir "${skillsDir}"`
    }`;
    checks.push({
      id,
      status,
      detail,
      ...(status === "ok"
        ? {}
        : { next: `Run: ${reinstall}` }),
    });
  }

  if (!noBin) {
    const onPath = isBinDirOnPath(binDir, env, platform);
    checks.push({
      id: "path",
      status: onPath ? "ok" : "warn",
      detail: onPath ? `${binDir} is on PATH` : `${binDir} is not on PATH`,
      ...(onPath
        ? {}
        : { next: `Add ${binDir} to PATH, open a new terminal, then run: git-workflow doctor` }),
    });
  }

  const blocking = new Set(["fail", "missing", "outdated", "blocked"]);
  const ok = checks.every((item) => !blocking.has(item.status));
  const next = [...new Set(checks.filter((item) => item.next).map((item) => item.next))];
  return {
    exitCode: ok ? 0 : 1,
    command: "install --check",
    status: ok ? "ok" : "blocked",
    ok,
    checks,
    next,
  };
}

export function resolveInstallOptions(argv = [], { env = process.env, platform = process.platform } = {}) {
  let binDir;
  let skillsDir;
  let check = false;
  let json = false;
  let help = false;
  let noBin = false;
  let noSkill = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--bin-dir" || token === "--skills-dir") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { error: `missing value for ${token}`, json: argv.includes("--json") };
      }
      if (token === "--bin-dir") binDir = path.resolve(value);
      else skillsDir = path.resolve(value);
      i += 1;
    } else if (token === "--check") {
      check = true;
    } else if (token === "--json") {
      json = true;
    } else if (token === "--help" || token === "-h") {
      help = true;
    } else if (token === "--no-bin") {
      noBin = true;
    } else if (token === "--no-skill") {
      noSkill = true;
    } else {
      return { error: `unknown option: ${token}`, json: argv.includes("--json") };
    }
  }

  const home = env.USERPROFILE || env.HOME || os.homedir();
  return {
    binDir: binDir ?? path.join(home, ".local", "bin"),
    skillsDir: skillsDir
      ?? (env.AGENTS_SKILLS_DIR
        ? path.resolve(env.AGENTS_SKILLS_DIR)
        : path.join(home, ".agents", "skills")),
    check,
    json,
    help,
    noBin,
    noSkill,
    platform,
  };
}

export function formatCheckReport(result) {
  return formatChecks({
    title: "Environment and installation check:",
    labels: { node: "Node", git: "Git", platform: "Platform", cli: "CLI", skill: "Skill", path: "PATH" },
    checks: result.checks,
    ready: "ready to use git-workflow.",
    readOnly: "this check is read-only; nothing was installed or changed.",
  });
}

export function formatInstallReport({ changed, already, next = [] }) {
  const labels = { cli: "CLI", skill: "Skill" };
  const lines = [];
  for (const action of already) {
    lines.push(`${labels[action.id]}: already installed (${action.target})`);
  }
  for (const action of changed) {
    if (action.kind === "shim") {
      lines.push(`${labels[action.id]}: ${action.status === "replace" ? "updated" : "installed"} shim (${action.target})`);
    } else if (action.status === "relink") {
      lines.push(`${labels[action.id]}: relinked ${action.target} -> ${action.source} (was ${action.previous})`);
    } else {
      lines.push(`${labels[action.id]}: linked ${action.target} -> ${action.source}`);
    }
  }
  if (next.length) lines.push(`Next: ${next.join(" ")}`);
  return lines.join("\n");
}

export const INSTALL_HELP = `Usage: node scripts/install.mjs [options]

Options:
  --bin-dir <dir>      install the git-workflow command here
  --skills-dir <dir>   install the Skill link here
  --no-bin             skip the CLI installation
  --no-skill           skip the Skill installation
  --check              check Node, Git, PATH and installation status without writing
  --json               print machine-readable output
  --help               show this help

On Windows the CLI is installed as git-workflow.cmd and the Skill as a directory junction.
`;

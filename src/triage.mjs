#!/usr/bin/env node
/**
 * Read-only local Git inventory.
 *
 * Usage:
 *   node inventory.mjs [--json] [--nested-depth N] [repo ...]
 *
 * Runs Git with optional locks disabled and never fetches, stages, commits,
 * pushes, resets, or modifies working-tree files.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { formatCliFailure } from "./feedback.mjs";

const SKIP_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "dist", "build", "out",
  ".cache", ".next", ".turbo", "__pycache__",
]);

function git(cwd, args) {
  return spawnSync("git", ["--no-optional-locks", "-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: 64 * 1024 * 1024,
  });
}

function gitText(cwd, args) {
  const r = git(cwd, args);
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
  }
  return r.stdout ?? "";
}

function parseStatus(stdout) {
  const entries = [];
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i += 1) {
    const raw = parts[i];
    if (!raw) continue;
    if (raw.length < 4) continue;
    const code = raw.slice(0, 2);
    const p = raw.slice(3);
    let origPath = null;
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      origPath = parts[i + 1] ?? null;
      i += 1;
    }
    const untracked = code === "??";
    const conflict = code.includes("U") || code === "AA" || code === "DD";
    const staged = !untracked && !conflict && code[0] !== " ";
    const unstaged = !untracked && !conflict && code[1] !== " ";
    entries.push({
      status: code,
      path: p,
      origPath,
      kind: untracked ? "untracked" : conflict ? "conflict" : "tracked",
      staged,
      unstaged,
      deleted: code.includes("D"),
      renamed: code.includes("R"),
      copied: code.includes("C"),
    });
  }
  return entries;
}

function parseWorktrees(stdout) {
  const result = [];
  let current = null;
  for (const line of stdout.split("\n")) {
    if (!line.trim()) {
      if (current) result.push(current);
      current = null;
      continue;
    }
    current ??= {};
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? true : line.slice(space + 1);
    current[key] = value;
  }
  if (current) result.push(current);
  return result;
}

function findNestedRepos(root, maxDepth) {
  const found = [];
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (existsSync(path.join(child, ".git"))) {
        found.push(child);
        continue;
      }
      walk(child, depth + 1);
    }
  }
  walk(root, 1);
  return found;
}

function inventoryNestedRepo(root) {
  const branch = git(root, ["branch", "--show-current"]).stdout?.trim() || null;
  const head = git(root, ["rev-parse", "HEAD"]).stdout?.trim() || null;
  const status = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const entries = status.status === 0 ? parseStatus(status.stdout ?? "") : [];
  return {
    path: root,
    branch,
    head,
    trackedOrConflict: entries.filter((e) => e.kind !== "untracked").length,
    untracked: entries.filter((e) => e.kind === "untracked").length,
    entriesSample: entries.slice(0, 20),
    statusError: status.status === 0 ? null : (status.stderr || "").trim(),
  };
}

export function inventoryRepo(repoInput, { nestedDepth = 4 } = {}) {
  const repo = path.resolve(repoInput);
  const top = git(repo, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0) {
    throw new Error(`${repo} is not a git repository: ${(top.stderr || "").trim()}`);
  }
  const root = top.stdout.trim();
  const gitDirRaw = gitText(root, ["rev-parse", "--absolute-git-dir"]).trim();
  const commonRaw = gitText(root, ["rev-parse", "--git-common-dir"]).trim();
  const commonDir = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(root, commonRaw);
  const branch = git(root, ["branch", "--show-current"]).stdout?.trim() || null;
  const head = gitText(root, ["rev-parse", "HEAD"]).trim();
  const upstreamResult = git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  const upstream = upstreamResult.status === 0 ? upstreamResult.stdout.trim() : null;
  let ahead = null;
  let behind = null;
  if (upstream) {
    const counts = git(root, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
    if (counts.status === 0) {
      const [a, b] = counts.stdout.trim().split(/\s+/).map(Number);
      ahead = Number.isFinite(a) ? a : null;
      behind = Number.isFinite(b) ? b : null;
    }
  }
  const statusOut = gitText(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  const entries = parseStatus(statusOut);
  const worktrees = parseWorktrees(gitText(root, ["worktree", "list", "--porcelain"]));
  const lockMarkers = [
    "index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD",
    "rebase-merge", "rebase-apply", "BISECT_LOG",
  ].filter((name) => existsSync(path.join(gitDirRaw, name)));
  const nestedReposAll = findNestedRepos(root, nestedDepth).map(inventoryNestedRepo);
  const nestedRepos = nestedReposAll.filter((n) => n.trackedOrConflict > 0 || n.untracked > 0 || n.statusError);
  return {
    repo: root,
    gitDir: gitDirRaw,
    commonDir,
    branch,
    head,
    upstream,
    ahead,
    behind,
    detached: !branch,
    counts: {
      entries: entries.length,
      staged: entries.filter((e) => e.staged).length,
      unstaged: entries.filter((e) => e.unstaged).length,
      untracked: entries.filter((e) => e.kind === "untracked").length,
      conflicts: entries.filter((e) => e.kind === "conflict").length,
      deleted: entries.filter((e) => e.deleted).length,
    },
    operationMarkers: lockMarkers,
    docs: {
      agents: existsSync(path.join(root, "AGENTS.md")),
      readme: existsSync(path.join(root, "README.md")),
      gitignore: existsSync(path.join(root, ".gitignore")),
    },
    entries,
    worktrees,
    nestedRepos,
    nestedRepoSummary: {
      scanned: nestedReposAll.length,
      dirty: nestedRepos.length,
    },
  };
}

function printMarkdown(reports, io = console) {
  for (const r of reports) {
    io.log(`## ${r.repo}`);
    io.log(`- branch: ${r.branch ?? "(detached)"}`);
    io.log(`- head: ${r.head}`);
    io.log(`- upstream: ${r.upstream ?? "(none)"}${r.upstream ? ` (ahead=${r.ahead}, behind=${r.behind})` : ""}`);
    io.log(`- entries=${r.counts.entries} staged=${r.counts.staged} unstaged=${r.counts.unstaged} untracked=${r.counts.untracked} conflicts=${r.counts.conflicts} deleted=${r.counts.deleted}`);
    io.log(`- operation markers: ${r.operationMarkers.length ? r.operationMarkers.join(", ") : "none"}`);
    io.log(`- dirty nested repos: ${r.nestedRepos.length} / scanned ${r.nestedRepoSummary.scanned}`);
    for (const n of r.nestedRepos) {
      io.log(`  - ${n.path} branch=${n.branch ?? "(detached)"} tracked/conflict=${n.trackedOrConflict} untracked=${n.untracked}`);
    }
    if (r.entries.length) {
      io.log("\n```text");
      for (const e of r.entries.slice(0, 200)) {
        io.log(`${e.status} ${e.path}${e.origPath ? ` <- ${e.origPath}` : ""}`);
      }
      if (r.entries.length > 200) io.log(`... ${r.entries.length - 200} more entries; use --json`);
      io.log("```");
    }
    io.log("");
  }
}

export function runInventoryCli(argv, io = console) {
  const fail = (reason) => {
    io.error(formatCliFailure({ exitCode: 2, reason }, "triage"));
    return 2;
  };
  let json = false;
  let nestedDepth = 4;
  const repos = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") json = true;
    else if (a === "--nested-depth") {
      nestedDepth = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(nestedDepth) || nestedDepth < 0) {
        return fail("invalid --nested-depth");
      }
    } else if (a.startsWith("--")) {
      return fail(`unknown option: ${a}`);
    } else repos.push(a);
  }
  if (repos.length === 0) repos.push(process.cwd());
  try {
    const reports = repos.map((repo) => inventoryRepo(repo, { nestedDepth }));
    if (json) io.log(JSON.stringify(reports, null, 2));
    else printMarkdown(reports, io);
    return 0;
  } catch (err) {
    return fail(String(err.message || err));
  }
}

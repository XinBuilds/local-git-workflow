import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import { compileBundle, compileScope, loadPolicy, matchesScope } from "./policy.mjs";
import { git, listChanges } from "./repo.mjs";

export const OWNED_MANIFEST_SCHEMA_VERSION = 1;

const SHA256_RE = /^[0-9a-f]{64}$/i;
const COMMIT_RE = /^[0-9a-f]{40}$/i;
const TOP_KEYS = new Set(["schema_version", "session_id", "base_head", "files"]);
const FILE_KEYS = new Set(["path", "before_sha256", "after_sha256"]);

function invalid(message) {
  const err = new Error(message);
  err.code = "OWNED_MANIFEST_INVALID";
  return err;
}

function loadOwnedManifestInput(input) {
  if (typeof input === "string") return loadOwnedManifest(input);
  return parseOwnedManifest(input);
}

function manifestError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPortableManifestPath(value) {
  if (
    typeof value !== "string"
    || value.length === 0
    || value.includes("\\")
    || value.includes("\0")
    || path.posix.isAbsolute(value)
    || /^[A-Za-z]:/.test(value)
  ) {
    return false;
  }
  const parts = value.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function normalizeHash(value, label, nullable) {
  if (value === null && nullable) return null;
  if (typeof value !== "string" || !SHA256_RE.test(value)) {
    throw invalid(`${label} must be a 64-character hex sha256${nullable ? " or null" : ""}`);
  }
  return value.toLowerCase();
}

export function parseOwnedManifest(raw) {
  if (!isObject(raw)) throw invalid("owned manifest must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) throw invalid(`owned manifest has unknown key: ${key}`);
  }
  if (raw.schema_version !== OWNED_MANIFEST_SCHEMA_VERSION) {
    throw invalid(`owned manifest schema_version must be ${OWNED_MANIFEST_SCHEMA_VERSION}`);
  }
  if (typeof raw.session_id !== "string" || !raw.session_id.trim()) {
    throw invalid("owned manifest session_id must be a non-empty string");
  }
  if (typeof raw.base_head !== "string" || !COMMIT_RE.test(raw.base_head)) {
    throw invalid("owned manifest base_head must be a 40-character commit SHA");
  }
  if (!Array.isArray(raw.files) || raw.files.length === 0) {
    throw invalid("owned manifest files must be a non-empty array");
  }

  const seen = new Set();
  const files = raw.files.map((entry, index) => {
    if (!isObject(entry)) throw invalid(`owned manifest files[${index}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (!FILE_KEYS.has(key)) throw invalid(`owned manifest files[${index}] has unknown key: ${key}`);
    }
    if (!isPortableManifestPath(entry.path)) {
      throw invalid(`owned manifest files[${index}].path must be a safe repo-relative POSIX path`);
    }
    if (seen.has(entry.path)) throw invalid(`owned manifest contains duplicate path: ${entry.path}`);
    seen.add(entry.path);
    const beforeSha256 = normalizeHash(entry.before_sha256, `files[${index}].before_sha256`, true);
    const afterSha256 = normalizeHash(entry.after_sha256, `files[${index}].after_sha256`, true);
    if (beforeSha256 === null && afterSha256 === null) {
      throw invalid(`owned manifest files[${index}] cannot have both hashes null`);
    }
    return { path: entry.path, beforeSha256, afterSha256 };
  });

  return {
    schemaVersion: OWNED_MANIFEST_SCHEMA_VERSION,
    sessionId: raw.session_id,
    baseHead: raw.base_head.toLowerCase(),
    files,
  };
}

export function loadOwnedManifest(manifestPath) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path.resolve(manifestPath), "utf8"));
  } catch (err) {
    throw invalid(`cannot load owned manifest: ${err.message}`);
  }
  return parseOwnedManifest(raw);
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function gitBytes(repoRoot, args) {
  return spawnSync("git", ["-C", repoRoot, ...args], {
    encoding: null,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function worktreeSha256(repoRoot, relPath) {
  const abs = path.join(repoRoot, ...relPath.split("/"));
  try {
    const stat = lstatSync(abs);
    if (!stat.isFile()) return "NON_REGULAR_FILE";
    return sha256(readFileSync(abs));
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    return "UNREADABLE_FILE";
  }
}

function gitRevisionBlobSha256(repoRoot, revision, relPath) {
  const result = gitBytes(repoRoot, ["show", `${revision}:${relPath}`]);
  if (result.status !== 0) return null;
  return sha256(result.stdout);
}

function currentHead(repoRoot) {
  const result = git(repoRoot, ["rev-parse", "HEAD"]);
  const head = result.stdout.trim().toLowerCase();
  if (result.code !== 0 || !COMMIT_RE.test(head)) {
    throw manifestError("MANIFEST_REPO_INVALID", `cannot resolve HEAD in ${repoRoot}`);
  }
  return head;
}

function baseBlobSha256(repoRoot, revision, relPath) {
  const type = git(repoRoot, ["cat-file", "-t", `${revision}:${relPath}`]);
  if (type.code !== 0) return null;
  if (type.stdout.trim() !== "blob") {
    throw manifestError("MANIFEST_PATH_INVALID", `path is not a file in HEAD: ${relPath}`);
  }
  return gitRevisionBlobSha256(repoRoot, revision, relPath);
}

// Generates a schema v1 manifest strictly from the caller's explicit path list.
// It reads HEAD and those paths only; it never consults git status or file times.
export function generateOwnedManifest({
  policyPath,
  policy: providedPolicy,
  repo,
  scope,
  project,
  bundle,
  stateDir,
  sessionId,
  paths,
} = {}) {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw manifestError("MANIFEST_PATHS_REQUIRED", "manifest requires at least one explicit --path");
  }
  const policy = providedPolicy ?? loadPolicy(policyPath, { defaultStateDir: stateDir });
  const compiled = bundle
    ? compileBundle(policy, { bundle })
    : { repo, root: null, plans: [compileScope(policy, { repo, scope, project })] };
  const plans = compiled.plans;
  const repoRoot = bundle ? compiled.root : plans[0].root;
  const baseHead = currentHead(repoRoot);
  const normalizedSessionId = typeof sessionId === "string" && sessionId.trim()
    ? sessionId.trim()
    : "local";
  const seen = new Set();
  const files = [];
  for (const rawPath of paths) {
    if (!isPortableManifestPath(rawPath)) {
      throw manifestError("MANIFEST_PATH_INVALID", `invalid repo-relative POSIX path: ${rawPath}`);
    }
    if (seen.has(rawPath)) {
      throw manifestError("MANIFEST_PATH_DUPLICATE", `manifest path is duplicated: ${rawPath}`);
    }
    seen.add(rawPath);
    const owners = plans.filter((plan) => matchesScope(plan, rawPath));
    if (owners.length === 0) {
      const label = bundle ? `bundle ${bundle}` : `scope ${plans[0].scopeKey}`;
      throw manifestError("MANIFEST_PATH_OUT_OF_SCOPE", `manifest path is outside ${label}: ${rawPath}`);
    }
    if (owners.length > 1) {
      throw manifestError(
        "BUNDLE_SCOPE_OVERLAP",
        `manifest path is claimed by multiple bundle scopes (${owners.map((p) => p.scopeKey).join(", ")}): ${rawPath}`,
      );
    }
    const before = baseBlobSha256(repoRoot, baseHead, rawPath);
    const after = worktreeSha256(repoRoot, rawPath);
    if (after === "NON_REGULAR_FILE" || after === "UNREADABLE_FILE") {
      throw manifestError("MANIFEST_PATH_INVALID", `manifest path is not a readable regular file: ${rawPath}`);
    }
    if (before === null && after === null) {
      throw manifestError("MANIFEST_PATH_MISSING", `manifest path exists in neither HEAD nor worktree: ${rawPath}`);
    }
    files.push({ path: rawPath, before_sha256: before, after_sha256: after });
  }
  const manifest = {
    schema_version: OWNED_MANIFEST_SCHEMA_VERSION,
    session_id: normalizedSessionId,
    base_head: baseHead,
    files,
  };
  parseOwnedManifest(manifest);
  return manifest;
}

function gitIndexBlobSha256(repoRoot, relPath) {
  const result = gitBytes(repoRoot, ["show", `:${relPath}`]);
  if (result.status !== 0) return null;
  return sha256(result.stdout);
}

function blocked(reason, detail, relPath) {
  return {
    ok: false,
    reason,
    ...(relPath ? { path: relPath } : {}),
    warnings: detail ? [detail] : [],
  };
}

function baseIsAncestor(repoRoot, baseHead) {
  if (git(repoRoot, ["rev-parse", "--verify", `${baseHead}^{commit}`]).code !== 0) return false;
  return git(repoRoot, ["merge-base", "--is-ancestor", baseHead, "HEAD"]).code === 0;
}

function dirtyPathSet(repoRoot, { readOnly = false } = {}) {
  const dirty = new Set();
  for (const change of listChanges(repoRoot, { readOnly })) {
    dirty.add(change.path);
    if (change.origPath) dirty.add(change.origPath);
  }
  return dirty;
}

export function prepareOwnedCommit({ repoRoot, plan, plans, manifestPath, readOnly = false }) {
  const activePlans = plans ?? [plan];
  if (!Array.isArray(activePlans) || activePlans.length === 0) {
    throw manifestError("MANIFEST_SCOPE_INVALID", "owned commit requires at least one scope plan");
  }
  let manifest;
  try {
    manifest = loadOwnedManifestInput(manifestPath);
  } catch (err) {
    return blocked("OWNED_MANIFEST_INVALID", err.message);
  }

  if (!baseIsAncestor(repoRoot, manifest.baseHead)) {
    return blocked("OWNED_MANIFEST_BASE_INVALID", `base_head is not an ancestor of HEAD: ${manifest.baseHead}`);
  }

  for (const entry of manifest.files) {
    const owners = activePlans.filter((candidatePlan) => matchesScope(candidatePlan, entry.path));
    if (owners.length === 0) {
      return blocked("OWNED_PATH_OUT_OF_SCOPE", `owned path is outside scope: ${entry.path}`, entry.path);
    }
    if (owners.length > 1) {
      return blocked(
        "BUNDLE_SCOPE_OVERLAP",
        `owned path is claimed by multiple bundle scopes (${owners.map((p) => p.scopeKey).join(", ")}): ${entry.path}`,
        entry.path,
      );
    }
    const baseSha = gitRevisionBlobSha256(repoRoot, manifest.baseHead, entry.path);
    if (baseSha !== entry.beforeSha256) {
      return blocked(
        "OWNED_MANIFEST_BASE_INVALID",
        `before_sha256 does not match base_head for ${entry.path}`,
        entry.path,
      );
    }
    const currentSha = worktreeSha256(repoRoot, entry.path);
    if (currentSha !== entry.afterSha256) {
      return blocked(
        "FOREIGN_CHANGE_DETECTED",
        `worktree content changed after the owned manifest was recorded for ${entry.path}`,
        entry.path,
      );
    }
  }

  const dirty = dirtyPathSet(repoRoot, { readOnly });
  const candidates = manifest.files
    .map((entry) => entry.path)
    .filter((relPath) => dirty.has(relPath))
    .sort();
  return { ok: true, manifest, candidates };
}

export function verifyOwnedStaged({ repoRoot, manifest, paths }) {
  const byPath = new Map(manifest.files.map((entry) => [entry.path, entry]));
  for (const relPath of paths) {
    const entry = byPath.get(relPath);
    if (!entry) {
      return blocked("OWNED_PATH_OUT_OF_SCOPE", `staged path is not in owned manifest: ${relPath}`, relPath);
    }
    const stagedSha = gitIndexBlobSha256(repoRoot, relPath);
    if (stagedSha !== entry.afterSha256) {
      return blocked(
        "FOREIGN_CHANGE_DETECTED",
        `staged content no longer matches after_sha256 for ${relPath}`,
        relPath,
      );
    }
  }
  return { ok: true };
}

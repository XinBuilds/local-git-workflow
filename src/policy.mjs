import { readFileSync } from "node:fs";
import path from "node:path";

const SCHEMA_VERSION = 2;
const KNOWN_SCOPE_TYPES = ["content", "project", "system", "tools", "state"];
const ALLOWED_TOP_LEVEL_KEYS = new Set(["schema_version", "state_dir", "repos", "scopes", "gates", "bundles"]);
const ALLOWED_REPO_KEYS = new Set(["root", "remote", "push_branches", "commit_branches", "project"]);
const ALLOWED_SCOPE_KEYS = new Set(["repo", "include", "exclude", "allow_untracked", "cwd", "gate_required"]);
const ALLOWED_BUNDLE_KEYS = new Set(["repo", "parts"]);
const ALLOWED_BUNDLE_PART_KEYS = new Set(["scope", "project"]);
const REPO_KEY_RE = /^[a-z][a-z0-9-]*$/;
const PROJECT_SLUG_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u;

function isPortableRelativePath(value) {
  return typeof value === "string"
    && value.length > 0
    && !value.includes("\0")
    && !value.includes("\\")
    && !value.startsWith("~")
    && !path.posix.isAbsolute(value)
    && !path.win32.isAbsolute(value);
}

function policyError(message) {
  const err = new Error(message);
  err.code = "POLICY_INVALID";
  return err;
}

function projectRequiredError(message) {
  const err = new Error(message);
  err.code = "PROJECT_REQUIRED";
  return err;
}

export function validateProjectSlug(project) {
  if (typeof project !== "string" || project.length === 0) {
    throw projectRequiredError("project must be a non-empty string");
  }
  if (!PROJECT_SLUG_RE.test(project)) {
    throw policyError("project must be a single safe path segment");
  }
  return project;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeRelPath(p) {
  if (typeof p !== "string" || p.length === 0) return false;
  if (path.isAbsolute(p)) return false;
  const parts = p.split("/");
  if (parts.includes("..") || parts.includes(".")) return false;
  return true;
}

function escapeRegExpChar(c) {
  if ("\\^$.*+?()[]{}|".includes(c)) {
    return "\\" + c;
  }
  return c;
}

// Glob to anchored RegExp. `**/` matches zero or more path segments,
// a trailing `**` matches anything, `*` and `?` stay within one segment.
function globToRegExp(pattern) {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:[^/]+/)*";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += escapeRegExpChar(c);
    }
  }
  re += "$";
  return new RegExp(re);
}

function validateRepo(repoKey, repo, policyDir) {
  if (!isObject(repo)) {
    throw policyError(`repo ${repoKey} must be an object`);
  }
  for (const key of Object.keys(repo)) {
    if (!ALLOWED_REPO_KEYS.has(key)) {
      throw policyError(`repo ${repoKey} has unknown key: ${key}`);
    }
  }
  const root = repo.root;
  if (typeof root !== "string" || root.length === 0) {
    throw policyError(`repo ${repoKey} root must be a non-empty string`);
  }
  if (!isPortableRelativePath(root)) {
    throw policyError(`repo ${repoKey} root must be a relative POSIX path: ${root}`);
  }
  if (typeof repo.remote !== "string" || repo.remote.length === 0) {
    throw policyError(`repo ${repoKey} remote must be a non-empty string`);
  }
  if (!Array.isArray(repo.push_branches) || !repo.push_branches.every((b) => typeof b === "string")) {
    throw policyError(`repo ${repoKey} push_branches must be an array of strings`);
  }
  let commitBranches = repo.push_branches;
  if (repo.commit_branches !== undefined) {
    if (
      !Array.isArray(repo.commit_branches)
      || !repo.commit_branches.every((branch) => typeof branch === "string")
    ) {
      throw policyError(`repo ${repoKey} commit_branches must be an array of strings`);
    }
    commitBranches = repo.commit_branches;
  }
  let project;
  if (repo.project !== undefined) {
    project = validateProjectSlug(repo.project);
  }
  return {
    root: path.resolve(policyDir, root),
    remote: repo.remote,
    pushBranches: repo.push_branches,
    commitBranches,
    project,
  };
}

function validatePatterns(patterns, label) {
  if (patterns === undefined) return [];
  if (!Array.isArray(patterns) || !patterns.every((p) => typeof p === "string" && p.length > 0)) {
    throw policyError(`${label} must be an array of non-empty strings`);
  }
  return patterns;
}

function validateScope(scopeKey, scope, repos) {
  if (!isObject(scope)) {
    throw policyError(`scope ${scopeKey} must be an object`);
  }
  for (const key of Object.keys(scope)) {
    if (!ALLOWED_SCOPE_KEYS.has(key)) {
      throw policyError(`scope ${scopeKey} has unknown key: ${key}`);
    }
  }
  const repo = scope.repo;
  if (typeof repo !== "string" || !(repo in repos)) {
    throw policyError(`scope ${scopeKey} references unknown repo: ${repo}`);
  }
  const prefix = `${repo}-`;
  if (!scopeKey.startsWith(prefix)) {
    throw policyError(`scope key ${scopeKey} must start with repo prefix ${prefix}`);
  }
  const type = scopeKey.slice(prefix.length);
  if (!KNOWN_SCOPE_TYPES.includes(type)) {
    throw policyError(`scope ${scopeKey} has unknown type: ${type}`);
  }
  const include = validatePatterns(scope.include, `scope ${scopeKey} include`);
  const exclude = validatePatterns(scope.exclude, `scope ${scopeKey} exclude`);
  const allowUntracked = validatePatterns(scope.allow_untracked, `scope ${scopeKey} allow_untracked`);
  let cwd = ".";
  if (scope.cwd !== undefined) {
    if (!isPortableRelativePath(scope.cwd)) {
      throw policyError(`scope ${scopeKey} cwd must be a relative POSIX path: ${scope.cwd}`);
    }
    const probe = scope.cwd.replaceAll("{project}", "project");
    if (probe.split("/").includes("..")) {
      throw policyError(`scope ${scopeKey} cwd must stay inside the repo root: ${scope.cwd}`);
    }
    if (scope.cwd.includes("{project}") && type !== "project") {
      throw policyError(`scope ${scopeKey} cwd uses {project} but is not a project scope`);
    }
    cwd = scope.cwd;
  }
  if (type !== "project") {
    for (const p of [...include, ...exclude, ...allowUntracked]) {
      if (p.includes("{project}")) {
        throw policyError(`scope ${scopeKey} uses {project} but is not a project scope`);
      }
    }
  }
  if (scope.gate_required !== undefined && typeof scope.gate_required !== "boolean") {
    throw policyError(`scope ${scopeKey} gate_required must be a boolean`);
  }
  return {
    repo,
    type,
    include,
    exclude,
    allowUntracked,
    cwd,
    gateRequired: type === "project" ? (scope.gate_required ?? true) : false,
  };
}

function validateBundle(bundleKey, bundle, repos, scopes) {
  if (!/^[a-z][a-z0-9-]*$/.test(bundleKey)) {
    throw policyError(`invalid bundle key: ${bundleKey}`);
  }
  if (!isObject(bundle)) {
    throw policyError(`bundle ${bundleKey} must be an object`);
  }
  for (const key of Object.keys(bundle)) {
    if (!ALLOWED_BUNDLE_KEYS.has(key)) {
      throw policyError(`bundle ${bundleKey} has unknown key: ${key}`);
    }
  }
  const repo = bundle.repo;
  if (typeof repo !== "string" || !(repo in repos)) {
    throw policyError(`bundle ${bundleKey} references unknown repo: ${repo}`);
  }
  if (!Array.isArray(bundle.parts) || bundle.parts.length < 2) {
    throw policyError(`bundle ${bundleKey} parts must contain at least two scope parts`);
  }
  const seen = new Set();
  const parts = bundle.parts.map((part, index) => {
    if (!isObject(part)) {
      throw policyError(`bundle ${bundleKey} parts[${index}] must be an object`);
    }
    for (const key of Object.keys(part)) {
      if (!ALLOWED_BUNDLE_PART_KEYS.has(key)) {
        throw policyError(`bundle ${bundleKey} parts[${index}] has unknown key: ${key}`);
      }
    }
    if (typeof part.scope !== "string" || !KNOWN_SCOPE_TYPES.includes(part.scope)) {
      throw policyError(`bundle ${bundleKey} parts[${index}] has invalid scope: ${part.scope}`);
    }
    const scopeKey = `${repo}-${part.scope}`;
    if (!(scopeKey in scopes)) {
      throw policyError(`bundle ${bundleKey} parts[${index}] references unknown scope: ${scopeKey}`);
    }
    let project;
    if (part.scope === "project") {
      project = part.project ?? repos[repo].project;
      if (project === undefined) {
        throw policyError(`bundle ${bundleKey} parts[${index}] project scope requires project`);
      }
      validateProjectSlug(project);
      if (repos[repo].project !== undefined && project !== repos[repo].project) {
        throw policyError(`bundle ${bundleKey} parts[${index}] project does not match repo ${repo}`);
      }
    } else if (part.project !== undefined) {
      throw policyError(`bundle ${bundleKey} parts[${index}] project is only valid for project scope`);
    }
    const signature = `${part.scope}:${project ?? ""}`;
    if (seen.has(signature)) {
      throw policyError(`bundle ${bundleKey} contains duplicate part: ${signature}`);
    }
    seen.add(signature);
    return { scope: part.scope, ...(project === undefined ? {} : { project }) };
  });
  return { repo, parts };
}

function validatePolicy(raw, policyDir, options = {}) {
  if (!isObject(raw)) {
    throw policyError("policy must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw policyError(`unknown top-level key: ${key}`);
    }
  }
  if (raw.schema_version !== SCHEMA_VERSION) {
    throw policyError(`unsupported schema_version: ${raw.schema_version}`);
  }
  if (!isObject(raw.repos)) {
    throw policyError("repos must be an object");
  }
  for (const repoKey of Object.keys(raw.repos)) {
    if (!REPO_KEY_RE.test(repoKey)) {
      throw policyError(`invalid repo key: ${repoKey}`);
    }
  }
  let stateDir;
  if (raw.state_dir !== undefined) {
    if (!isPortableRelativePath(raw.state_dir)) {
      throw policyError("state_dir must be a non-empty relative POSIX path");
    }
    stateDir = path.resolve(policyDir, raw.state_dir);
  } else if (typeof options.defaultStateDir === "string" && options.defaultStateDir.length > 0) {
    stateDir = path.resolve(policyDir, options.defaultStateDir);
  }
  if (!stateDir) {
    throw policyError("policy requires state_dir");
  }
  const repos = {};
  for (const [repoKey, repo] of Object.entries(raw.repos)) {
    repos[repoKey] = validateRepo(repoKey, repo, policyDir);
  }
  if (!isObject(raw.scopes)) {
    throw policyError("scopes must be an object");
  }
  const scopes = {};
  for (const [scopeKey, scope] of Object.entries(raw.scopes)) {
    scopes[scopeKey] = validateScope(scopeKey, scope, repos);
  }
  const gates = raw.gates === undefined ? {} : raw.gates;
  if (!isObject(gates)) {
    throw policyError("gates must be an object");
  }
  for (const gateKey of Object.keys(gates)) {
    if (!(gateKey in scopes)) {
      throw policyError(`gate references unknown scope: ${gateKey}`);
    }
    const byProject = gates[gateKey];
    if (!isObject(byProject)) {
      throw policyError(`gates ${gateKey} must be an object keyed by project`);
    }
    for (const [project, commands] of Object.entries(byProject)) {
      validateProjectSlug(project);
      if (
        !Array.isArray(commands)
        || !commands.every(
          (cmd) => Array.isArray(cmd) && cmd.length > 0 && cmd.every((arg) => typeof arg === "string"),
        )
      ) {
        throw policyError(`gates ${gateKey}.${project} must be an array of argv arrays`);
      }
    }
  }
  const bundles = {};
  if (raw.bundles !== undefined) {
    if (!isObject(raw.bundles)) {
      throw policyError("bundles must be an object");
    }
    for (const [bundleKey, bundle] of Object.entries(raw.bundles)) {
      bundles[bundleKey] = validateBundle(bundleKey, bundle, repos, scopes);
    }
  }
  return { schemaVersion: raw.schema_version, policyDir, stateDir, repos, scopes, gates, bundles };
}

export function loadPolicy(policyPath, { defaultStateDir } = {}) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(policyPath, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") throw err;
    throw policyError(`cannot parse policy file: ${err.message}`);
  }
  return validatePolicy(raw, path.dirname(policyPath), { defaultStateDir });
}

export function compileScope(policy, options = {}) {
  const { repo, scope, project } = options;
  const repoDef = Object.hasOwn(policy.repos, repo) ? policy.repos[repo] : undefined;
  if (!repoDef) {
    throw policyError(`unknown repo: ${repo}`);
  }
  const scopeKey = `${repo}-${scope}`;
  const scopeDef = Object.hasOwn(policy.scopes, scopeKey) ? policy.scopes[scopeKey] : undefined;
  if (!scopeDef) {
    throw policyError(`unknown scope: ${scopeKey}`);
  }
  const type = scopeDef.type;
  let resolvedProject = project;
  if (type === "project") {
    if (resolvedProject === undefined) resolvedProject = repoDef.project;
    if (typeof resolvedProject !== "string" || resolvedProject.length === 0) {
      throw projectRequiredError(`scope ${scopeKey} requires a project`);
    }
    validateProjectSlug(resolvedProject);
    if (repoDef.project !== undefined && resolvedProject !== repoDef.project) {
      throw policyError(
        `repo ${repo} is mapped to project ${repoDef.project}, not ${resolvedProject}`,
      );
    }
  }
  const substitute = (p) => (type === "project" ? p.replaceAll("{project}", resolvedProject) : p);
  const include = scopeDef.include.map(substitute).map(globToRegExp);
  const exclude = scopeDef.exclude.map(substitute).map(globToRegExp);
  const allowUntracked = scopeDef.allowUntracked.map(substitute).map(globToRegExp);
  const gatesByProject = Object.hasOwn(policy.gates, scopeKey) ? policy.gates[scopeKey] : undefined;
  const gates = gatesByProject && Object.hasOwn(gatesByProject, resolvedProject)
    ? gatesByProject[resolvedProject]
    : [];
  const gateCwd = path.resolve(repoDef.root, substitute(scopeDef.cwd));
  return {
    repo,
    scope,
    scopeKey,
    type,
    project: type === "project" ? resolvedProject : undefined,
    root: repoDef.root,
    remote: repoDef.remote,
    pushBranches: repoDef.pushBranches,
    commitBranches: repoDef.commitBranches,
    include,
    exclude,
    allowUntracked,
    gates,
    gateCwd,
    gateRequired: scopeDef.gateRequired,
  };
}

export function compileBundle(policy, { bundle } = {}) {
  if (typeof bundle !== "string" || !bundle) {
    throw policyError("bundle must be a non-empty string");
  }
  const bundleDef = policy.bundles && Object.hasOwn(policy.bundles, bundle)
    ? policy.bundles[bundle]
    : undefined;
  if (!bundleDef) {
    throw policyError(`unknown bundle: ${bundle}`);
  }
  const plans = bundleDef.parts.map((part) => compileScope(policy, {
    repo: bundleDef.repo,
    scope: part.scope,
    ...(part.project === undefined ? {} : { project: part.project }),
  }));
  const root = plans[0].root;
  if (plans.some((plan) => plan.root !== root)) {
    throw policyError(`bundle ${bundle} spans multiple repositories`);
  }
  return { repo: bundleDef.repo, bundle, root, plans };
}

export function matchesScope(plan, relPath) {
  if (!isSafeRelPath(relPath)) return false;
  for (const re of plan.exclude) {
    if (re.test(relPath)) return false;
  }
  for (const re of plan.include) {
    if (re.test(relPath)) return true;
  }
  return false;
}

export function allowsUntracked(plan, relPath) {
  if (!isSafeRelPath(relPath)) return false;
  if (!matchesScope(plan, relPath)) return false;
  for (const re of plan.allowUntracked) {
    if (re.test(relPath)) return true;
  }
  return false;
}

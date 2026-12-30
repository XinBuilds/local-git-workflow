import { mkdirSync } from "node:fs";
import path from "node:path";

import { writeFileAtomic } from "./atomic-write.mjs";
import { runDoctor } from "./doctor.mjs";
import { loadPolicy, validateProjectSlug } from "./policy.mjs";
import { generateOwnedManifest } from "./manifest.mjs";
import { planSync } from "./plan.mjs";
import { readState, resolvePolicyStateDir } from "./state.mjs";
import {
  commitBundle as realSyncBundleRepo,
  pushRepo as realPushRepo,
  receiveRepo as realReceiveRepo,
  syncRepo as realSyncRepo,
} from "./sync.mjs";
import { runInventoryCli } from "./triage.mjs";
import { readPackageVersion } from "./version.mjs";

const OK_STATUSES = new Set(["no_changes", "committed", "pushed", "received", "merged", "up_to_date"]);
const KNOWN_SCOPES = ["content", "project", "system", "tools", "state"];

const BOOL_FLAGS = {
  "--merge": "merge",
  "--plan": "plan",
  "--push": "push",
  "--json": "json",
  "--reviewed": "reviewed",
};

const VALUE_FLAGS = {
  "--bundle": "bundle",
  "--owned-manifest": "ownedManifest",
  "--project": "project",
  "--policy": "policy",
  "--repo": "repo",
  "--scope": "scope",
  "--session-id": "sessionId",
  "--out": "out",
};

function statusToExit(status) {
  return OK_STATUSES.has(status) ? 0 : 1;
}

function defaultPolicyPath() {
  return path.resolve(process.cwd(), "git-workflow.config.json");
}

function parse(argv) {
  const cmd = argv[0];
  const options = {};
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (Object.hasOwn(BOOL_FLAGS, token)) {
      options[BOOL_FLAGS[token]] = true;
    } else if (token === "--path") {
      let j = i + 1;
      if (rest[j] === undefined || rest[j].startsWith("--")) {
        return { error: "missing value for --path" };
      }
      options.paths ??= [];
      while (j < rest.length && !rest[j].startsWith("--")) {
        options.paths.push(rest[j]);
        j += 1;
      }
      i = j - 1;
    } else if (Object.hasOwn(VALUE_FLAGS, token)) {
      const key = VALUE_FLAGS[token];
      const value = rest[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return { error: `missing value for ${token}` };
      }
      options[key] = value;
      i += 1;
    } else if (token.startsWith("--")) {
      return { error: `unknown option: ${token}` };
    } else {
      return { error: `unexpected argument: ${token}` };
    }
  }
  return { cmd, options };
}

function validateSyncArgs({ repo, scope, project }, policy) {
  if (!repo || !scope) return { error: "sync requires --repo and --scope" };
  if (!Object.hasOwn(policy.repos, repo)) return { error: `invalid repo: ${repo}` };
  if (!KNOWN_SCOPES.includes(scope)) return { error: `invalid scope: ${scope}` };
  if (scope === "project" && project === undefined && policy.repos[repo].project === undefined) {
    return { error: "project scope requires --project <slug>" };
  }
  if (project !== undefined) {
    try {
      validateProjectSlug(project);
    } catch (err) {
      return { error: err.message };
    }
  }
  return {};
}

function runSyncCommand(options, deps) {
  const {
    repo, scope, project, push = false, plan = false, reviewed = false, policy, ownedManifest,
  } = options;
  if (plan && push) {
    return { exitCode: 2, reason: "--plan and --push are mutually exclusive" };
  }
  const resolvedPolicyPath = policy ?? defaultPolicyPath();
  let loaded;
  try {
    loaded = loadPolicy(resolvedPolicyPath);
  } catch (err) {
    return { exitCode: 2, reason: err.message, sync: [] };
  }
  const validation = validateSyncArgs({ repo, scope, project }, loaded);
  if (validation.error) return { exitCode: 2, reason: validation.error, sync: [] };
  if (plan) {
    try {
      return planSync({
        policy: loaded,
        policyPath: resolvedPolicyPath,
        repo,
        scope,
        project,
        ownedManifest,
      });
    } catch (err) {
      return { exitCode: 2, reason: err.message, ...(err.code ? { code: err.code } : {}) };
    }
  }
  if (!reviewed) {
    return { exitCode: 1, reason: "REVIEW_REQUIRED", sync: [] };
  }
  let result;
  try {
    result = deps.syncRepo({
      policyPath: resolvedPolicyPath,
      repo,
      scope,
      project,
      push,
      ownedManifest,
    });
  } catch (err) {
    return { exitCode: 2, reason: err.message, sync: [] };
  }
  return { exitCode: statusToExit(result.status), reason: result.reason, sync: [result] };
}

function runSyncBundleCommand(options, deps) {
  const { bundle, reviewed = false, policy, ownedManifest } = options;
  if (!bundle) return { exitCode: 2, reason: "sync-bundle requires --bundle", sync: [] };
  if (options.repo || options.scope || options.project || options.push || options.plan || options.merge) {
    return {
      exitCode: 2,
      reason: "sync-bundle accepts only --bundle, --policy, --owned-manifest, --reviewed and --json",
      sync: [],
    };
  }
  const resolvedPolicyPath = policy ?? defaultPolicyPath();
  try {
    loadPolicy(resolvedPolicyPath);
  } catch (err) {
    return { exitCode: 2, reason: err.message, sync: [] };
  }
  if (!reviewed) return { exitCode: 1, reason: "REVIEW_REQUIRED", sync: [] };
  let result;
  try {
    result = deps.syncBundleRepo({
      policyPath: resolvedPolicyPath,
      bundle,
      ownedManifest,
    });
  } catch (err) {
    return { exitCode: 2, reason: err.message, sync: [] };
  }
  return {
    exitCode: statusToExit(result.status),
    command: "sync-bundle",
    status: result.status,
    bundle,
    ...(result.commit ? { commit: result.commit } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    sync: [result],
  };
}

function runManifestCommand(options) {
  const { repo, scope, project, bundle, policy, sessionId, paths, out } = options;
  if (bundle && (repo || scope || project)) {
    return { exitCode: 2, reason: "manifest accepts either --bundle or --repo/--scope, not both" };
  }
  if (!bundle && (!repo || !scope)) {
    return { exitCode: 2, reason: "manifest requires --bundle or --repo and --scope" };
  }
  if (!Array.isArray(paths) || paths.length === 0) {
    return { exitCode: 2, reason: "manifest requires at least one --path" };
  }
  const resolvedPolicyPath = policy ?? defaultPolicyPath();
  let manifest;
  try {
    manifest = generateOwnedManifest({
      policyPath: resolvedPolicyPath,
      repo,
      scope,
      project,
      bundle,
      sessionId,
      paths,
    });
  } catch (err) {
    return { exitCode: 2, reason: err.message, ...(err.code ? { code: err.code } : {}) };
  }
  let outPath;
  if (out) {
    try {
      outPath = path.resolve(out);
      mkdirSync(path.dirname(outPath), { recursive: true });
      writeFileAtomic(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
    } catch (err) {
      return { exitCode: 2, reason: `cannot write manifest: ${err.message}` };
    }
  }
  return {
    exitCode: 0,
    command: "manifest",
    status: "created",
    manifest,
    ...(outPath ? { out: outPath } : {}),
  };
}

function runStatusCommand(options) {
  const resolvedPolicyPath = options.policy ?? defaultPolicyPath();
  let policy;
  try {
    policy = loadPolicy(resolvedPolicyPath);
    const state = readState(resolvePolicyStateDir(policy));
    return { exitCode: 0, state: state ?? null };
  } catch (err) {
    return { exitCode: 2, reason: err.message };
  }
}

function runPushCommand(options, deps) {
  const { repo, reviewed = false, policy } = options;
  const resolvedPolicyPath = policy ?? defaultPolicyPath();
  let loaded;
  try {
    loaded = loadPolicy(resolvedPolicyPath);
  } catch (err) {
    return { exitCode: 2, reason: err.message, sync: [] };
  }
  if (!repo || !Object.hasOwn(loaded.repos, repo)) {
    return { exitCode: 2, reason: `invalid repo: ${repo}`, sync: [] };
  }
  if (!reviewed) {
    return { exitCode: 1, reason: "REVIEW_REQUIRED", sync: [] };
  }
  let result;
  try {
    result = deps.pushRepo({ policyPath: resolvedPolicyPath, repo });
  } catch (err) {
    return { exitCode: 2, reason: err.message, sync: [] };
  }
  return { exitCode: statusToExit(result.status), reason: result.reason, sync: [result] };
}

function runReceiveCommand(options, deps) {
  const { repo, policy, merge = false } = options;
  const resolvedPolicyPath = policy ?? defaultPolicyPath();
  let loaded;
  try {
    loaded = loadPolicy(resolvedPolicyPath);
  } catch (err) {
    return { exitCode: 2, reason: err.message, sync: [] };
  }
  if (!repo || !Object.hasOwn(loaded.repos, repo)) {
    return { exitCode: 2, reason: `invalid repo: ${repo}`, sync: [] };
  }
  let result;
  try {
    result = deps.receiveRepo({ policyPath: resolvedPolicyPath, repo, merge: !!merge });
  } catch (err) {
    return { exitCode: 2, reason: err.message, sync: [] };
  }
  return { exitCode: statusToExit(result.status), reason: result.reason, sync: [result] };
}

function runDoctorCommand(options, deps) {
  const invalid = Object.keys(options).filter((key) => key !== "policy" && key !== "json");
  if (invalid.length > 0) {
    return { exitCode: 2, reason: `doctor does not accept --${invalid[0]}` };
  }
  return deps.doctor({ ...(options.policy !== undefined ? { policy: options.policy } : {}) });
}

function runVersionCommand(argv) {
  const wantsJson = argv.includes("--json");
  const invalid = argv.filter((token) => token !== "--json");
  if (invalid.length > 0) {
    const result = {
      exitCode: 2,
      command: "version",
      status: "blocked",
      reason: `unknown option for --version: ${invalid[0]}`,
    };
    if (wantsJson) console.log(JSON.stringify(result));
    return result;
  }
  let version;
  try {
    version = readPackageVersion();
  } catch (err) {
    const result = {
      exitCode: 2,
      command: "version",
      status: "blocked",
      reason: `cannot read package version: ${err.message}`,
    };
    if (wantsJson) console.log(JSON.stringify(result));
    return result;
  }
  const result = { exitCode: 0, command: "version", status: "ok", version };
  if (wantsJson) console.log(JSON.stringify(result));
  return result;
}

export function runCli(argv = process.argv.slice(2), deps = {}) {
  const resolvedDeps = {
    syncRepo: realSyncRepo,
    syncBundleRepo: realSyncBundleRepo,
    pushRepo: realPushRepo,
    receiveRepo: realReceiveRepo,
    doctor: runDoctor,
    ...deps,
  };
  if (argv[0] === "--version" || argv[0] === "-v") {
    return runVersionCommand(argv.slice(1));
  }
  if (argv[0] === "triage") {
    return { exitCode: runInventoryCli(argv.slice(1)) };
  }

  const parsed = parse(argv);
  if (parsed.error) return { exitCode: 2, reason: parsed.error };

  if (parsed.cmd !== "manifest" && (parsed.options.paths || parsed.options.out || parsed.options.sessionId)) {
    return { exitCode: 2, reason: "manifest-only option is not valid for this command" };
  }
  if (parsed.options.plan && parsed.cmd !== "sync") {
    return { exitCode: 2, reason: "--plan is only valid for sync" };
  }
  if (parsed.options.merge && parsed.cmd !== "receive") {
    return { exitCode: 2, reason: "--merge is only valid for receive" };
  }
  if (parsed.cmd === "manifest" && (parsed.options.plan || parsed.options.push || parsed.options.reviewed || parsed.options.ownedManifest)) {
    return { exitCode: 2, reason: "invalid option for manifest" };
  }
  if (parsed.options.bundle && !["manifest", "sync-bundle"].includes(parsed.cmd)) {
    return { exitCode: 2, reason: "--bundle is only valid for manifest or sync-bundle" };
  }

  let result;
  switch (parsed.cmd) {
    case "sync":
      result = runSyncCommand(parsed.options, resolvedDeps);
      break;
    case "sync-bundle":
      result = runSyncBundleCommand(parsed.options, resolvedDeps);
      break;
    case "push":
      result = runPushCommand(parsed.options, resolvedDeps);
      break;
    case "receive":
      result = runReceiveCommand(parsed.options, resolvedDeps);
      break;
    case "status":
      result = runStatusCommand(parsed.options);
      break;
    case "manifest":
      result = runManifestCommand(parsed.options);
      break;
    case "doctor":
      result = runDoctorCommand(parsed.options, resolvedDeps);
      break;
    default:
      result = { exitCode: 2, reason: `unknown command: ${parsed.cmd ?? "(none)"}` };
  }

  if (parsed.options.json) {
    console.log(JSON.stringify(result));
  } else if (parsed.cmd === "manifest" && result.exitCode === 0 && !result.out) {
    console.log(JSON.stringify(result.manifest, null, 2));
  }
  return result;
}

import { existsSync } from "node:fs";
import path from "node:path";

import {
  checkGitRuntime,
  checkNodeRuntime,
  checkPlatform,
  formatChecks,
} from "./environment.mjs";
import { loadPolicy } from "./policy.mjs";

export function runDoctor({
  policy,
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform,
  nodeVersion = process.versions.node,
} = {}, deps = {}) {
  const checks = [
    checkNodeRuntime({ nodeVersion }),
    checkGitRuntime({ env, gitCheck: deps.gitCheck }),
    checkPlatform(platform),
  ];

  const policyPath = policy ?? path.join(cwd, "git-workflow.config.json");
  if (policy !== undefined || existsSync(policyPath)) {
    const resolved = path.resolve(cwd, policyPath);
    if (!existsSync(resolved)) {
      checks.push({
        id: "policy",
        status: "fail",
        detail: `policy file not found: ${resolved}`,
        next: "Pass an existing --policy <path>, or create the policy file and rerun.",
      });
    } else {
      try {
        const loaded = loadPolicy(resolved);
        checks.push({
          id: "policy",
          status: "ok",
          detail: `${resolved} (${Object.keys(loaded.repos).length} repos, ${Object.keys(loaded.scopes).length} scopes)`,
        });
      } catch (err) {
        checks.push({
          id: "policy",
          status: "fail",
          detail: `${resolved}: ${err.message}`,
          next: "Fix the policy file, then rerun git-workflow doctor --policy <path>.",
        });
      }
    }
  }

  const failed = checks.some((item) => item.status === "fail");
  return {
    exitCode: failed ? 1 : 0,
    command: "doctor",
    status: failed ? "blocked" : "ok",
    checks,
  };
}

export function formatDoctorReport(result) {
  return formatChecks({
    title: "Environment check:",
    labels: { node: "Node", git: "Git", platform: "Platform", policy: "Policy" },
    checks: result.checks,
    ready: "ready to use git-workflow.",
    readOnly: "doctor is read-only; no files, Git state, or remote were changed.",
  });
}

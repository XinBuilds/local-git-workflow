import { spawnSync } from "node:child_process";

export const MIN_NODE_MAJOR = 20;

export function parseNodeMajor(version = process.versions.node) {
  const major = Number.parseInt(String(version).split(".")[0], 10);
  return Number.isFinite(major) ? major : 0;
}

export function checkNodeRuntime({ nodeVersion = process.versions.node } = {}) {
  const nodeMajor = parseNodeMajor(nodeVersion);
  const ok = nodeMajor >= MIN_NODE_MAJOR;
  return {
    id: "node",
    status: ok ? "ok" : "fail",
    detail: `v${nodeVersion} (requires >=${MIN_NODE_MAJOR})`,
    ...(ok
      ? {}
      : { next: "Install Node.js 20 or newer, open a new terminal, and rerun." }),
  };
}

export function checkGitRuntime({ env = process.env, gitCheck } = {}) {
  const git = typeof gitCheck === "function"
    ? gitCheck()
    : spawnSync("git", ["--version"], { encoding: "utf8", env });
  const ok = git && git.status === 0;
  return {
    id: "git",
    status: ok ? "ok" : "fail",
    detail: ok
      ? String(git.stdout || "").trim() || "git available"
      : String(git?.error?.message || "git was not found on PATH"),
    ...(ok
      ? {}
      : { next: "Install Git (Git for Windows on Windows), open a new terminal, and rerun." }),
  };
}

export function checkPlatform(platform = process.platform) {
  const supported = platform === "darwin" || platform === "linux";
  return {
    id: "platform",
    status: supported ? "ok" : "warn",
    detail: platform === "win32"
      ? "win32 (target support; not yet verified)"
      : String(platform),
    ...(supported
      ? {}
      : {
          next: platform === "win32"
            ? "Windows support remains a target until it passes real-environment verification."
            : "Run on macOS or Linux, or use a verified Windows environment.",
        }),
  };
}

export function formatChecks({ title, labels = {}, checks, ready, readOnly }) {
  const lines = [title];
  for (const check of checks) {
    lines.push(`${labels[check.id] ?? check.id}: ${check.status} (${check.detail})`);
  }
  if (readOnly) lines.push(`Changed: nothing — ${readOnly}`);
  const next = [...new Set(checks.filter((item) => item.next).map((item) => item.next))];
  if (next.length) lines.push(`Next: ${next.join(" ")}`);
  else if (ready) lines.push(`Next: ${ready}`);
  return lines.join("\n");
}

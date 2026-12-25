import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";

import { loadPolicy, compileScope, matchesScope, allowsUntracked } from "../src/policy.mjs";

const base = mkdtempSync(join(tmpdir(), "primary-sync-policy-test-"));

function fixture(name, obj) {
  const p = join(base, name);
  writeFileSync(p, JSON.stringify(obj, null, 2));
  return p;
}

const VALID_POLICY = {
  schema_version: 2,
  state_dir: ".state",
  repos: {
    primary: { root: "..", remote: "origin", push_branches: ["main"] },
    external: { root: "../../lui-primary-external", remote: "origin", push_branches: ["codex/*"] },
    "demo-app": {
      root: "../../lui-primary-external/projects/demo-app",
      remote: "origin",
      push_branches: ["main"],
      project: "demo-app",
    },
  },
  scopes: {
    "primary-content": { repo: "primary", include: ["00-inbox/**", "10-journal/**", "20-sources/**", "30-wiki/**"], exclude: [] },
    "primary-project": { repo: "primary", include: ["40-outputs/projects/{project}/**"], exclude: [] },
    "primary-system": { repo: "primary", include: ["90-system/**", "AGENTS.md", "40-outputs/projects/README.md"], exclude: ["90-system/state/*.lock"] },
    "external-project": {
      repo: "external",
      include: ["projects/{project}/**"],
      exclude: [
        "projects/{project}/**/out/**",
        "projects/{project}/**/runs/**",
        "projects/{project}/**/node_modules/**",
        "projects/{project}/**/dist/**",
        "projects/{project}/**/.venv/**",
        "projects/{project}/**/__pycache__/**",
      ],
      allow_untracked: [],
    },
    "demo-app-project": {
      repo: "demo-app",
      include: ["**"],
      exclude: ["**/out/**"],
      allow_untracked: [],
    },
  },
  gates: {
    "external-project": { "demo-app": [["node", "tests/scripts/run-preflight-v0-1.mjs", "--quiet"]] },
    "demo-app-project": { "demo-app": [["node", "tests/scripts/run-preflight-v0-1.mjs", "--quiet"]] },
  },
};

const policyPath = fixture("policy.json", VALID_POLICY);
const policy = loadPolicy(policyPath);

test("loadPolicy rejects invalid repo keys", () => {
  const p = fixture("unknown-repo.json", {
    schema_version: 2,
    state_dir: ".state",
    repos: {
      primary: { root: "..", remote: "origin", push_branches: ["main"] },
      Other: { root: "..", remote: "origin", push_branches: ["main"] },
    },
    scopes: {},
    gates: {},
  });
  assert.throws(() => loadPolicy(p), { code: "POLICY_INVALID" });
});

test("loadPolicy requires state_dir", () => {
  const p = fixture("missing-state-dir.json", {
    schema_version: 2,
    repos: {
      external: { root: "..", remote: "origin", push_branches: ["main"] },
    },
    scopes: {},
    gates: {},
  });
  assert.throws(() => loadPolicy(p), { code: "POLICY_INVALID" });
});

test("loadPolicy rejects unknown top-level key", () => {
  const p = fixture("unknown-key.json", {
    schema_version: 2,
    state_dir: ".state",
    repos: VALID_POLICY.repos,
    scopes: {},
    gates: {},
    bogus: true,
  });
  assert.throws(() => loadPolicy(p), { code: "POLICY_INVALID" });
});

test("loadPolicy rejects absolute repo root", () => {
  const p = fixture("absolute-root.json", {
    schema_version: 2,
    state_dir: ".state",
    repos: { app: { root: "/absolute/repo", remote: "origin", push_branches: ["main"] } },
    scopes: {},
    gates: {},
  });
  assert.throws(() => loadPolicy(p), { code: "POLICY_INVALID" });
});

test("loadPolicy rejects Windows absolute repo roots and state directories", () => {
  for (const [index, root] of ["C:/repo", "C:\\repo", "\\\\server\\share\\repo"].entries()) {
    const p = fixture(`windows-root-${index}.json`, {
      schema_version: 2,
      state_dir: ".state",
      repos: { app: { root, remote: "origin", push_branches: ["main"] } },
      scopes: {},
      gates: {},
    });
    assert.throws(() => loadPolicy(p), { code: "POLICY_INVALID" }, root);
  }
  for (const [index, stateDir] of ["C:/state", "C:\\state", "\\\\server\\share\\state"].entries()) {
    const p = fixture(`windows-state-${index}.json`, {
      schema_version: 2,
      state_dir: stateDir,
      repos: { app: { root: "..", remote: "origin", push_branches: ["main"] } },
      scopes: {},
      gates: {},
    });
    assert.throws(() => loadPolicy(p), { code: "POLICY_INVALID" }, stateDir);
  }
});

test("any repo key can declare a default project", () => {
  const p = fixture("any-repo-project.json", {
    schema_version: 2,
    state_dir: ".state",
    repos: {
      notes: {
        root: "..",
        remote: "origin",
        push_branches: ["main"],
        project: "notes",
      },
    },
    scopes: {
      "notes-project": {
        repo: "notes",
        include: ["projects/{project}/**"],
        exclude: [],
      },
    },
    gates: {},
  });
  const loaded = loadPolicy(p);
  assert.equal(loaded.repos.notes.project, "notes");
  assert.equal(compileScope(loaded, { repo: "notes", scope: "project" }).project, "notes");
});

test("loadPolicy rejects {project} in non-project scope", () => {
  const p = fixture("illegal-project.json", {
    schema_version: 2,
    state_dir: ".state",
    repos: VALID_POLICY.repos,
    scopes: {
      "primary-content": { repo: "primary", include: ["40-outputs/projects/{project}/**"], exclude: [] },
    },
    gates: {},
  });
  assert.throws(() => loadPolicy(p), { code: "POLICY_INVALID" });
});

test("compileScope rejects unknown scope", () => {
  assert.throws(() => compileScope(policy, { repo: "primary", scope: "nope" }), { code: "POLICY_INVALID" });
});

test("compileScope rejects unknown repo", () => {
  assert.throws(() => compileScope(policy, { repo: "bogus", scope: "content" }), { code: "POLICY_INVALID" });
});

test("compileScope requires project for project scope", () => {
  assert.throws(() => compileScope(policy, { repo: "primary", scope: "project" }), { code: "PROJECT_REQUIRED" });
  assert.throws(() => compileScope(policy, { repo: "external", scope: "project" }), { code: "PROJECT_REQUIRED" });
});

test("compileScope rejects project with glob metacharacters", () => {
  assert.throws(() => compileScope(policy, { repo: "external", scope: "project", project: "*" }), { code: "POLICY_INVALID" });
  assert.throws(() => compileScope(policy, { repo: "external", scope: "project", project: "demo-?" }), { code: "POLICY_INVALID" });
  assert.throws(() => compileScope(policy, { repo: "primary", scope: "project", project: "[abc]" }), { code: "POLICY_INVALID" });
});

test("compileScope rejects project slugs that are not one safe path segment", () => {
  for (const project of ["foo/bar", "/foo", "a b", "x:y", ".", "..", "\\evil"]) {
    assert.throws(
      () => compileScope(policy, { repo: "external", scope: "project", project }),
      { code: "POLICY_INVALID" },
    );
  }
});

test("compileScope substitutes project and applies exclusion first", () => {
  const plan = compileScope(policy, { repo: "external", scope: "project", project: "demo-app" });
  assert.equal(matchesScope(plan, "projects/demo-app/runtime/a.mjs"), true);
  assert.equal(matchesScope(plan, "projects/demo-app/out/a.mp4"), false);
  assert.equal(matchesScope(plan, "projects/other/runtime/a.mjs"), false);
  assert.equal(matchesScope(plan, "../secrets.txt"), false);
  assert.equal(matchesScope(plan, "/absolute/path.mjs"), false);
  assert.equal(allowsUntracked(plan, "projects/demo-app/runtime/new-file.mjs"), false);
});

test("primary content scope matches content roots only", () => {
  const plan = compileScope(policy, { repo: "primary", scope: "content" });
  assert.equal(matchesScope(plan, "10-journal/2026-12-22.md"), true);
  assert.equal(matchesScope(plan, "30-wiki/foo/bar.md"), true);
  assert.equal(matchesScope(plan, "90-system/primary-sync.md"), false);
});

test("primary system scope excludes lock files", () => {
  const plan = compileScope(policy, { repo: "primary", scope: "system" });
  assert.equal(matchesScope(plan, "AGENTS.md"), true);
  assert.equal(matchesScope(plan, "90-system/primary-sync.md"), true);
  assert.equal(matchesScope(plan, "90-system/state/closeout.lock"), false);
});

test("repo roots resolve relative to the policy file directory", () => {
  const policyDir = dirname(policyPath);
  assert.equal(policy.repos.primary.root, resolve(policyDir, ".."));
  assert.equal(policy.repos.external.root, resolve(policyDir, "../../lui-primary-external"));
  const plan = compileScope(policy, { repo: "external", scope: "project", project: "demo-app" });
  assert.equal(plan.root, policy.repos.external.root);
});

test("standalone project repo maps project, branches, gate and cwd from one repo entry", () => {
  const plan = compileScope(policy, { repo: "demo-app", scope: "project" });
  assert.equal(plan.project, "demo-app");
  assert.equal(plan.root, policy.repos["demo-app"].root);
  assert.deepEqual(plan.pushBranches, ["main"]);
  assert.deepEqual(plan.gates, [["node", "tests/scripts/run-preflight-v0-1.mjs", "--quiet"]]);
  assert.equal(plan.gateCwd, plan.root);
  assert.equal(plan.gateRequired, true);
  assert.equal(matchesScope(plan, "runtime/a.mjs"), true);
  assert.equal(matchesScope(plan, "runtime/out/a.mp4"), false);
});

test("standalone project repo rejects a conflicting --project value", () => {
  assert.throws(
    () => compileScope(policy, { repo: "demo-app", scope: "project", project: "other-project" }),
    { code: "POLICY_INVALID" },
  );
});

test("scope cwd stays inside repo root and substitutes project", () => {
  const p = fixture("cwd-policy.json", {
    ...VALID_POLICY,
    scopes: {
      ...VALID_POLICY.scopes,
      "external-project": {
        ...VALID_POLICY.scopes["external-project"],
        cwd: "projects/{project}",
      },
    },
  });
  const loaded = loadPolicy(p);
  const plan = compileScope(loaded, { repo: "external", scope: "project", project: "demo-app" });
  assert.equal(plan.gateCwd, join(loaded.repos.external.root, "projects", "demo-app"));
  assert.equal(plan.gateRequired, true);

  for (const cwd of ["../outside", "/absolute", "C:/outside", "projects/../../outside", "projects\\{project}"]) {
    const bad = fixture(`bad-cwd-${cwd.replaceAll("/", "_").replaceAll("\\", "x")}.json`, {
      ...VALID_POLICY,
      scopes: {
        ...VALID_POLICY.scopes,
        "external-project": { ...VALID_POLICY.scopes["external-project"], cwd },
      },
    });
    assert.throws(() => loadPolicy(bad), { code: "POLICY_INVALID" });
  }
});

test("scope matching stays case-sensitive on every platform", () => {
  const plan = compileScope(policy, { repo: "external", scope: "project", project: "demo-app" });
  assert.equal(matchesScope(plan, "projects/demo-app/runtime/a.mjs"), true);
  assert.equal(matchesScope(plan, "projects/Demo-App/runtime/a.mjs"), false);
});

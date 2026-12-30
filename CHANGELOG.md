# Changelog

## 0.11.0 — 2026-12-29

- Add `git-workflow sync-bundle --bundle <name> --reviewed` for one explicit cross-scope maintenance commit inside one repository; single-scope `sync` remains unchanged as the low-level primitive;
- Require an explicit policy `bundles.<name>` declaration whose component scopes all compile against the same repository; a dirty path claimed by multiple components blocks with `BUNDLE_SCOPE_OVERLAP`;
- Run every component gate before staging any path; any missing or failing gate blocks with a clean index and no commit;
- Support `manifest --bundle` and `sync-bundle --owned-manifest` so reviewed new/deleted files across component scopes keep the same five-layer ownership verification;
- Commit the accepted bundle as `<prefix>: <repo> bundle <name>` and record the bundle plus component scopes in controller state.

## 0.10.0 — 2026-12-25

- Extend CI to Ubuntu, macOS and Windows on Node.js 20 and 22, with one cross-platform installation smoke script; all six jobs pass, while Windows 10/11 real-machine verification remains outstanding and Windows is documented as an unverified target, not supported;
- Make state-file and installer shim writes atomic so failed writes preserve the previous file and clean temp files;
- Normalize Windows path validation across host platforms and cover Windows PATH case-insensitivity, manifest drive/backslash rejection, permission failures and lock cleanup;
- Harden manifest output writes and test portable realpath comparison plus cross-platform installer behavior.

## 0.9.0 — 2026-12-25

- Adopt MITNC-1.1 (MIT + No Capture License) as the source-available license with `Copyright (c) 2026 XinBuilds`; update the package to `SEE LICENSE IN LICENSE` and align the bundled Skill identifier;
- Keep `private: true` as the npm publication guard while the repository stays private until the cross-platform quality gate passes;
- Add issue-only contribution guidance, private vulnerability reporting, and a 0.x Semantic Versioning policy with CHANGELOG synchronization and no LTS commitment;
- Link and validate the license, collaboration, security, and versioning documents across both READMEs and the public-surface checks.

## 0.8.0 — 2026-12-25

- Add `git-workflow --version` with text and `--json` output, and keep the CLI, package and bundled Skill metadata on the same release version;
- Add an English README and human quick start covering installation, policy setup, read-only preview, explicit commit and push, trusted hooks/gates, single-writer ownership and failure recovery;
- Separate human setup/recovery steps from Agent decision rules in the bundled `triaging-local-git-changes` Skill and document its default no-push, concurrency and recovery boundaries;
- Extend the public-surface scan to the English README and document the release-version invariant in the architecture guide.

## 0.7.0 — 2026-12-25

- Add `git-workflow doctor` for read-only Node, Git, platform and optional policy diagnostics, with readable text or `--json`;
- Extend `scripts/install.mjs` with `--check`, preflight validation, and actionable `Problem` / `Changed` / `Next` failures that change nothing when a target conflicts;
- Add Windows installation fallbacks: a `git-workflow.cmd` shim and a directory junction for the Skill; Windows remains a target until real-environment verification;
- Show readable what-happened / what-changed / next-step errors for non-JSON CLI failures, including `triage`; keep `doctor` and `install --check` read-only reports and structured `--json` output;
- Document install diagnostics, first preview/commit steps and recovery guidance in the README.

## 0.6.0 — 2026-12-25

- Extract host adapter code and host-specific Skill references out of the public product; host integrations now live in their own private host repository and call the public core API;
- Require an explicit `state_dir` in every policy and remove host-specific repository and state-directory fallbacks from the generic core; host adapters can pass a fallback through `defaultStateDir` or the `stateDir` option;
- Make `git-workflow: <repo> <scope>` the default commit message while allowing callers to pass `commitPrefix` for a host-specific prefix;
- Remove host-only CLI subcommands from the public binary and installer checks;
- Replace host-specific fixtures, docs and examples with neutral names; keep the package private and `UNLICENSED` until the public and license decision.

## 0.5.0 — 2026-12-25

- Add explicit `receive --merge` for generic CLI and host entry points: on a diverged branch create one ordinary `--no-ff` merge commit with the remote branch, without rebase, history rewrite, or force push;
- Keep default `receive` fast-forward only; `--merge` still fast-forwards when possible (`received`), returns `up_to_date` when the remote is merely behind, returns `blocked_local_changes` when incoming paths overlap local staged/unstaged/untracked work, and aborts conflicts to `blocked_conflict` without leaving a merge in progress;
- Add `merged` to success statuses, `blocked_conflict` to blocking results, and reject `--merge` on commands other than `receive`;
- Cover the new behavior in core receive/CLI tests and host adapter tests; document it in README, architecture invariants, and the triaging-local-git-changes Skill references.

## 0.4.0 — 2026-12-24

- Add `git-workflow manifest` for schema v1 session-owned manifests generated only from explicit paths and current `HEAD`;
- Add read-only `--plan` for `sync`; host entry points may wrap it. It performs no Git, state, lock, gate, host artifact or remote writes, and rejects `--plan --push`;
- Separate `commit_branches` from `push_branches` with legacy fallback to `push_branches`; push remains explicit-only and fast-forward;
- Keep host adapters behind a separate API boundary so the generic core does not load host code;
- Document explicit push authorization, `--plan` and controlled branch/worktree rules; add rename-safe install checks and CI install smoke.

## 0.3.1 — 2026-12-23

- Add generic `git-workflow receive` for fast-forward-only receipt of commits produced on another device;
- Refuse diverged history and incoming paths that overlap local staged, unstaged, or untracked work while preserving unrelated dirty work.

## 0.3.0 — 2026-12-23

- Add optional `sync --owned-manifest <path>` for file-level session ownership while other sessions have dirty files in the same scope;
- Verify manifest base ancestry, before/after SHA-256, worktree content before and after gates, and staged index blobs before commit;
- Block on `OWNED_MANIFEST_INVALID`, `OWNED_MANIFEST_BASE_INVALID`, `OWNED_PATH_OUT_OF_SCOPE`, or `FOREIGN_CHANGE_DETECTED` without staging or committing foreign WIP;
- Explicit manifest entries may add untracked files or delete tracked files; existing scope-only behavior remains unchanged when `--owned-manifest` is omitted.

## 0.2.0 — 2026-12-23

- Add generic `git-workflow push --reviewed` for fast-forward push of completed commits without touching dirty worktrees;
- Refine shared-branch policy: foreign uncommitted WIP is never committed or modified; completed ancestor commits may be published together by push-only.

## 0.1.1 — 2026-12-23

- Expand the triage guidance for shared branches with mixed unpushed commits and foreign dirty scope files;
- Add shared-branch recovery guidance with live-remote verification, commit-ownership reporting, and explicit push/rewrite safety checks.

## 0.1.0 — 2026-12-23

- Extract the generic core and history from a private host adapter;
- Add the generic `git-workflow` CLI (`triage`, `sync`, `status`);
- Support configurable `state_dir`, arbitrary repository keys, default `project`, per-project gates and `gate_required`;
- Absorb the `triaging-local-git-changes` Skill and compatible read-only inventory entry.

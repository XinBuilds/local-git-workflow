---
name: triaging-local-git-changes
description: Read-only-first triage and gated sync of local Git working trees and branches. Use when asked what local changes remain, which files should be committed, ignored, or backed up, why a branch is ahead/behind/diverged, how to handle a shared branch with mixed unpushed commits, how to clean up a dirty repository safely, or how to sync completed changes at session closeout.
license: LicenseRef-MITNC-1.1
metadata:
  version: "0.10.0"
  compatibility: Requires git. The bundled product CLI and inventory wrapper require Node.js 20+. GitHub PR inspection may use gh CLI.
---

# Triaging Local Git Changes

Safely inspect local Git state, classify every change with repository evidence, recommend an action, and execute only through the approved controller after review.

This skill covers local working-tree triage. For PR Standards/Spec review use `code-review`; for final verification use `verification-before-completion`; for branch landing choices use `finishing-a-development-branch`.

## Non-negotiable rules

1. **Read-only by default; session-closeout invocation authorizes safe local commits only.** Do not stage, commit, push, fetch, merge, rebase, reset, stash, clean, move, or delete until the user approves the proposed scope. When the user explicitly invokes this skill for session closeout or gated sync, that invocation authorizes only the controlled local scoped commit defined below. Push requires an explicit `--push` (or explicit `push` command) and a task that does not forbid push; invoking this skill, `sync`, or a host closeout entry never implies push. `receive --merge` is a separate explicit controlled command for bringing remote commits into a diverged branch; without `--merge`, `receive` stays fast-forward only. History rewrite, destructive cleanup, and committing foreign WIP always need separate authorization.
2. **Preserve user work.** Never run `git reset --hard`, `git clean`, or broad delete commands. Move uncertain files to a recoverable backup location instead of deleting them.
3. **Repository docs are the truth source.** Before classifying, read the nearest `AGENTS.md`, project `README.md`, relevant `.gitignore`, and recent tracked history. A file name alone is not evidence.
4. **Never mix unrelated scopes.** One commit should cover one project, feature, or data snapshot. Do not use `git add -A` across a mixed dirty tree.
5. **Trust and run project gates; never fake a pass.** Hooks and gates are repository-controlled code. Operate only in repositories the user trusts. Run existing hooks and gates normally. Never use `--no-verify`, skip a gate, force-push, or edit hooks/tests/gate commands to manufacture a green result; history rewrite still needs explicit approval.
6. **Use one writer per working tree and respect concurrent work.** Treat each shared working tree and branch as single-writer: parallel agents use isolated worktrees or branches. Another session may modify other files in the same scope. Commit only paths proven to belong to this session, preferably through an owned manifest; never commit or modify same-file foreign WIP.
7. **Independent repositories stay independent.** Commit nested repos/submodules inside their own repository, then update and commit the outer gitlink separately.
8. **Model recommends; user decides ambiguous ownership.** Ask before deciding whether a new project, skill pack, media set, or nested-fork WIP belongs in version control.
9. **Ahead is not ownership, but completed history is publishable.** On a shared branch, `ahead N` can include completed commits from other sessions. Do not claim or rewrite them. Never commit or modify foreign uncommitted WIP; completed ancestor commits may be published with this branch by a fast-forward push-only call under the shared-branch policy.

## Workflow

### 1. Inventory facts without mutation

Prefer the product CLI's read-only triage:

```bash
git-workflow triage --json <repo>
```

If the CLI is not on `PATH`, run the bundled compatibility wrapper, which calls the same implementation:

```bash
node ~/.agents/skills/triaging-local-git-changes/scripts/inventory.mjs <repo> --json
```

It runs Git with optional locks disabled and reports branch, upstream divergence, staged/unstaged/untracked entries, operation markers, worktrees, and nested repositories. It never fetches or writes files.

If the script is unavailable, use read-only Git commands such as:

```bash
git status --porcelain=v1 -z --untracked-files=all
git diff --stat
git diff --cached --stat
git branch -vv
git worktree list --porcelain
```

Do not infer upstream state from stale remote refs. Use `gh pr view`/`gh api` when available, or report that a fetch is required.

### 2. Gather repository evidence

For each non-empty project bucket:

- read the project's `AGENTS.md` and `README.md`;
- inspect staged or unstaged diff, not only paths;
- check `.gitignore` and `git ls-files` to see whether the path is intentionally tracked;
- check whether the change is generated by a script or is reproducible;
- identify the project's test/preflight command and run it before committing;
- detect nested `.git` directories and treat them as separate repositories.

### 3. Classify every dirty item

Use `references/classification-rules.md`. Typical buckets:

- tracked source/docs/config;
- tracked/untracked generated artifacts;
- temporary files and outputs;
- media/large assets;
- third-party clones;
- nested repos/submodules;
- active other-session WIP;
- ambiguous ownership requiring user confirmation.

Every item in the final report must appear in exactly one bucket and include evidence.

### 4. Present a decision table

Report in this shape:

| Bucket | Paths/count | Evidence | Recommended action | Needs confirmation |
|---|---|---|---|---|

Also state:

- repository/branch/head and upstream relationship;
- when `ahead > 0`: the live remote tip if checked, the local-only commit list, and per-commit scope/owner evidence;
- whether GitHub/PR state was checked live or from cached refs;
- what will be backed up before any move;
- what verification will run after each commit.

### 5. Execute approved scope only

Use `--plan` first when the scope is ambiguous or another session may have WIP:

```bash
git-workflow sync --policy <config> --repo <key> --scope <scope> --plan --json
```

`--plan` is read-only: it creates no Git, state, lock, commit, gate-run, or remote writes. It reports candidates, deferred paths and known blockers without claiming gates passed. `--plan` with `--push` is invalid (exit 2).

After explicit approval, first determine which controller owns the target repository:

- If the repository is covered by a `git-workflow` policy or by a host adapter, read `references/sync-controller.md`. Use that controller instead of raw Git commands; do not pass `--reviewed` or a host-specific review flag until the required semantic and test review is actually complete.
- If the branch is ahead, read `references/shared-branch-recovery.md`. Distinguish completed local-only commits from foreign uncommitted WIP. `sync --push` runs the commit phase first; use the controller's separate `push` command to publish completed history without touching dirty files.
- If no controller covers the repository, use the generic steps below.

Automatic closeout decision:

1. When the selected scope contains only this task's dirty files, use the normal scoped sync.
2. When the same scope also contains foreign dirty files but this task's files are distinct, create an owned manifest for only this session's paths and run `sync --owned-manifest <manifest.json>`. The manifest records `session_id`, `base_head`, and each path's before/after SHA-256.
3. The controller must verify the base ancestry, worktree hashes before and after gates, and staged index blobs. If it returns `FOREIGN_CHANGE_DETECTED`, stop: another writer changed a listed file. Do not guess hunks or include it in another commit.
4. If another session owns the same file, report that file as deferred; other disjoint owned files may still be committed through the manifest.
5. Only when the caller explicitly requested push with `--push` (and the task does not forbid it), publish completed local history with the push-only command after branch policy and live fast-forward checks pass. `commit_branches` permits local commits; `push_branches` alone permits push. A fast-forward push may publish other sessions' completed ancestor commits; list them in the result.
6. Do not run either phase when the remote diverged, hooks/gates fail, or ownership of uncommitted changes is ambiguous.

Generic controller-free path:

1. Take a backup branch or recoverable copy when rewriting/moving local state.
2. Stage only the approved paths.
3. Run the repository's normal hooks and project tests.
4. Commit with a scope-specific message.
5. Verify `git status` and commit contents.
6. Push only when separate approval/scope allows it; prefer fast-forward or `--force-with-lease`.
7. Never touch files that appeared from another active session mid-operation; stop and report.

## Failure recovery

Treat a non-zero exit or blocking status as unfinished work. Read `Error`, `Changed`, `Next`, `status`, `reason`, and `blocking`/`deferred` fields before choosing another action. Never report a blocked gate, mismatch, conflict, or unverified change as complete.

1. Start with read-only checks when available: `git-workflow --version`, `git-workflow doctor [--policy <path>]`, `node scripts/install.mjs --check`, `git-workflow sync ... --plan --json`, and `git-workflow triage --json <repo>`.
2. On `REVIEW_REQUIRED`, review the actual diff, repository instructions, and gates first; rerun with `--reviewed` only after that review and within the user's authorization.
3. On `INDEX_NOT_CLEAN`, `ACTIVE_LOCK`, or `LOCKED`, stop and report the existing index or lock. Leave the index, operation markers, and foreign files untouched; do not unstage, remove locks, reset, or clean.
4. On `GATE_FAILED`, `GATE_NOT_CONFIGURED`, or `commit_failed`, fix the underlying cause and rerun. Never bypass hooks with `--no-verify` or weaken tests or gates.
5. On `FOREIGN_CHANGE_DETECTED`, a same-file overlap, or a manifest hash mismatch, stop. Report the affected paths and do not guess hunks or regenerate a manifest as cover for unreviewed changes.
6. On `blocked_conflict`, rely on the reported abort outcome only. If automatic abort failed or `Changed` is not verified, inspect Git operation markers and the index, then report the unresolved state for user action.
7. On `blocked_remote`, `blocked_network`, or `blocked_local_changes`, report the blocker without force-pushing or rewriting history. Use `receive --merge` only when an explicit merge was requested.
8. On an unknown failure or `Changed: not verified`, inspect `git status`, staged paths, operation markers, and the remote state before retrying a mutating command.

## Stop conditions

Stop and ask the user when:

- a file's ownership or purpose cannot be proven from repo evidence;
- a destructive operation, history rewrite, or branch deletion is proposed;
- another session/lane is actively modifying the same files;
- foreign uncommitted WIP touches the same file (or the owned manifest returns `FOREIGN_CHANGE_DETECTED`); disjoint foreign files in the same scope are not a blocker when the manifest can isolate this task;
- a local-only commit looks incomplete, secret-bearing, or otherwise unsafe to publish, rather than a completed shared-branch commit;
- push was not explicitly requested with `--push`, or the task forbids push;
- push-only would be non-fast-forward, branches are not allowed, or the remote diverged;
- tests or hooks fail for reasons that may be real defects;
- secrets or credentials are suspected — report path/line only, never print values;
- a nested repo needs its own commit/PR decision;
- a branch/PR target is ambiguous.

## Output expectations

End read-only triage with:

1. concise verdict and safety status;
2. buckets with counts and clear recommendations;
3. explicit list of items needing user confirmation;
4. next safe action.

When the branch is ahead, add a compact local-only commit table with commit, scope, owner evidence, and whether pushing the branch would include it.

When push-only proceeds, report that every listed completed ancestor commit was published, and explicitly state which foreign dirty files were left untouched.

End sync execution with one result per repository: `no_changes`, `committed`, `pushed`, or the exact blocking reason. Never report a blocked gate or non-fast-forward remote as successful.

Never describe `MERGEABLE` as “correct”; it only means no textual conflict under current GitHub state.

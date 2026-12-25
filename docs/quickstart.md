# Quick start

This is the human walkthrough for installing `local-git-workflow`, checking it, previewing a scoped change, committing it explicitly, pushing only when intended, and recovering from a blocked run. Coding agents use [`skills/triaging-local-git-changes/SKILL.md`](../skills/triaging-local-git-changes/SKILL.md) instead of copying these steps into their own instructions.

## 1. Check requirements and install

You need Node.js 20+ and Git. macOS and Linux are supported platforms. Windows 10/11 with Git for Windows is an unverified target and is not claimed as supported; `windows-latest` CI tests pass for Node 20 and 22, but Windows 10/11 real-machine testing is still outstanding.

On Windows, the installer targets a `git-workflow.cmd` shim and a directory junction. Run the same commands from a terminal where Node.js and Git are on `PATH`; Windows remains an unverified target, not a supported platform, until Windows 10/11 real-machine verification passes.

```bash
node scripts/install.mjs
node scripts/install.mjs --check
```

`--check` is read-only. If a target already exists and is not managed by this installer, the installer stops with `Problem`, `Changed: nothing`, and `Next`; move or back up that target and rerun. Add the reported bin directory to `PATH`, open a new terminal, and continue.

## 2. Verify the version and environment

```bash
git-workflow --version
git-workflow --version --json
git-workflow doctor
```

The CLI version matches `package.json` and the bundled Skill's `metadata.version`. `doctor` is read-only and checks Node.js, Git, platform status, and an optional policy file. If you already have a policy file, run:

```bash
git-workflow doctor --policy git-workflow.config.json
```

## 3. Add a policy to the target repository

Copy [`examples/single-repo.config.json`](../examples/single-repo.config.json) to the target repository as `git-workflow.config.json`, or start from [`examples/multi-repo.config.json`](../examples/multi-repo.config.json). Adjust:

- the repository key and `root`;
- `remote` and `push_branches` (and optional `commit_branches`);
- the default `project` when using project scopes;
- scope `include` / `exclude` paths;
- the project gate commands under `gates`.

Keep `state_dir` outside version-controlled product files; the example uses a directory under `.git`. Hooks and gates run repository-controlled code, so use the tool only on a repository you trust.

## 4. Preview without writing

Read-only preview performs no Git, state, lock, gate, or remote writes:

```bash
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --plan --json
```

Inspect `plan.candidates`, `deferred`, and `blocking`. Do not add `--push` to a plan; `--plan --push` is rejected with exit code 2. The plan does not claim that gates passed.

## 5. Review and commit explicitly

Read the actual diff and repository instructions, then run the relevant gates or tests. `sync` does not reach its Git write path without `--reviewed`:

```bash
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --reviewed --json
```

Without `--push`, this command only runs its gated local commit path and does not push. It does not stage unrelated paths or clear an existing index.

## 6. Push only when intended

Push is never implied by the Skill, `sync`, or a manifest. When a push is explicitly intended for the allowed branch:

```bash
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --reviewed --push --json
```

To publish completed local commits without running a new commit phase, use the separate command:

```bash
git-workflow push --policy git-workflow.config.json \
  --repo app --reviewed --json
```

Pushes are fast-forward only. A diverged remote returns `blocked_remote`; it never forces or rewrites history. `receive` is fast-forward only unless `--merge` is explicitly supplied for one ordinary merge commit.

## 7. Multiple sessions and single-writer ownership

Treat each shared working tree and branch as single-writer: parallel agents should work in isolated worktrees or branches. If the selected scope also contains another session's dirty files, do not commit or clean them. Generate an owned manifest from only this session's reviewed paths:

```bash
git-workflow manifest --policy git-workflow.config.json \
  --repo app --scope project --session-id <id> \
  --path runtime/a.mjs --out owned-manifest.json --json

git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --owned-manifest owned-manifest.json \
  --reviewed --json
```

The manifest records `base_head` and before/after SHA-256 values. The controller checks ancestry, worktree hashes before and after gates, and staged index blobs. Any mismatch returns `FOREIGN_CHANGE_DETECTED` and leaves other dirty files untouched. If another session also owns the same path, stop and report it; do not guess hunks or remove their work.

## 8. Hooks, gates, and failure recovery

Hooks and policy gates are executable project code. Run them as part of the workflow, and never bypass them with `--no-verify` or weaken tests or gates to get a passing result.

Text-mode failures report `Error`, `Changed`, and `Next`. Treat any non-zero exit or blocking status as unfinished:

- `REVIEW_REQUIRED`: review the diff, repository rules, and gates before rerunning with `--reviewed`.
- `INDEX_NOT_CLEAN`, `ACTIVE_LOCK`, or `LOCKED`: leave the existing index, locks, and operation markers in place; wait or report them. Do not reset, clean, or remove a lock.
- `FOREIGN_CHANGE_DETECTED`: stop and report the affected path; do not regenerate a manifest to cover unreviewed changes.
- `blocked_conflict`: the merge was aborted and reported. If automatic abort failed or `Changed` is not verified, inspect Git operation markers and the index before taking further action.
- `blocked_remote`, `blocked_network`, or `blocked_local_changes`: preserve local work and report the blocker. Do not force push.
- Gate or hook failure: fix the underlying cause and rerun; do not bypass the check.
- Unknown failure or `Changed: not verified`: inspect `git status`, staged paths, operation markers, and remote state before retrying a mutation.

Use read-only diagnostics while recovering:

```bash
git-workflow --version
git-workflow doctor --policy git-workflow.config.json
node scripts/install.mjs --check
git-workflow triage --json /path/to/repo
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --plan --json
```

For command and policy details, see [`README.en.md`](../README.en.md) and [`README.md`](../README.md).

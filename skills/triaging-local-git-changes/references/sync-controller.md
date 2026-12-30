# Sync Controller

Use this reference when a repository is covered by `git-workflow` policy or by a host adapter.

## Generic CLI

```bash
git-workflow sync --policy <config> --repo <key> --scope <scope> \
  [--project <slug>] [--owned-manifest <manifest.json>] --reviewed [--plan] [--push] [--json]
git-workflow sync-bundle --policy <config> --bundle <name> \
  [--owned-manifest <manifest.json>] --reviewed [--json]
git-workflow manifest --policy <config> --repo <key> --scope <scope> \
  [--project <slug>] [--session-id <id>] --path <repo-relative-posix-path>... [--out <path>] [--json]
git-workflow manifest --policy <config> --bundle <name> \
  [--session-id <id>] --path <repo-relative-posix-path>... [--out <path>] [--json]
git-workflow push --policy <config> --repo <key> --reviewed [--json]
git-workflow receive --policy <config> --repo <key> [--merge] [--json]
git-workflow status --policy <config> [--json]
```

- Pass `--reviewed` only after reading the relevant repository docs and diff, running or reviewing required tests/gates, and confirming the scope belongs to this task.
- `--plan` is a read-only preview: no Git/index/state/lock/gate/remote writes. `--plan --push` exits 2.
- `--push` is attempted only when explicitly requested, after a successful commit phase or when no new changes remain; gates still run before push. Invoking the Skill or `sync` without `--push` never pushes.
- `push` is push-only: it publishes existing commits when branch policy and fast-forward checks pass, without staging, committing, or modifying dirty worktree files. It still runs the repository's pre-push hook.
- `--json` returns a single parseable result. Treat any status other than `no_changes`, `committed`, `pushed`, `up_to_date` as not complete.
- `receive` is fast-forward only by default. With explicit `--merge`, a diverged branch receives one ordinary `--no-ff` merge commit instead of blocking; fast-forwardable remotes still return `received`, a remote that is merely behind returns `up_to_date`, incoming paths overlapping local uncommitted work return `blocked_local_changes`, and merge conflicts are aborted and reported as `blocked_conflict`. Success statuses are `received`, `merged`, `up_to_date`; `receive --merge` never rebases or force-pushes and does not push by itself.
- `--owned-manifest` narrows candidates to `scope ∩ manifest`; the manifest lists this session's paths plus `base_head` and before/after SHA-256. The controller checks worktree content before and after gates and staged index blobs. Any mismatch returns `FOREIGN_CHANGE_DETECTED`; other dirty files stay untouched.
- `sync-bundle` is the explicit higher-level maintenance interface over single-scope `sync`: policy `bundles.<name>` lists multiple component scopes in one repository. The controller verifies disjoint ownership, runs every component gate before staging, then creates one `<prefix>: <repo> bundle <name>` commit. One failed gate means no staged paths and no commit.

## Policy model

- `repos.<key>` declares `root`, `remote`, `push_branches`, optional `commit_branches` and optional default `project`;
- `commit_branches` controls local commit permission and defaults to `push_branches` when omitted; `push_branches` controls push permission only.
- `scopes.<repo>-<scope>` selects paths and may set `cwd`, `allow_untracked`, `exclude`, `gate_required`;
- `gates.<scope>.<project>` contains argv arrays run before commit/push;
- `state_dir` is relative to the policy file; lock and state never enter a worktree.

## Safety

- Never use raw Git as a substitute when a controller covers the repository.
- Never pass `--reviewed` on behalf of a user or another session without the semantic review.
- Untracked new files are not collected by default. Add them deliberately or ignore them.
- With `--owned-manifest`, explicitly listed untracked new files are deliberate opt-ins; unlisted untracked files remain untouched.
- `manifest` generates schema v1 only from explicit `--path` values and current `HEAD`; it does not read `git status` or file times. Scope-external, excluded, absolute, parent and duplicate paths are rejected.
- If the target scope contains mixed ownership, use an owned manifest only for disjoint paths owned by this session. If another session edits the same file or the manifest guard reports `FOREIGN_CHANGE_DETECTED`, stop before committing.
- Host adapters may define their own scopes and internal manifests; the generic core only sees the scope and manifest passed to it.
- Never work around `GATE_FAILED`, `GATE_NOT_CONFIGURED`, `INDEX_NOT_CLEAN`, `BRANCH_NOT_ALLOWED`, `blocked_remote`, `blocked_local_changes`, `blocked_conflict`, or `blocked_network`.

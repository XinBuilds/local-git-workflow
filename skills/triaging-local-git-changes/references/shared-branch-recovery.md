# Shared Branch With Mixed Unpushed Commits

Read this reference when a shared branch is ahead of its remote and the local-only range or dirty worktree involves more than one session.

## Core distinction

- **Completed committed history:** commits already on the shared branch are immutable ancestry. A fast-forward push publishes the branch and all of its completed local-only commits. This does not modify any worktree or commit dirty files.
- **Uncommitted foreign WIP:** tracked/untracked working-tree changes owned by another session. Never stage, commit, modify, move, or discard them.

Do not deadlock a shared branch merely because its completed ancestry includes another session's commit. The safe automatic action is:

1. Commit only this task's reviewed tracked changes through a controller if its scope is free of foreign dirty files.
2. Push completed history separately with the push-only command when the branch is allowed and the live remote is an ancestor.
3. Report which completed commits were published and which foreign dirty files were left untouched.

## Read-only inventory

1. Run `git-workflow triage --json <repo>` to get branch, cached upstream, staged/unstaged/untracked entries, worktrees, and operation markers.
2. Confirm the live remote without mutating refs:

   ```bash
   git ls-remote <remote> refs/heads/<branch>
   ```

3. Inspect every local-only commit:

   ```bash
   git log --format='%h %ad %s' --date=iso <remote>/<branch>..HEAD
   git show --stat --oneline <commit>
   ```

4. Classify each commit from scope, touched paths, timestamps, ownership or state evidence, and session context. Author name alone is weak evidence when one user runs multiple sessions.
5. Compare dirty tracked paths with the controller scope. A controller `sync --push` runs its commit phase first and can absorb foreign dirty files; the separate `push` command does not.

## Decision rules

### Remote is an ancestor (fast-forwardable)

Use push-only for the branch's completed history only when push was explicitly requested with `--push` (or the explicit `push` command) and the task does not forbid push. This applies whether the local-only commits are all from this task or include completed commits from other sessions; no extra confirmation is needed solely because another session's completed commit is in the ancestry.

Before pushing, still verify:

- the current branch is allowed by policy;
- the live remote is an ancestor of `HEAD`;
- no commit in the local-only range looks incomplete, secret-bearing, or ambiguous rather than completed;
- controller push-only or normal pre-push hooks pass.

### Dirty worktree contains foreign WIP

- Leave foreign tracked and untracked files untouched.
- Do not call controller `sync --push` when foreign dirty tracked files match that sync scope.
- If this task still has tracked changes to commit and shares the same controller scope with foreign dirty files, the commit phase cannot isolate them: report the commit as deferred/blocked.
- Completed commits can still be pushed with push-only; push never includes dirty worktree contents.

### This task's changes are uncommitted and its scope is clean

- Run the normal scoped commit path through the controller after review and gates.
- Then push completed history independently with push-only. Do not bundle push into a second commit attempt.

### Remote is ahead or diverged

- Never merge, rebase, force-push, or rewrite automatically. `push` stays fast-forward only.
- When the user explicitly wants commits from another device (for example mobile Obsidian Git) brought into a diverged local branch, use the controlled `receive --merge` command instead of raw Git: it creates at most one ordinary merge commit, blocks incoming paths overlapping local uncommitted work, aborts on conflicts, and never rebases or force-pushes.
- Stop and report; preserve any evidence and dirty work.
- An approved recovery uses a backup branch plus isolated worktree/clone; it is separate from routine closeout.

### Dropping or moving already committed history

Dropping a foreign commit, rebasing shared `main`, cherry-picking to a side branch, or changing a published ref is history/branch surgery. It always needs explicit approval, a backup branch, and isolation from active sessions. Routine closeout never does this.

## Controller commands

Generic:

```bash
# Commit this task's clean scope (only when scope has no foreign dirty tracked files)
git-workflow sync --policy <config> --repo <key> --scope <scope> \
  [--project <slug>] --reviewed --json

# Read-only preview before a mixed-ownership commit
git-workflow sync --policy <config> --repo <key> --scope <scope> --plan --json

# Publish already committed history; worktree stays untouched
git-workflow push --policy <config> --repo <key> --reviewed --json
```

Host adapters use their own entry point and options but call the same generic core. Local commits follow `commit_branches`; push follows `push_branches` only and is never implicit.

- `sync --push` still commits first; use it only when the selected scope contains this task's work and no foreign tracked dirty files, and only when `--push` was explicitly requested.
- `push` is push-only: it does not stage or commit dirty files. It enforces branch policy, live fast-forward ancestry, and pre-push hooks.
- A successful `push` publishes every completed ancestor commit on that branch; the result report must name the other-session commits included, if any.

## Required report

Include:

- local `HEAD`, live remote tip, cached upstream, ahead/behind, and fast-forwardability;
- local-only commit table: `commit | scope | owner evidence | published by push-only`;
- dirty buckets and whether any dirty path entered a commit (normally none);
- commit result and push result separately: `committed`/`no_changes` plus `pushed`/`up_to_date`/blocking reason;
- foreign dirty files explicitly listed as untouched.

Example conclusion: “Remote is an ancestor. `sync --push` is unsafe because the scope contains another session's dirty state; run push-only instead. It publishes the three completed commits already on `main` and leaves the dirty worktree untouched.”

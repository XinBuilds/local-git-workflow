# Classification Rules

Use this reference after collecting read-only Git facts. Apply repository-specific `AGENTS.md` and README rules first; generic rules below are fallbacks.

## Evidence hierarchy

1. Repository operating contract (`AGENTS.md`, project `AGENTS.md`).
2. Project README and documented workflow.
3. `.gitignore` plus `git ls-files` history showing whether a path is intentionally tracked.
4. Generator script / drift check / test output.
5. Diff content and timestamps.
6. File name heuristics only as a last hint.

If two evidence sources conflict, report the conflict and stop on that path.

## Buckets and allowed actions

| Bucket | Signals | Allowed action after approval | Do not |
|---|---|---|---|
| Tracked source/docs/config | tracked files with semantic diff; project tests exist | run tests; commit scoped paths | mix multiple projects in one commit |
| Tracked data snapshot | directory historically tracked; `.gitignore` only skips caches/private files; project has data self-check | run project checks; commit as data snapshot | assume generated means disposable |
| Tracked generated output / mirror | README says generated, but files are tracked; generator/drift check exists | regenerate with project script; commit output with source | hand-edit generated files; separate mirror from source |
| Temporary / untracked generated output | `*.tmp`, `/out/`, `.generated-runtime.json`, build sidecars untracked | move to recoverable backup; optionally add ignore rule in separate scoped commit | delete without backup; commit by accident |
| Media / large assets | large binary/audio/video; project docs say local-only or regenerable | keep local; add targeted `.gitignore` when policy supports it | commit large media automatically |
| Third-party clone | directory contains its own `.git`; README names upstream repo | ignore clone directory in outer repo; use nested repo separately | commit cloned body into outer repo |
| Nested repo/submodule | outer status shows `M path`; `git ls-files -s` shows mode `160000` | inspect inside nested repo; commit there; then commit outer gitlink | `git add -A` outer tree and absorb nested WIP |
| Imported skill or package | `LICENSE`, `UPSTREAM.md`, pinned commit, registry/README convention | verify provenance/license/tests; update registry; commit as a group | silently add unregistered third-party code |
| Active other-session WIP | lane/session state says running; files appear mid-operation; locks exist | leave untouched; commit only disjoint current-session paths through a hash-checked owned manifest; report same-file conflicts | commit, clean, move, or hunk-guess those files |
| Host-managed per-session state | path owned by a host adapter and keyed by session or item | commit only this session's state via the host's manifest/scope | include other sessions' state, legacy baselines, or shared host documents |
| Old draft superseded by merged work | file differs from merged version; path already exists on target branch | back up externally, remove from active branch, sync target | overwrite newer merged content with old draft |
| Ambiguous ownership | new project/skill/media with no docs or history | ask user with recommended default | guess and commit/delete |

## Branch and PR states

- `up-to-date`: local HEAD equals upstream. No sync action.
- `behind` and fast-forwardable: fetch then `merge --ff-only` or equivalent safe fast-forward; protect dirty local work first.
- `ahead`: local commits not on upstream; verify branch/PR target and inspect commit ownership. Completed local-only ancestors from other sessions may be published together by a fast-forward push-only call; foreign dirty WIP must remain untouched. Read `shared-branch-recovery.md`.
- `diverged`: never force or merge blindly; identify which commits belong to which branch, preserve backups, and choose split/rebase with user approval.
- `ahead` in a stale local ref is not proof; remote PR state must be checked live or fetched.
- `MERGEABLE`/`CLEAN`: no textual conflict only; still review Spec and Standards.

## Preview and publish boundaries

- `--plan` previews candidates/deferred/blockers and writes nothing; it does not run gates or claim that gates passed.
- `commit_branches` controls local commit permission; `push_branches` controls push permission. A feature branch may commit while push returns `blocked_branch`.
- Host-specific scopes and commands belong to that host's controller; do not pass host-only flags to the generic CLI.

## Commit granularity

- One project or one logical feature per commit.
- Keep source and its tracked generated mirror together when a drift check ties them.
- Keep data snapshot commits separate from source commits.
- Use messages that name the project/scope and outcome, e.g. `feat(sample-project): ...`, `data(metrics-snapshot): ...`.
- Never include unrelated dirty files merely because they are already present.

## Recovery and safety

- Before moving uncertain files, copy/move them under a workspace backup directory with original relative paths preserved.
- Prefer moving to deleting; if deletion is requested, confirm exact paths.
- Before rewriting a remote branch, create a local backup branch and use `--force-with-lease` pinned to the observed remote HEAD.
- Temporary isolation: clone/fetch into a separate review directory or create a detached worktree instead of operating in a dirty main checkout.
- Existing pre-commit/pre-push hooks are mandatory; fix their findings or stop.

## Verification examples

- JS/TS project: `npm test`, plus project preflight/drift check if documented.
- Documentation repositories: link checks, status/config checks, and project `AGENTS.md` hooks.
- Generated project: run its documented `--check` command before committing generated docs/facts.
- Skill packages: run included tests and check upstream license/provenance metadata; verify runtime copies or symlinks.

## This-session precedents

- Two unrelated commits were mixed into a shared-branch PR: remove them from that PR branch; preserve them on a separate branch.
- Another sync tool had staged an old draft: pause it, back up the old draft, commit local work on a backup branch, fast-forward main, replay content, rerun hooks.
- `node/runtime` was a generated mirror tracked by Git: rebuild with the project script and run the drift check before committing with source.
- Third-party clone directories and raw media were present untracked: verify README/`.gitignore` intent and ignore the whole path, keeping files on disk.
- Another active session lane created new files during cleanup: do not commit or move them; report them as active WIP.
- A shared scope contained both current-session and foreign dirty files: use `--owned-manifest` with only current-session paths and hashes; verify foreign files remain dirty and unchanged after the commit.
- Nested third-party forks were independent git repos: inspect their internal branches and generated sidecars; never hide their WIP inside an outer commit.
- A shared `main` was ahead by three completed commits: two from the current documentation task sat on top of another session's completed commit, while other-session closeout state files were dirty. The correct action was push-only of the completed history; `sync --push` had to be avoided because it would commit the foreign dirty scope. The earlier “wait for the other session” default deadlocked shared-main closeout and was replaced by independent push-only.

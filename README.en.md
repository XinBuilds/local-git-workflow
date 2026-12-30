# local-git-workflow

[中文](README.md) | [Quick start](docs/quickstart.md)

A portable local Git workflow tool. It first inventories changes read-only, then applies a policy to decide which tracked paths may pass project gates, whether incoming history may be received (fast-forward by default, or one explicit merge), and when a fast-forward push is allowed. It does not execute project tasks, write product code, or call AI models.

## Components

- `bin/git-workflow.mjs`: generic CLI with `triage`, `sync`, `push`, `receive`, `status`, `manifest`, `doctor`, and `--version`;
- `src/`: zero-runtime-dependency generic core;
- `skills/triaging-local-git-changes/`: the public Skill that gives coding agents decision and recovery rules; released at the same version as the CLI;
- `examples/`: single-repository and multi-repository policy examples;
- `scripts/install.mjs`: installer with read-only `--check` diagnostics;
- `docs/quickstart.md`: step-by-step first use for humans.

## Requirements

- Node.js 20 or newer;
- Git;
- Supported platforms: macOS and Linux. Windows 10/11 with Git for Windows is an unverified target and is not claimed as supported. GitHub Actions passes Product tests and installation smoke on `windows-latest` for Node 20 and 22, but that does not replace Windows 10/11 real-machine verification.

## Install

```bash
node scripts/install.mjs
```

Check the environment and current installation without writing anything:

```bash
node scripts/install.mjs --check
```

The installer creates:

- on POSIX: `~/.local/bin/git-workflow` linked to `bin/git-workflow.mjs`, and `~/.agents/skills/triaging-local-git-changes` linked to the Skill directory;
- on Windows (target, not yet verified on a real machine): `%USERPROFILE%\.local\bin\git-workflow.cmd` shim and a directory junction at `%USERPROFILE%\.agents\skills\triaging-local-git-changes`; administrator file-symlink privileges are not required.

Use `--bin-dir <dir>`, `--skills-dir <dir>`, `--no-bin`, `--no-skill`, and `--json` to adjust the installation. `node scripts/install.mjs --help` lists all options. The installer preflights every target before writing; if a target is an unmanaged file or directory, it refuses to overwrite it and reports `Problem`, `Changed: nothing`, and `Next`. Move or back up that path, then rerun. Add the bin directory to `PATH` as prompted, open a new terminal, and run the checks below.

## Check versions and environment

```bash
git-workflow --version
git-workflow --version --json
git-workflow doctor
git-workflow doctor --policy git-workflow.config.json
```

`--version --json` returns a structured `version` result. The CLI version, `package.json`, and the bundled Skill's `metadata.version` are kept identical by tests. `doctor` is read-only: it checks Node.js 20+, Git, platform status, and an optional policy file. Windows reports target support rather than verified support; a passing `windows-latest` CI run does not replace Windows 10/11 real-machine verification or change the supported-platform scope.

## First use

The complete walkthrough is in [docs/quickstart.md](docs/quickstart.md). The short path is:

1. Copy `examples/single-repo.config.json` to the target repository as `git-workflow.config.json`, then adjust the repository key, remote, branches, project, paths, and gate commands.
2. Preview without writing Git, state, locks, gates, or the remote:

   ```bash
   git-workflow sync --policy git-workflow.config.json \
     --repo app --scope project --plan --json
   ```

3. After reviewing the diff, repository instructions, gates, and any deferred paths, commit explicitly:

   ```bash
   git-workflow sync --policy git-workflow.config.json \
     --repo app --scope project --reviewed --json
   ```

4. Only when a push is actually intended, add `--push`:

   ```bash
   git-workflow sync --policy git-workflow.config.json \
     --repo app --scope project --reviewed --push --json
   ```

Text-mode CLI failures print `Error`, `Changed`, and `Next`. `doctor` and `install --check` report read-only checks with `Changed: nothing`. `--json` keeps the structured result. A non-zero exit or blocking status is not completion.

## Safety boundaries

### No push by default

Running the Skill, `sync`, or a manifest never implies push. Push requires an explicit `--push` or the separate `push` command and an allowed branch. Pushes are fast-forward only; divergence returns `blocked_remote` and never falls back to force push. `receive` is fast-forward only unless `--merge` is explicitly passed for one ordinary merge commit.

### Single-writer working trees and foreign work

Treat each shared working tree and branch as single-writer. Parallel agents should use isolated worktrees or branches. When a scope also contains another session's dirty files, commit only this session's reviewed paths through an owned manifest:

```bash
git-workflow manifest --policy git-workflow.config.json \
  --repo app --scope project --session-id <id> \
  --path runtime/a.mjs --out owned-manifest.json --json

git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --owned-manifest owned-manifest.json \
  --reviewed --json
```

The manifest records `base_head` and before/after SHA-256 values. The controller verifies ancestry, worktree hashes, and staged index blobs; any mismatch returns `FOREIGN_CHANGE_DETECTED` without committing or altering other dirty files. If another session owns the same file, stop and report it. Do not guess hunks, clean foreign work, remove active locks, or clear an existing index.

### Trusted hooks and gates

Git hooks and policy gates execute repository-controlled code. Use this tool only on repositories you trust. Run existing hooks and gates normally; never use `--no-verify`, skip a required gate, or weaken tests or gate commands to manufacture a green result. A failing gate is a blocker to investigate and fix, not a prompt to bypass the check.

### Failure recovery

Recover from the reported state rather than retrying a mutation blindly:

- Read `Error`, `Changed`, and `Next` in text mode, or inspect `status`, `reason`, and `blocking`/`deferred` in JSON. Use `git-workflow doctor`, `node scripts/install.mjs --check`, `git-workflow sync ... --plan --json`, or `git-workflow triage --json <repo>` for read-only diagnosis.
- `REVIEW_REQUIRED`: review the actual diff, repository rules, and gates first; only then rerun with `--reviewed` when authorized.
- `INDEX_NOT_CLEAN`, `ACTIVE_LOCK`, `LOCKED`: leave the existing index, locks, and operation markers alone; wait or report them.
- `FOREIGN_CHANGE_DETECTED` or a same-file overlap: stop and report the path; do not overwrite it or regenerate a manifest to hide unreviewed changes.
- `blocked_conflict`: report whether automatic abort succeeded. If abort failed or `Changed` is not verified, inspect Git operation markers and the index before doing anything else.
- `blocked_remote`, `blocked_network`, `blocked_local_changes`: preserve local work and report the blocker. Do not force push; use `receive --merge` only when an explicit merge is intended.
- Unknown failures or `Changed: not verified`: inspect `git status`, staged paths, operation markers, and remote state before retrying.

## Command reference

```bash
# Read-only inventory; never fetches, stages, commits, or pushes
git-workflow triage --json /path/to/repo

# Read-only preview; no Git, state, lock, gate, or remote writes
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --plan --json

# Explicit scoped sync; Git writes happen only with --reviewed
git-workflow sync --policy git-workflow.config.json \
  --repo app --scope project --reviewed [--plan] [--push] [--json]

# Commit several policy-declared scopes as one maintenance commit after every component gate
git-workflow sync-bundle --policy git-workflow.config.json \
  --bundle maintenance --owned-manifest session-owned.json --reviewed --json

# Generate a session-owned manifest from explicit paths (schema v1)
git-workflow manifest --policy git-workflow.config.json \
  --repo app --scope project --session-id <id> \
  --path <repo-relative-posix-path> --out session-owned.json --json

# Publish completed local history only; never stages, commits, or touches dirty files
git-workflow push --policy git-workflow.config.json --repo app --reviewed --json

# Receive by fast-forward only, or explicitly create one merge commit on divergence
git-workflow receive --policy git-workflow.config.json --repo app [--merge] --json

# Read the most recent successful event
git-workflow status --policy git-workflow.config.json --json
```

## Policy boundaries

- `schema_version: 2`, with a required `state_dir` relative to the policy file; locks and state stay there and never enter a worktree or commit; policy paths (`root`, `state_dir`, `cwd`) and manifest paths use relative POSIX `/` paths, and drive prefixes or backslashes are rejected;
- `repos.<key>` declares `root`, `remote`, `push_branches`, optional `commit_branches`, and optional default `project`; any repository key is allowed;
- project scopes require a gate unless `gate_required: false` is explicit; gates are argv arrays and run from the repository root unless a scope overrides `cwd`;
- optional `bundles` declare one repository and two or more component scope parts; a bundle changes commit grouping only and never bypasses component matching, gates or ownership checks;
- `commit_branches` controls local commits (falling back to `push_branches`); `push_branches` controls push only;
- untracked files are excluded by default unless explicitly allowed or listed in an owned manifest; `--plan --push` is rejected with exit code 2.
- `sync-bundle` runs every component gate before staging; one failure produces no staged paths and no commit, while success creates one `<prefix>: <repo> bundle <name>` commit; overlapping component ownership blocks with `BUNDLE_SCOPE_OVERLAP`; `manifest --bundle` creates the owned manifest for the same bundle.

## License, contributions, and versioning

- **License:** **MIT + No Capture License (MITNC-1.1)**, `Copyright (c) 2026 XinBuilds`; see [LICENSE](LICENSE) for the complete terms. This is a source-available license, not an OSI open-source license. Individuals and companies may still use, modify, and sell the work under its terms; the exclusions and conditions are defined only by the LICENSE text.
- **Contributions:** issues are welcome for bugs and ideas; code pull requests are not accepted at this stage. See [CONTRIBUTING.md](CONTRIBUTING.md).
- **Security:** use GitHub private vulnerability reporting and do not post credentials or exploit details publicly. See [SECURITY.md](SECURITY.md).
- **Versioning:** the 0.x line uses Semantic Versioning; breaking changes must update [CHANGELOG.md](CHANGELOG.md); no LTS is promised. See [docs/versioning.md](docs/versioning.md).

## Human and Agent entry points

Humans use this README and the [quick start](docs/quickstart.md) for installation, preview, commit, push, and recovery. Coding agents load `skills/triaging-local-git-changes/SKILL.md` and only the references they need; the Skill defines judgment and recovery rules and calls the generic CLI. Optional host adapters live outside this product and import the public core API.

## Tests

```bash
npm test
```

Tests create temporary Git repositories and bare remotes; they do not touch real working trees or the network.

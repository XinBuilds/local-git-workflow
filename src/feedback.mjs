const FAILURE_GUIDES = Object.freeze({
  REVIEW_REQUIRED: {
    problem: "This write command needs explicit review confirmation.",
    unchanged: "nothing — no files were staged, committed, pushed, or changed by git-workflow.",
    next: "Review the diff and gates, then rerun the same command with --reviewed.",
  },
  GATE_FAILED: {
    problem: "A project gate failed before staging or committing.",
    unchanged: "nothing by git-workflow — no paths were staged, committed, or pushed (the gate itself may have written files).",
    next: "Read the gate output, fix the failure, then rerun.",
  },
  GATE_NOT_CONFIGURED: {
    problem: "The selected scope requires a gate but none is configured.",
    unchanged: "nothing — no paths were staged, committed, pushed, or changed by git-workflow.",
    next: "Add a gate to the policy, or explicitly set gate_required to false.",
  },
  POLICY_INVALID: {
    problem: "The policy or command arguments are invalid.",
    unchanged: "nothing — no files, Git state, or remote were changed.",
    next: "Fix the policy or arguments, then run git-workflow doctor --policy <path>.",
  },
  INDEX_NOT_CLEAN: {
    problem: "The Git index already contains staged changes.",
    unchanged: "nothing — git-workflow did not stage, unstage, commit, or push anything.",
    next: "Commit or unstage the existing staged changes, then rerun.",
  },
  ACTIVE_LOCK: {
    problem: "Another operation or lock is currently active.",
    unchanged: "nothing — no paths were staged, committed, pushed, or changed by git-workflow.",
    next: "Wait for the other operation to finish or inspect the reported lock, then rerun.",
  },
  LOCKED: {
    problem: "Another git-workflow instance holds the state lock.",
    unchanged: "nothing — no paths were staged, committed, pushed, or changed by git-workflow.",
    next: "Wait for the other run to finish, then rerun.",
  },
  BRANCH_NOT_ALLOWED: {
    problem: "The current branch is not allowed for this operation.",
    unchanged: "nothing — no commit or push was performed.",
    next: "Switch to an allowed branch or update the branch policy, then rerun.",
  },
  blocked_branch: {
    problem: "The current branch is not allowed for push.",
    unchanged: "nothing — no remote branch was changed.",
    next: "Switch to an allowed branch or update push_branches, then rerun.",
  },
  blocked_remote: {
    problem: "The remote cannot be fast-forwarded from the current branch.",
    unchanged: "nothing — local and remote history were left unchanged.",
    next: "Inspect the branch and remote; use receive --merge only when an explicit merge is intended.",
  },
  blocked_local_changes: {
    problem: "Incoming changes overlap local uncommitted or untracked files.",
    unchanged: "nothing — no incoming commit was applied and local work was left untouched.",
    next: "Commit, move, or back up the reported local files, then rerun.",
  },
  blocked_conflict: {
    problem: "The merge produced conflicts and was aborted.",
    unchanged: "nothing — HEAD, index, and worktree were restored to their pre-merge state.",
    next: "Resolve the conflict with your normal Git workflow, then continue.",
  },
  blocked_network: {
    problem: "Git could not reach the remote.",
    unchanged: "nothing — no received or pushed history was changed.",
    next: "Check network and remote access, then retry.",
  },
  FOREIGN_CHANGE_DETECTED: {
    problem: "A file changed during the operation or no longer matches the owned manifest.",
    unchanged: "nothing — no commit was created and foreign changes were left in place.",
    next: "Inspect the changed file, regenerate the manifest after review, then rerun.",
  },
  commit_failed: {
    problem: "git commit failed after the scope was prepared.",
    unchanged: "nothing — no commit was created and prepared paths were restored when possible.",
    next: "Read the hook or Git output, fix the failure, then rerun.",
  },
  STAGE_FAILED: {
    problem: "Staging the selected scope failed.",
    unchanged: "no commit or push was created; git-workflow attempted to restore its staged paths. If restoration failed, inspect git status and the index.",
    next: "Inspect the working tree and index, fix the failure, then rerun.",
  },
  STAGE_MISMATCH: {
    problem: "The staged paths did not match the selected scope.",
    unchanged: "no commit or push was created; git-workflow attempted to restore its staged paths. Inspect the index if restoration failed.",
    next: "Inspect git status and diff --cached, then rerun.",
  },
  GIT_STATUS_FAILED: {
    problem: "Git status could not be read while preparing the commit.",
    unchanged: "no commit or push was created; git-workflow attempted to restore its staged paths. Inspect the index if restoration failed.",
    next: "Inspect git status and the index, then rerun.",
  },
});

function knownCode(result) {
  const blocking = Array.isArray(result.blocking) ? result.blocking[0] : undefined;
  const sync = Array.isArray(result.sync) ? result.sync[0] : undefined;
  for (const candidate of [result.code, blocking?.code, result.reason, sync?.status]) {
    if (typeof candidate === "string" && Object.hasOwn(FAILURE_GUIDES, candidate)) return candidate;
  }
  return undefined;
}

function reasonText(result) {
  const sync = Array.isArray(result.sync) ? result.sync[0] : undefined;
  const blocking = Array.isArray(result.blocking) ? result.blocking[0] : undefined;
  for (const candidate of [sync?.reason, result.reason, blocking?.message]) {
    if (typeof candidate === "string" && !/^[A-Z][A-Z0-9_]+$/.test(candidate)) return candidate;
  }
  return undefined;
}

function usageError(reason) {
  return /^(unknown command|unknown option|missing value|unexpected argument|manifest requires|doctor does not accept|sync requires|invalid --|invalid repo:|invalid scope:|project scope requires)/i.test(reason);
}

function guideFor(code, reason, command) {
  if (code === "blocked_conflict" && /automatic abort failed/i.test(reason ?? "")) {
    return {
      problem: "The merge produced conflicts and automatic abort failed; a merge may still be in progress.",
      unchanged: "not safe to claim nothing changed — a merge may still be in progress; inspect git status and the conflicting paths.",
      next: "Resolve or abort the merge with your normal Git workflow, then continue.",
    };
  }
  if (code) return FAILURE_GUIDES[code];
  if (command === "triage") {
    return {
      problem: `Triage failed: ${reason || "unknown error"}`,
      unchanged: "nothing — triage is read-only; no files, Git state, or remote were changed.",
      next: "Check the repository path and arguments; run git-workflow doctor --json if the environment may be the problem.",
    };
  }
  if (reason && usageError(reason)) {
    return {
      problem: `Command rejected: ${reason}`,
      unchanged: "nothing — the command was rejected before working tree, index, or remote operations.",
      next: "Check the command arguments and rerun.",
    };
  }
  return {
    problem: `Command failed: ${reason || "unknown error"}`,
    unchanged: "not verified — inspect the working tree, index, and any output path before retrying.",
    next: "Fix the reported error; run git-workflow doctor --json if the environment may be the problem.",
  };
}

export function formatCliFailure(result = {}, command = "") {
  const code = knownCode(result);
  const reason = reasonText(result);
  const guide = guideFor(code, reason, command);
  const label = code || (command ? `${command} error` : "CLI_ERROR");
  const lines = [`Error: ${guide.problem} [${label}]`];
  if (reason && !guide.problem.includes(reason) && reason !== code) lines.push(`Detail: ${reason}`);
  lines.push(`Changed: ${guide.unchanged}`);
  lines.push(`Next: ${guide.next}`);
  return lines.join("\n");
}

#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  INSTALL_HELP,
  checkInstall,
  executePlan,
  formatCheckReport,
  formatInstallReport,
  planInstall,
  resolveInstallOptions,
} from "./install-lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const options = resolveInstallOptions(process.argv.slice(2));
const context = { ...options, repoRoot };
if (options.error) {
  if (options.json) console.log(JSON.stringify({ exitCode: 2, error: options.error }));
  else {
    console.error(`Install failed: ${options.error}`);
    console.error("Changed: nothing");
    console.error("Next: run `node scripts/install.mjs --help` and correct the arguments.");
  }
  process.exitCode = 2;
} else if (options.help) {
  console.log(INSTALL_HELP);
} else if (options.check) {
  const result = checkInstall(context);
  if (options.json) console.log(JSON.stringify(result));
  else console.log(formatCheckReport(result));
  process.exitCode = result.exitCode;
} else {
  const plan = planInstall(context);
  if (plan.blockers.length) {
    if (options.json) {
      console.log(JSON.stringify({
        exitCode: 1,
        command: "install",
        status: "blocked",
        ok: false,
        changed: [],
        already: [],
        blockers: plan.blockers,
      }));
    } else {
      console.error("Install failed:");
      for (const blocker of plan.blockers) {
        console.error(`Problem: ${blocker.problem}`);
        console.error(`Next: ${blocker.next}`);
      }
      console.error("Changed: nothing");
    }
    process.exitCode = 1;
  } else {
    const executed = executePlan(plan, { platform: options.platform });
    if (!executed.ok) {
      const changed = executed.changed.map((action) => action.target);
      for (const dir of executed.createdDirs ?? []) {
        changed.push(`${dir} (created directory)`);
      }
      if (executed.partial) {
        changed.push(`${executed.partial.target} (partially updated; inspect this target)`);
      }
      const next = executed.partial
        ? `Inspect ${executed.partial.target}, restore or relink it, then rerun the installer.`
        : `Fix the problem above${executed.error.remaining.length ? `, then reinstall ${executed.error.remaining.join(", ")}` : ""}.`;
      if (options.json) {
        console.log(JSON.stringify({
          exitCode: 1,
          command: "install",
          status: "failed",
          ok: false,
          changed,
          already: executed.already,
          error: executed.error,
          next,
        }));
      } else {
        console.error(`Install failed while installing ${executed.error.id}: ${executed.error.message}`);
        console.error(`Changed: ${changed.length ? changed.join(", ") : "nothing"}`);
        console.error(`Next: ${next}`);
      }
      process.exitCode = 1;
    } else {
      const pathOnPath = checkInstall(context).checks.find((item) => item.id === "path");
      const next = !options.noBin && pathOnPath?.status === "warn"
        ? [pathOnPath.next]
        : [];
      const summary = {
        exitCode: 0,
        command: "install",
        status: "installed",
        ok: true,
        changed: executed.changed,
        already: executed.already,
        blockers: [],
        next,
      };
      if (options.json) console.log(JSON.stringify(summary));
      else console.log(formatInstallReport(summary));
    }
  }
}

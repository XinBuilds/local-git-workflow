#!/usr/bin/env node
import { runCli } from "../src/cli.mjs";
import { formatDoctorReport } from "../src/doctor.mjs";
import { formatCliFailure } from "../src/feedback.mjs";

const args = process.argv.slice(2);
const result = runCli(args);
const json = args.includes("--json");
if (!json && result?.command === "version" && result.exitCode === 0) {
  console.log(`git-workflow ${result.version}`);
} else if (!json && result?.command === "doctor" && Array.isArray(result.checks)) {
  console.log(formatDoctorReport(result));
} else if (!json && result?.exitCode !== 0 && args[0] !== "triage") {
  console.error(formatCliFailure(result, args[0]));
}
if (Number.isInteger(result?.exitCode)) process.exitCode = result.exitCode;

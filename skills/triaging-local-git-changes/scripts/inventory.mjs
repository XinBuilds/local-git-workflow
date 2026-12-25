#!/usr/bin/env node
import { runInventoryCli } from "../../../src/triage.mjs";

process.exitCode = runInventoryCli(process.argv.slice(2));

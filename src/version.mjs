import { readFileSync } from "node:fs";

export function readPackageVersion() {
  const parsed = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  if (typeof parsed.version !== "string" || parsed.version.trim() === "") {
    throw new Error("package.json version must be a non-empty string");
  }
  return parsed.version;
}

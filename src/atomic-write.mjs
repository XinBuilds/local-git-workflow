import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

function tempPathFor(target) {
  return path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
}

export function writeFileAtomic(target, data, { encoding = "utf8", mode, fsOps = {} } = {}) {
  const ops = { writeFileSync, renameSync, rmSync, ...fsOps };
  const temp = tempPathFor(target);
  try {
    const options = { encoding };
    if (mode !== undefined) options.mode = mode;
    ops.writeFileSync(temp, data, options);
    ops.renameSync(temp, target);
  } catch (err) {
    try {
      ops.rmSync(temp, { force: true });
    } catch {
      // Preserve the original failure when cleanup itself also fails.
    }
    throw err;
  }
}

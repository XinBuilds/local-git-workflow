import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  OWNED_MANIFEST_SCHEMA_VERSION,
  loadOwnedManifest,
  parseOwnedManifest,
} from "../src/manifest.mjs";

const BEFORE = "a".repeat(64);
const AFTER = "b".repeat(64);
const BASE = "1".repeat(40);

function validManifest(overrides = {}) {
  return {
    schema_version: 1,
    session_id: "session-alpha",
    base_head: BASE,
    files: [{ path: "runtime/a.mjs", before_sha256: BEFORE, after_sha256: AFTER }],
    ...overrides,
  };
}

test("parseOwnedManifest accepts a valid v1 manifest and keeps exact metadata", () => {
  assert.equal(OWNED_MANIFEST_SCHEMA_VERSION, 1);
  assert.deepEqual(parseOwnedManifest(validManifest()), {
    schemaVersion: 1,
    sessionId: "session-alpha",
    baseHead: BASE,
    files: [{ path: "runtime/a.mjs", beforeSha256: BEFORE, afterSha256: AFTER }],
  });
});

test("parseOwnedManifest rejects malformed shapes, hashes, paths and duplicates", () => {
  const invalidCases = [
    ["object-required", null],
    ["schema", validManifest({ schema_version: 2 })],
    ["unknown-top-key", validManifest({ extra: true })],
    ["session-id", validManifest({ session_id: "  " })],
    ["base-head", validManifest({ base_head: "1234" })],
    ["files-empty", validManifest({ files: [] })],
    ["unknown-file-key", validManifest({ files: [{ path: "a", before_sha256: BEFORE, after_sha256: AFTER, x: 1 }] })],
    ["absolute-path", validManifest({ files: [{ path: "/tmp/a", before_sha256: BEFORE, after_sha256: AFTER }] })],
    ["windows-drive-path", validManifest({ files: [{ path: "C:/runtime/a.mjs", before_sha256: BEFORE, after_sha256: AFTER }] })],
    ["windows-backslash-path", validManifest({ files: [{ path: "runtime\\a.mjs", before_sha256: BEFORE, after_sha256: AFTER }] })],
    ["empty-segment", validManifest({ files: [{ path: "runtime//a.mjs", before_sha256: BEFORE, after_sha256: AFTER }] })],
    ["parent-path", validManifest({ files: [{ path: "../a", before_sha256: BEFORE, after_sha256: AFTER }] })],
    ["bad-before-hash", validManifest({ files: [{ path: "a", before_sha256: "xyz", after_sha256: AFTER }] })],
    ["both-null", validManifest({ files: [{ path: "a", before_sha256: null, after_sha256: null }] })],
    ["duplicate-path", validManifest({
      files: [
        { path: "a", before_sha256: BEFORE, after_sha256: AFTER },
        { path: "a", before_sha256: null, after_sha256: AFTER },
      ],
    })],
  ];
  for (const [label, raw] of invalidCases) {
    assert.throws(
      () => parseOwnedManifest(raw),
      (err) => err?.code === "OWNED_MANIFEST_INVALID",
      `expected OWNED_MANIFEST_INVALID for ${label}`,
    );
  }
});

test("loadOwnedManifest maps missing or broken JSON to OWNED_MANIFEST_INVALID", () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-owned-manifest-"));
  const broken = join(dir, "broken.json");
  writeFileSync(broken, "{not json", "utf8");
  assert.throws(
    () => loadOwnedManifest(join(dir, "missing.json")),
    (err) => err?.code === "OWNED_MANIFEST_INVALID",
  );
  assert.throws(
    () => loadOwnedManifest(broken),
    (err) => err?.code === "OWNED_MANIFEST_INVALID",
  );
});

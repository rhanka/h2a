import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isolateDirectHostConfig } from "./helpers/direct-host-config.js";

const first = {
  path: "skills/h2a/SKILL.md",
  currentDigest: "a".repeat(64),
  expectedDigest: "b".repeat(64),
  preservedAt: "2026-01-15T12:00:00.000Z"
};
const second = { ...first, path: "commands/track.md" };

test("the private preservation store upserts and removes individual entries", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-preservation-store-"));
  isolateDirectHostConfig(t, root);
  const path = join(root, "h2a-preserved.json");
  try {
    const { readPreservedArtifacts, updatePreservedArtifacts, matchingPreservation } =
      await import("../dist/hosts/preserved-artifacts.js");
    assert.deepEqual(readPreservedArtifacts("claude", root).entries, []);
    assert.equal(updatePreservedArtifacts("claude", root, first.path, first), true);
    assert.equal(updatePreservedArtifacts("claude", root, second.path, second), true);
    const updated = { ...first, currentDigest: "c".repeat(64) };
    assert.equal(updatePreservedArtifacts("claude", root, first.path, updated), true);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const record = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(record, { schemaVersion: 1, host: "claude", root, entries: [updated, second] });

    const state = readPreservedArtifacts("claude", root);
    assert.deepEqual(matchingPreservation(state, first.path, updated.currentDigest, first.expectedDigest), updated);
    assert.equal(matchingPreservation(state, first.path, first.currentDigest, first.expectedDigest), undefined);
    assert.equal(matchingPreservation(state, first.path, updated.currentDigest, updated.currentDigest), undefined);
    assert.equal(updatePreservedArtifacts("claude", root, first.path), true);
    assert.deepEqual(readPreservedArtifacts("claude", root).entries, [second]);
    assert.equal(updatePreservedArtifacts("claude", root, first.path), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed and mismatched preservation records produce no acknowledgement", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "h2a-preservation-store-"));
  isolateDirectHostConfig(t, root);
  const path = join(root, "h2a-preserved.json");
  const valid = { schemaVersion: 1, host: "claude", root, entries: [first] };
  try {
    const { readPreservedArtifacts, updatePreservedArtifacts } = await import("../dist/hosts/preserved-artifacts.js");
    for (const invalid of [
      { ...valid, schemaVersion: 2 },
      { ...valid, host: "codex" },
      { ...valid, root: join(root, "other") },
      { ...valid, entries: [first, first] },
      { ...valid, entries: [{ ...first, path: "skills/../commands/track.md" }] },
      { ...valid, entries: [{ ...first, currentDigest: "A".repeat(64) }] },
      { ...valid, entries: [{ ...first, expectedDigest: "c".repeat(63) }] },
      { ...valid, entries: [{ ...first, preservedAt: "2026-01-15T12:00:00+01:00" }] }
    ]) {
      const before = JSON.stringify(invalid);
      writeFileSync(path, before, { mode: 0o600 });
      const result = readPreservedArtifacts("claude", root);
      assert.deepEqual(result.entries, []);
      assert.ok(result.error, before);
      assert.throws(() => updatePreservedArtifacts("claude", root, second.path, second));
      assert.equal(readFileSync(path, "utf8"), before);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

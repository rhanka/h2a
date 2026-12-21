/**
 * Provider proof on a refreshed session row (#1139 CI fix 79c700834).
 *
 * `SessionRegistry.applyRequest` re-observes provider proof on every refresh
 * (`open`/`openAsync` of an id this process already holds). Stale
 * `providerEvidence`/`providerTransport` must be cleared when the provider no
 * longer reports them, whether it returns the key as `undefined` or omits it,
 * and the row must never hold an `undefined` key: checkpoints canonicalize
 * session rows (RFC 8785) and refuse undefined.
 *
 * Fixtures are fictitious: instance, pids, hosts and paths only.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { readPresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { canonicalBytes } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKTREE_TMP = join(HERE, "..", "..", "..", "tmp");
const INSTANCE = "codex:fixture:aaaaaaaaaaaa";
const EVIDENCE = Object.freeze({ host: "codex", cwd: "/fixture/ws", pid: 4242, attachmentId: "att-fixture" });

function fixture(t) {
  mkdirSync(WORKTREE_TMP, { recursive: true });
  const root = realpathSync(mkdtempSync(join(WORKTREE_TMP, "provider-refresh-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "bus", ".h2a");
}

function assertNoProof(row, label) {
  for (const key of ["providerEvidence", "providerTransport"]) {
    assert.equal(Object.hasOwn(row, key), false, `${label}: stale ${key} must be removed, not kept or set undefined`);
  }
  assert.doesNotThrow(() => canonicalBytes(row), `${label}: row must stay canonicalizable`);
}

function assertNoUndefinedKey(row, label) {
  for (const [key, value] of Object.entries(row)) assert.notEqual(value, undefined, `${label}: undefined key ${key}`);
}

const absentShapes = [
  ["explicit undefined", () => ({ providerEvidence: undefined, providerTransport: undefined })],
  ["omitted keys", () => ({})]
];

for (const [shape, absent] of absentShapes) {
  for (const mode of ["open", "openAsync"]) {
    test(`${mode} refresh clears stale provider proof when the provider reports ${shape}`, async (t) => {
      const bus = fixture(t);
      let report = () => ({ providerEvidence: EVIDENCE, providerTransport: "stdio" });
      const registry = new SessionRegistry(bus, { autoHeartbeat: false, provider: () => report() });
      t.after(() => registry.closeAll());
      const request = { instance: INSTANCE, pid: 4242 };
      const first = await registry[mode](request);
      assert.deepEqual(first.providerEvidence, EVIDENCE);
      assert.equal(first.providerTransport, "stdio");

      report = absent;
      const refreshed = await registry[mode]({ ...request, sessionId: first.sessionId });
      assert.equal(refreshed.sessionId, first.sessionId, "refresh keeps the held id");
      assertNoProof(refreshed, "returned row");
      assertNoUndefinedKey(refreshed, "returned row");
      assertNoProof(registry.list().find((s) => s.sessionId === first.sessionId), "held row");
      const persisted = readPresence(bus, first.sessionId);
      assert.ok(persisted, "presence row written");
      assertNoProof(persisted, "presence row");
    });
  }
}

for (const mode of ["open", "openAsync"]) {
  test(`${mode} refresh replaces proof and keeps one field without leaving the other undefined`, async (t) => {
    const bus = fixture(t);
    let report = () => ({ providerEvidence: EVIDENCE, providerTransport: "stdio" });
    const registry = new SessionRegistry(bus, { autoHeartbeat: false, provider: () => report() });
    t.after(() => registry.closeAll());
    const first = await registry[mode]({ instance: INSTANCE, pid: 4242 });

    report = () => ({ providerTransport: "central", providerEvidence: undefined });
    const refreshed = await registry[mode]({ instance: INSTANCE, pid: 4242, sessionId: first.sessionId });
    assert.equal(refreshed.providerTransport, "central");
    assert.equal(Object.hasOwn(refreshed, "providerEvidence"), false);
    assertNoUndefinedKey(refreshed, "returned row");
    assert.doesNotThrow(() => canonicalBytes(refreshed));
  });
}

test("a registry without a provider keeps the row unchanged on refresh", async (t) => {
  const bus = fixture(t);
  const registry = new SessionRegistry(bus, { autoHeartbeat: false });
  t.after(() => registry.closeAll());
  const first = registry.open({ instance: INSTANCE, pid: 4242 });
  assertNoProof(first, "open row");
  const refreshed = registry.open({ instance: INSTANCE, pid: 4242, sessionId: first.sessionId });
  assertNoProof(refreshed, "refreshed row");
  assertNoUndefinedKey(refreshed, "refreshed row");
});

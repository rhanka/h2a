import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { createCatalogueProjector } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/catalogue-watch";
import { setShareOptIn } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/share-allowlist";
import { createTerminalBridge } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/terminal-bridge";
import { nativeCatalogueSid } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/wire-ids";

const vector = new URL("../src/fixtures/session-content/v3/authority-native/vectors/SessionCaptureCapabilitiesV1.json", import.meta.url);
const expected = {
  ptyBytes: "installed-qualified", structuredDeltas: "installed-qualified",
  completePermissionContext: "contract-only", literalInput: "unavailable", permissionResponse: "unavailable"
};

async function fixture(t, presenceOnly = false, liveChat = true) {
  const root = mkdtempSync(join(process.env.TMPDIR, "remote-h1-"));
  const native = {
    id: "private-pty", generation: "gen-a", incarnation: "inc-a", socketPath: "private.sock",
    pid: 4321, startedAt: 9000, status: "running", cols: 90, rows: 24, holderKind: "none", latestSeq: 0
  };
  const sid = nativeCatalogueSid(native.id);
  const share = () => setShareOptIn({ liveChat, historyConsent: "masked-history-v3", sid, hostGeneration: native.generation, incarnation: native.incarnation, configDir: root });
  const { shareRevision } = share().entry;
  const presence = {
    sessionId: "presence-a", instance: "fixture", host: "claude", name: "same", state: "live",
    heartbeatAt: new Date().toISOString(), launchContext: { nativePty: { session: native.id } }
  };
  const inventory = { complete: true, sessions: presenceOnly ? [] : [native] };
  const catalogue = createCatalogueProjector({
    root, configDir: root, readPresences: () => [presence], readNativeInventory: async () => inventory
  });
  const capabilities = JSON.parse(readFileSync(vector)).positive[0].value;
  const { originAgentSessionId, hostKind, cliVersion, providerDialect, cliExecutableDigest, pluginDigest,
    pluginIdentity, pluginVersion, matrixDigest, capabilityRevision, sourceRef } = capabilities;
  const observed = {
    pid: native.pid, startedAt: native.startedAt, originAgentSessionId, threadId: "thread-a", name: "same",
    ownerPid: native.pid, ownerStart: "9000", bootId: "11111111-1111-4111-8111-111111111111"
  };
  const launch = {
    ...observed, nativeId: native.id, generation: native.generation, incarnation: native.incarnation,
    socketPath: native.socketPath, shareRevision, hostKind, cliVersion, providerDialect, cliExecutableDigest,
    pluginDigest, pluginIdentity, pluginVersion, matrixDigest, capabilityRevision, sourceRef: { ...sourceRef },
    fileName: "private.jsonl", gatewayId: "private-gateway"
  };
  const receipts = {};
  for (const [key, state] of Object.entries(expected)) {
    const bit = capabilities.bits[key];
    Object.assign(bit, { state, dialect: providerDialect, executableDigest: cliExecutableDigest });
    if (state !== "installed-qualified") continue;
    bit.sourceGap = null;
    bit.producerRef = "fixture-" + key;
    bit.receiptDigest = (key === "ptyBytes" ? "a" : "b").repeat(64);
    receipts[key] = { producerRef: bit.producerRef, receiptDigest: bit.receiptDigest, expiresAt: Date.now() + 60000 };
  }
  const evidence = [{ launch, observed, capabilities, receipts }];
  const sent = [];
  const bridge = createTerminalBridge({
    catalogue, readCaptureEvidence: () => evidence,
    connectNativeClient: async () => ({
      attachObserver: async () => ({ ...native, role: "observer" }), state: async () => native, close() {}
    })
  });
  t.after(() => { bridge.dispose(); catalogue.stopWatch(); rmSync(root, { recursive: true }); });
  await new Promise(resolve => catalogue.startWatch(resolve));
  assert.equal(catalogue.getProjection().rows.length, presenceOnly ? 0 : 1);
  if (!presenceOnly) assert.equal(catalogue.getProjection().rows[0].operable, true);
  bridge.onOpen({ ch: 2, sid, mode: "observe", afterSeq: null, receivedSegBytes: 0, shareRevision }, {
    sendControl: record => sent.push(record), availableOutput: () => ({ records: 0, bytes: 0 }), close() {}
  });
  await setImmediate();
  assert.equal(sent[0].t, presenceOnly ? "err" : "term.opened");
  const watch = { t: "x-sx-watch", v: 1, ch: 2, sid };
  const project = (override = {}) => bridge.captureCapabilities({ ...watch, ...override });
  return { native, launch, observed, receipts, capabilities, evidence, sent, share, project, bridge, inventory, catalogue };
}

test("H1 binds the opened allocation to its launch and native thread and projects only five states", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.project(), expected);
  assert.deepEqual(f.sent.map(r => r.t), ["term.opened"]);
});

test("H1 rejects same-name sessions on a different CLI thread", async t => {
  const f = await fixture(t);
  f.observed.threadId = "thread-b";
  assert.equal(await f.project(), null);
});

test("H1 rejects reused native IDs and PIDs after a soft respawn", async t => {
  const f = await fixture(t);
  f.native.startedAt++;
  assert.equal(await f.project(), null);
});

test("H1 rejects old receipts, including superseded digests before expiry", async t => {
  const f = await fixture(t);
  f.capabilities.bits.ptyBytes.receiptDigest = "c".repeat(64);
  assert.deepEqual(await f.project(), { ...expected, ptyBytes: "unavailable" });
  f.capabilities.bits.ptyBytes.receiptDigest = f.receipts.ptyBytes.receiptDigest;
  f.receipts.ptyBytes.expiresAt = Date.now() - 1;
  assert.deepEqual(await f.project(), { ...expected, ptyBytes: "unavailable" });
});

test("H1 rejects mismatched versions at the launch and per-bit boundary", async t => {
  const f = await fixture(t);
  f.launch.cliVersion = "other";
  assert.equal(await f.project(), null);
  f.launch.cliVersion = f.capabilities.cliVersion;
  f.capabilities.bits.structuredDeltas.cliVersion = "other";
  assert.deepEqual(await f.project(), { ...expected, structuredDeltas: "unavailable" });
});

test("H1 rejects presence-only rows even when they name the native allocation", async t => {
  const f = await fixture(t, true);
  assert.equal(await f.project(), null);
});

test("H1 rejects ambiguous evidence, incomplete inventory and a renewed share", async t => {
  const f = await fixture(t);
  f.evidence.push(f.evidence[0]);
  assert.equal(await f.project(), null);
  f.evidence.pop();
  f.inventory.complete = false;
  assert.equal(await f.project(), null);
  f.inventory.complete = true;
  f.share();
  assert.equal(await f.project(), null);
});

test("H1 stays terminal-only without the matching v1 watch or current channel", async t => {
  const f = await fixture(t);
  for (const change of [{ t: "watch.start" }, { v: 2 }, { ch: 3 }, { sid: "other" }])
    assert.equal(await f.project(change), null);
  const pending = f.project();
  f.bridge.onClose(2, "peer-close");
  assert.equal(await pending, null);
});

test("H1 qualifies permission response only with all three witnessed choices", async t => {
  const f = await fixture(t);
  const bit = f.capabilities.bits.permissionResponse;
  Object.assign(bit, { state: "installed-qualified", producerRef: "rpc", sourceGap: null, receiptDigest: "d".repeat(64) });
  const decisions = ["allow-once", "deny"];
  f.receipts.permissionResponse = { ...bit, expiresAt: Date.now() + 60000, decisions };
  assert.deepEqual(await f.project(), expected);
  decisions.push("allow-always");
  assert.deepEqual(await f.project(), { ...expected, permissionResponse: "installed-qualified" });
});

test("H1 keeps the first verified thread pinned across repeated watches", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.project(), expected);
  f.observed.threadId = f.launch.threadId = "thread-b";
  assert.equal(await f.project(), null);
});

test("H1 refuses missing host proof, producer substitution and invalid capability records", async t => {
  const f = await fixture(t);
  const [proof] = f.evidence.splice(0);
  assert.equal(await f.project(), null);
  f.evidence.push(proof);
  f.receipts.ptyBytes.producerRef = "other";
  assert.deepEqual(await f.project(), { ...expected, ptyBytes: "unavailable" });
  f.receipts.ptyBytes.producerRef = f.capabilities.bits.ptyBytes.producerRef;
  f.capabilities.bits.extra = "private";
  assert.equal(await f.project(), null);
});

test("H2 terminal-only consent blocks even a supported watch before reading capture evidence", async t => {
  const f = await fixture(t, false, false);
  let reads = 0;
  Object.defineProperty(f.evidence, 0, { get() { reads++; return null; } });
  assert.equal(await f.project(), null);
  assert.equal(reads, 0);
  assert.deepEqual(f.sent.map(r => r.t), ["term.opened"]);
});

test("H2 mixed versions keep a terminal-only catalogue and unknown watch versions silent", async t => {
  const f = await fixture(t);
  assert.equal(await f.project({ v: undefined }), null);
  assert.equal(await f.project({ v: 2 }), null);
  delete f.catalogue.withLiveChatAllowed;
  assert.equal(await f.project(), null);
  assert.deepEqual(f.sent.map(r => r.t), ["term.opened"]);
});

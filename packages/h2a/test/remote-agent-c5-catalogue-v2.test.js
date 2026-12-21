import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  CATALOGUE_ROW_MAX_BYTES,
  TrunkClient,
  createStaticTrunkContractProvider,
  generateNodeKey
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// Remote activation condition (5), PR1 H1b: catalogue wire projection.
// Broker read-model at rhanka/sentropic feat/remote-r2 @ 155663e59:
// - catalogue/read-model.ts:27 lastHeartbeat (not heartbeatAt)
// - catalogue/read-model.ts:36 generation, :37 incarnation, :44 shareRevision
// - copyRow() at :125-131 preserves generation/incarnation/shareRevision

test("C5-CAT-01: toWireRow emits generation, incarnation, shareRevision and lastHeartbeat", () => {
  const contract = createStaticTrunkContractProvider();
  const snapshot = contract.planCatalogueSnapshot({
    nodeId: "node-c5cat",
    snapId: "snap1",
    rows: [
      {
        sessionId: "sess-b",
        hostKind: "native",
        operable: true,
        generation: "gen-b",
        incarnation: "inc-b",
        shareRevision: "share-b-22chars___________".slice(0, 22),
        heartbeatAt: "2026-12-16T10:00:00.000Z"
      },
      {
        sessionId: "sess-a",
        hostKind: "native",
        operable: true,
        generation: "gen-a",
        incarnation: "inc-a",
        shareRevision: "share-a-22chars___________".slice(0, 22),
        heartbeatAt: "2026-12-16T11:00:00.000Z"
      }
    ],
    truncatedRows: 0
  });
  assert.equal(snapshot.partCount, 1);
  const prepared = contract.prepareNextCatalogueRecord({
    mode: "snapshot",
    nodeId: "node-c5cat",
    snapId: "snap1",
    rows: [
      {
        sessionId: "sess-b",
        hostKind: "native",
        operable: true,
        generation: "gen-b",
        incarnation: "inc-b",
        shareRevision: "share-b-22chars___________".slice(0, 22),
        heartbeatAt: "2026-12-16T10:00:00.000Z"
      },
      {
        sessionId: "sess-a",
        hostKind: "native",
        operable: true,
        generation: "gen-a",
        incarnation: "inc-a",
        shareRevision: "share-a-22chars___________".slice(0, 22),
        heartbeatAt: "2026-12-16T11:00:00.000Z"
      }
    ],
    truncatedRows: 0,
    cursor: null,
    nextCatSeq: 1,
    nextSeq: 1
  });
  assert.ok(prepared, "snapshot part prepared");
  const rows = prepared.record.rows;
  assert.equal(rows.length, 2);
  // Ascending sid order in snapshot parts.
  assert.equal(rows[0].sid, "sess-a", "snapshot rows must be ascending by sid");
  assert.equal(rows[1].sid, "sess-b");
  for (const row of rows) {
    assert.ok(row.generation, "generation emitted");
    assert.ok(row.incarnation, "incarnation emitted");
    assert.ok(row.shareRevision, "shareRevision emitted");
    assert.ok(row.lastHeartbeat, "lastHeartbeat emitted");
    assert.equal(row.heartbeatAt, undefined, "wire field renamed to lastHeartbeat");
  }
  assert.equal(rows[0].generation, "gen-a");
  assert.equal(rows[0].lastHeartbeat, "2026-12-16T11:00:00.000Z");
});

test("C5-CAT-02: duplicate sid fails closed (amendment 3)", () => {
  const contract = createStaticTrunkContractProvider();
  const dupes = [
    { sessionId: "sess-a", hostKind: "native", operable: true },
    { sessionId: "sess-a", hostKind: "native", operable: true }
  ];
  assert.throws(
    () =>
      contract.planCatalogueSnapshot({ nodeId: "node-c5cat", snapId: "snap-dup", rows: dupes, truncatedRows: 0 }),
    /duplicate-sid/,
    "duplicate sid must fail closed"
  );
});

test("C5-CAT-03: catalogue row bound fits 16 rows per 8KiB part", () => {
  const envelope = 200;
  assert.ok(
    16 * CATALOGUE_ROW_MAX_BYTES + envelope < 8192,
    `16 x ${CATALOGUE_ROW_MAX_BYTES}B rows plus envelope must fit 8192B, got ${16 * CATALOGUE_ROW_MAX_BYTES + envelope}`
  );
});

test("C5-CAT-04: duplicate sid through TrunkClient is caught, not thrown", () => {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const NOW = 1_700_000_000_000;
  const base = mkdtempSync(join(process.env.TMPDIR, "c5catdup-"));
  const configDir = join(base, "config");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: base,
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configDir,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1"
  };
  const clock = new FakeClock(NOW);
  const key = generateNodeKey({ configDir, env });
  assert.equal(key.state, "present");
  const contract = createSimulatedTrunkContractProvider();
  const enrolment = {
    meshId: "example-mesh",
    tenantId: "example-tenant",
    endpoint: "wss://remote.example.invalid/trunk",
    enrolmentRef: "enr-c5catdup"
  };
  const peer = new FakeBinaryTrunkPeer({ ...enrolment, contract, env, clock });
  peer.registerEnrolment({
    nodeId: key.nodeId,
    enrolmentRef: enrolment.enrolmentRef,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint
  });
  peer.setReadyGeneration({
    brokerGeneration: "7",
    bootId: "a94a8fe5ccb19ba61c4c0873d391e987",
    stateGeneration: "9",
    trunkId: "ABCDEFGHIJKLMNOPQRSTUV",
    serverTime: new Date(NOW).toISOString(),
    authorityExpiresAtMs: NOW + 900_000,
    hardExpiresAt: new Date(NOW + 7_200_000).toISOString()
  });
  const dupCatalogue = {
    startWatch(emit) {
      emit({
        rows: [
          { sessionId: "sess-a", hostKind: "native", operable: true },
          { sessionId: "sess-a", hostKind: "native", operable: true }
        ],
        truncatedRows: 0
      });
    },
    stopWatch() {},
    applyRevokedInstances() {},
    setInstanceStatus() {}
  };
  const client = new TrunkClient({
    root: join(base, "root"),
    env,
    enrolment: { ...enrolment, nodeId: key.nodeId },
    nodeKeyOptions: { configDir, env },
    connector: peer.createConnector("c5catdup"),
    contract,
    clock,
    catalogue: dupCatalogue,
    authorityStore: { configDir, env, readBootMs: () => 1_000_000 + (clock.now() - NOW) }
  });
  try {
    client.start();
    assert.equal(client.getState(), "ready");
    const conn = peer.allConnections().at(-1);
    peer.sendCredit(conn, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 });
    assert.doesNotThrow(() => peer.sendWatchStart(conn), "duplicate sid must be caught, not thrown");
    const err = conn.decodedClientRecords.filter((r) => r.t === "err").at(-1);
    assert.ok(err, "duplicate sid must send catalogue-too-large err");
    assert.equal(err.code, "catalogue-too-large");
  } finally {
    client.stop("test-teardown");
    rmSync(base, { recursive: true, force: true });
  }
});

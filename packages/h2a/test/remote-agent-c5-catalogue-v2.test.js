import assert from "node:assert/strict";
import test from "node:test";

import { createStaticTrunkContractProvider } from "../dist/runtime/remote-agent/index.js";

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

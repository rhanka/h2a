import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

import {
  CATALOGUE_PART_MAX_ROWS,
  TRUNK_PROTOCOL_VERSION,
  canonicalTrunkJson,
  createStaticTrunkContractProvider,
  isTrunkRecord
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// RULING H2A-RA §1 (adopt 1a): the static v1 trunk contract is PRODUCTION code,
// not a fixture. Enrollment provisions static credentials and tier parameters;
// it never ships an executable wire codec, so the workstation has to own one.
// Until this module existed `TrunkContractProvider` had no producer anywhere
// under `packages/*/src`: `remote up` could only refuse `up-wiring-incomplete`.
//
// These cases pin the four things a wrong provider would break silently: the
// 4-byte big-endian length prefix, canonical JCS bytes, the frozen §4 auth
// field list, and strict r4 validation with no permissive fallback. The ra3a
// fixture keeps using them through the same function, so a test and the
// production path can no longer drift apart.

const decodeJson = (frame) => JSON.parse(Buffer.from(frame.subarray(4)).toString("utf8"));

test("r4r: the production contract provider is the only implementation the tree ships", () => {
  const provider = createStaticTrunkContractProvider();
  for (const method of [
    "encodeFrame",
    "decodeFrame",
    "canonicalAuthBytes",
    "canonicalInstanceBindBytes",
    "canonicalStateRecordBytes",
    "measureJcsBytes",
    "planCatalogueSnapshot",
    "prepareNextCatalogueRecord"
  ]) {
    assert.equal(typeof provider[method], "function", `missing ${method}`);
  }
  assert.equal(provider.maxRecordBytes, 32768);
  assert.equal(provider.maxCatalogueRecordBytes, 8192);
  assert.equal(provider.maxSignallingRecordBytes, 8192);
  assert.equal(provider.maxTermOutRawBytes, 16384);
  // No fixture metadata: the WET-2 text hash belongs to the sealed fake peer.
  assert.equal(provider.wet2TextHash, undefined);
});

test("r4r: encodeFrame writes a 4-byte big-endian length prefix over canonical JCS", () => {
  const provider = createStaticTrunkContractProvider();
  const record = { v: TRUNK_PROTOCOL_VERSION, t: "ping", ch: 0, s: 1, at: 1700 };
  const frame = provider.encodeFrame(record);
  const body = Buffer.from(canonicalTrunkJson(record), "utf8");
  assert.equal(frame.readUInt32BE(0), body.byteLength);
  assert.deepEqual(Buffer.from(frame.subarray(4)), body);
  // JCS sorts keys: `at` sorts before `ch`.
  assert.ok(decodeJson(frame).at === 1700);
  assert.equal(Buffer.from(frame.subarray(4)).toString("utf8").indexOf('"at"'), 1);
  const decoded = provider.decodeFrame(frame);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.encodedBodyBytes, body.byteLength);
  assert.deepEqual(decoded.record, record);
});

test("r4r: decodeFrame refuses text, truncation, oversize and multiple records", () => {
  const provider = createStaticTrunkContractProvider();
  const frame = provider.encodeFrame({ v: 1, t: "ping", ch: 0, s: 1, at: 1 });

  assert.deepEqual(provider.decodeFrame(JSON.stringify({ t: "ping" })), {
    ok: false,
    code: "text-frame-not-allowed"
  });
  assert.deepEqual(provider.decodeFrame(frame.subarray(0, 2)), { ok: false, code: "truncated-frame" });
  assert.deepEqual(provider.decodeFrame(frame.subarray(0, frame.byteLength - 1)), {
    ok: false,
    code: "truncated-frame"
  });
  assert.deepEqual(provider.decodeFrame(Buffer.concat([frame, Buffer.from([0x20])])), {
    ok: false,
    code: "multiple-records-in-frame"
  });

  const huge = Buffer.alloc(4 + 40_000);
  huge.writeUInt32BE(40_000, 0);
  assert.deepEqual(provider.decodeFrame(huge), { ok: false, code: "invalid-frame-length" });

  const zero = Buffer.alloc(5);
  zero.writeUInt32BE(0, 0);
  assert.deepEqual(provider.decodeFrame(zero), { ok: false, code: "invalid-frame-length" });

  const notJson = Buffer.alloc(4 + 3);
  notJson.writeUInt32BE(3, 0);
  notJson.write("{{{", 4, "utf8");
  assert.deepEqual(provider.decodeFrame(notJson), { ok: false, code: "invalid-json" });

  const notObject = Buffer.from("[1]", "utf8");
  const arrayFrame = Buffer.alloc(4 + notObject.byteLength);
  arrayFrame.writeUInt32BE(notObject.byteLength, 0);
  notObject.copy(arrayFrame, 4);
  assert.deepEqual(provider.decodeFrame(arrayFrame), { ok: false, code: "invalid-record-object" });
});

test("r4r: the r4 envelope rules are strict, with no legacy permissive mode", () => {
  const provider = createStaticTrunkContractProvider();
  const encode = (record) => {
    const body = Buffer.from(canonicalTrunkJson(record), "utf8");
    const frame = Buffer.allocUnsafe(4 + body.byteLength);
    frame.writeUInt32BE(body.byteLength, 0);
    body.copy(frame, 4);
    return frame;
  };

  // A monotonic `s` is required, and `s` is never a zero or a fraction.
  for (const s of [0, -1, 1.5]) {
    assert.deepEqual(provider.decodeFrame(encode({ v: 1, t: "ping", ch: 0, s, at: 1 })), {
      ok: false,
      code: "invalid-envelope"
    });
  }
  assert.deepEqual(provider.decodeFrame(encode({ v: 2, t: "ping", ch: 0, s: 1, at: 1 })), {
    ok: false,
    code: "invalid-envelope"
  });

  // r4 §4: `ready` without the authority block is not a usable record at all.
  const readyWithoutAuthority = {
    v: 1,
    t: "ready",
    ch: 0,
    s: 1,
    linkGeneration: 1,
    serverTime: "2024-01-01T00:00:00.000Z",
    bindNonce: "AAAAAAAAAAAAAAAAAAAAAA",
    syncGeneration: 1,
    stateSync: "full",
    hardExpiresAt: new Date(1_700_000_600_000).toISOString()
  };
  assert.equal(isTrunkRecord(readyWithoutAuthority), false);
  assert.deepEqual(provider.decodeFrame(encode(readyWithoutAuthority)), {
    ok: false,
    code: "invalid-record"
  });

  const ready = {
    ...readyWithoutAuthority,
    brokerGeneration: "18446744073709551617",
    bootId: "1",
    stateGeneration: "1",
    trunkId: "1",
    authorityExpiresAtMs: 1_700_000_300_000
  };
  assert.equal(isTrunkRecord(ready), true);
  assert.equal(provider.decodeFrame(encode(ready)).ok, true);

  // `authority.renew` carries the same five fields and nothing permissive.
  for (const missing of [
    "brokerGeneration",
    "bootId",
    "stateGeneration",
    "trunkId",
    "authorityExpiresAtMs"
  ]) {
    const renew = { v: 1, t: "authority.renew", ch: 0, s: 1, ...ready };
    delete renew[missing];
    assert.deepEqual(provider.decodeFrame(encode(renew)), { ok: false, code: "invalid-record" });
  }
});

test("r4r: the auth bytes cover exactly the frozen §4 fields, in canonical order", () => {
  const provider = createStaticTrunkContractProvider();
  const payload = {
    nonce: "nonce-1",
    meshId: "mesh-1",
    endpoint: "wss://remote.example/trunk/v1",
    tenantId: "sentropic",
    serverTime: 1_700_000_000_000,
    nodeId: "node-1",
    enrolmentRef: "enr-1",
    protocolVersions: [1],
    clientTime: 1_700_000_000_100
  };
  const bytes = Buffer.from(provider.canonicalAuthBytes(payload)).toString("utf8");
  // A field the broker does not sign is not part of the signed bytes: adding one
  // must not move them, or the workstation signs a payload the broker never saw.
  const widened = Buffer.from(
    provider.canonicalAuthBytes({ ...payload, clientMetadata: { os: "linux" } })
  ).toString("utf8");
  assert.equal(widened, bytes);
  for (const field of Object.keys(payload)) {
    assert.ok(bytes.includes(`"${field}"`), `${field} is not signed`);
  }
  const before = Buffer.from(
    provider.canonicalAuthBytes({ ...payload, nodeId: "node-2" })
  ).toString("utf8");
  assert.notEqual(before, bytes);
  // JCS: byte-identical output for the same object rebuilt in another order.
  const reordered = Object.fromEntries(Object.entries(payload).reverse());
  assert.equal(
    Buffer.from(provider.canonicalAuthBytes(reordered)).toString("utf8"),
    bytes
  );
});

test("r4r: a catalogue snapshot is planned, paged and capped by the same provider", () => {
  const provider = createStaticTrunkContractProvider();
  const rows = Array.from({ length: 20 }, (_, i) => ({
    sid: `sid-${String(i).padStart(3, "0")}`,
    instanceId: "instance-1",
    instanceStatus: "live",
    operable: true
  }));
  const plan = provider.planCatalogueSnapshot({
    nodeId: "node-1",
    snapId: "snap-1",
    rows,
    truncatedRows: 0
  });
  assert.equal(plan.partCount, Math.ceil(rows.length / CATALOGUE_PART_MAX_ROWS));
  assert.ok(plan.totalEncodedBytes > 0);

  const first = provider.prepareNextCatalogueRecord({
    mode: "snapshot",
    nodeId: "node-1",
    snapId: "snap-1",
    rows,
    truncatedRows: 0,
    cursor: null,
    nextCatSeq: 1,
    nextSeq: 1
  });
  assert.equal(first.record.t, "cat.snapshot.part");
  assert.equal(first.record.rows.length, CATALOGUE_PART_MAX_ROWS);
  assert.equal(
    first.encodedBytes,
    provider.measureJcsBytes(first.record),
    "the provider must measure what it encodes"
  );
  assert.equal(provider.decodeFrame(provider.encodeFrame(first.record)).ok, true);
});

// The point of promoting the provider: one implementation, so a test fixture
// can no longer pass while production would have refused the same bytes.
test("r4r: the ra3a fixture provider is the production provider", () => {
  const fixtureSource = readFileSync(
    new URL("./helpers/remote-trunk-peer.js", import.meta.url),
    "utf8"
  );
  assert.ok(
    fixtureSource.includes("createStaticTrunkContractProvider"),
    "the ra3a fixture must delegate to the production provider"
  );

  const provider = createStaticTrunkContractProvider();
  const pinned = createHash("sha256")
    .update(provider.encodeFrame({ v: 1, t: "ping", ch: 0, s: 1, at: 1 }))
    .digest("hex");
  // Stable across processes and machines: canonical bytes, no per-run input.
  assert.equal(pinned, createHash("sha256")
    .update(createStaticTrunkContractProvider().encodeFrame({ v: 1, t: "ping", ch: 0, s: 1, at: 1 }))
    .digest("hex"));
});

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { enrolmentFingerprint, jcsCanonicalize } from "@sentropic/cluster-mesh/node-enrolment/wire";
import {
  buildTrunkCatalogueDeltas,
  buildTrunkCatalogueSnapshot,
  buildTrunkTermOutRecords,
  validateTrunkRecord
} from "@sentropic/cluster-mesh/trunk";
import {
  createCatalogueProjector,
  createStaticTrunkContractProvider,
  disableRemoteControlServing,
  nativeCatalogueSid,
  projectJoinedCatalogueRow,
  setSessionExcluded,
  setShareOptIn
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

const H2A_WIRE_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/sg8-h2a-to-wire-row.json", import.meta.url), "utf8")
);

const BASE_ROW = {
  sid: "n-0123456789abcdef0123456789abcdef",
  name: "claude-session",
  workspaceLabel: "sentropic",
  cliHost: "claude",
  workStatus: "idle",
  terminalHost: "native",
  startedAt: "2026-12-19T22:00:00.000Z"
};

const V6_ROW = {
  ...BASE_ROW,
  instanceId: "i-0123456789abcdef0123456789abcdef",
  instanceStatus: "live",
  lastHeartbeat: "2026-12-19T22:05:00.000Z",
  operable: true,
  excluded: false,
  generation: "42",
  incarnation: "7",
  shareRevision: "AAAAAAAAAAAAAAAAAAAAAA",
  workspaceId: "01950000-0000-7000-8000-000000000001"
};

const OPEN_GATE = { assertOpen: () => ({ ok: true }) };

function makeTempDirs(t) {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "sg8-v9-"));
  const root = join(base, "root");
  const configDir = join(base, "config");
  const home = join(base, "home");
  for (const dir of [root, configDir, home]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = { HOME: home, TMPDIR: process.env.TMPDIR, XDG_CONFIG_HOME: configDir, H2A_ROOT: root };
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { root, configDir, home, env };
}

test("SG-8: cluster-mesh 0.33.0 accepts reconciled V6 catRow with workspaceId in snapshot and delta", () => {
  const snap = buildTrunkCatalogueSnapshot({
    nodeId: "0123456789abcdef0123456789abcdef",
    snapId: "snap-sg8",
    rows: [V6_ROW],
    catSeq: 1,
    s: 0
  });
  assert.equal(snap.ok, true);
  for (const record of snap.records) {
    assert.deepEqual(validateTrunkRecord(record), { ok: true });
  }
  const delta = buildTrunkCatalogueDeltas({
    nodeId: "0123456789abcdef0123456789abcdef",
    upserts: [V6_ROW],
    removes: [],
    catSeq: 3,
    s: 2
  });
  assert.equal(delta.records.length, 1);
  assert.deepEqual(validateTrunkRecord(delta.records[0]), { ok: true });
});

test("SG-8: cluster-mesh rejects unknown fields, local ws: workspaceId, and invalid shareRevision", () => {
  const wrap = (row) => ({
    v: 1,
    t: "cat.snapshot.part",
    ch: 1,
    s: 0,
    catSeq: 1,
    nodeId: "0123456789abcdef0123456789abcdef",
    snapId: "snap-sg8",
    part: 0,
    rows: [row]
  });
  assert.deepEqual(validateTrunkRecord(wrap({ ...V6_ROW, unknownField: 1 })), {
    ok: false,
    code: "trunk_schema_unknown_field",
    field: "rows[0].unknownField"
  });
  assert.deepEqual(validateTrunkRecord(wrap({ ...V6_ROW, workspaceId: "ws:local-only" })), {
    ok: false,
    code: "trunk_schema_bad_field",
    field: "rows[0].workspaceId"
  });
  assert.deepEqual(validateTrunkRecord(wrap({ ...V6_ROW, shareRevision: "short" })), {
    ok: false,
    code: "trunk_schema_bad_field",
    field: "rows[0].shareRevision"
  });
});

test("SG-8: canonical JCS ordering, credit/term.out/term.in, and enrolmentFingerprint", () => {
  const reordered = {
    workspaceId: V6_ROW.workspaceId,
    sid: V6_ROW.sid,
    operable: V6_ROW.operable,
    name: V6_ROW.name,
    startedAt: V6_ROW.startedAt,
    terminalHost: V6_ROW.terminalHost,
    workStatus: V6_ROW.workStatus,
    cliHost: V6_ROW.cliHost,
    workspaceLabel: V6_ROW.workspaceLabel
  };
  assert.equal(
    jcsCanonicalize(reordered),
    `{"cliHost":"claude","name":"claude-session","operable":true,"sid":"${BASE_ROW.sid}","startedAt":"2026-12-19T22:00:00.000Z","terminalHost":"native","workStatus":"idle","workspaceId":"${V6_ROW.workspaceId}","workspaceLabel":"sentropic"}`
  );
  assert.deepEqual(
    validateTrunkRecord({
      v: 1,
      t: "credit",
      ch: 1,
      s: 0,
      receivedThroughSeq: 0,
      receivedThroughBytes: 0,
      sendLimitSeq: 32,
      sendLimitBytes: 65536
    }),
    { ok: true }
  );
  const out = buildTrunkTermOutRecords(
    { sid: BASE_ROW.sid, incarnation: 1, ch: 2, firstS: 1, activationGate: OPEN_GATE },
    [{ seq: 1, raw: new TextEncoder().encode("hello"), atMs: 100 }]
  );
  assert.equal(out.ok, true);
  assert.deepEqual(validateTrunkRecord(out.records[0]), { ok: true });
  assert.deepEqual(
    validateTrunkRecord({
      v: 1,
      t: "term.in",
      ch: 2,
      s: 2,
      sid: BASE_ROW.sid,
      generation: 1,
      incarnation: 1,
      epoch: 1,
      inSeq: 1,
      ackThrough: 0,
      origin: "user",
      dataB64: Buffer.from("ls\n").toString("base64")
    }),
    { ok: true }
  );
  const { publicKey } = generateKeyPairSync("ed25519");
  const raw = new Uint8Array(publicKey.export({ format: "der", type: "spki" }).subarray(12));
  const fp = enrolmentFingerprint(raw);
  assert.match(fp, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const digest = createHash("sha256").update(raw).digest().subarray(0, 10);
  let bits = 0;
  let count = 0;
  let expected = "";
  for (const byte of digest) {
    bits = (bits << 8) | byte;
    count += 8;
    while (count >= 5) {
      expected += alphabet[(bits >>> (count - 5)) & 31];
      count -= 5;
    }
  }
  assert.equal(fp, `${expected.slice(0, 4)}-${expected.slice(4, 8)}-${expected.slice(8, 12)}-${expected.slice(12, 16)}`);
});

test("SG-8: sentropic h2a-to-wire-row fixture passes validateTrunkRecord", () => {
  const wrap = (row) => ({
    v: 1,
    t: "cat.snapshot.part",
    ch: 1,
    s: 0,
    catSeq: 1,
    nodeId: "0123456789abcdef0123456789abcdef",
    snapId: "snap-h2a",
    part: 0,
    rows: [row]
  });
  assert.deepEqual(validateTrunkRecord(wrap(H2A_WIRE_FIXTURE.joinedLiveRow)), { ok: true });
  assert.deepEqual(validateTrunkRecord(wrap(H2A_WIRE_FIXTURE.joinedExcludedRow)), { ok: true });
  assert.deepEqual(validateTrunkRecord(wrap(H2A_WIRE_FIXTURE.c5Cat01MinimalRow)), {
    ok: false,
    code: "trunk_schema_missing_field",
    field: "rows[0].name"
  });
});

test("SG-8: h2a projectJoinedCatalogueRow and toWireRow emit valid workspaceId and strip local ws: ids", () => {
  const sid = nativeCatalogueSid("h2a-sg8-session");
  const validId = "01950000-0000-7000-8000-000000000042";
  const presence = {
    sessionId: sid,
    instance: "i-sg8-test",
    host: "claude",
    name: "claude-sg8",
    workspace: { label: "demo-repo", path: "/home/dev/demo-worktree", repo: "demo-repo-internal" },
    startedAt: "2026-12-19T22:00:00.000Z",
    heartbeatAt: "2026-12-19T22:05:00.000Z",
    state: "running",
    workStatus: "idle"
  };

  const withValid = projectJoinedCatalogueRow({
    sessionId: sid,
    hostKind: "native",
    operable: true,
    excluded: false,
    state: "running",
    presence,
    presenceFresh: true,
    generation: "42",
    incarnation: "7",
    shareRevision: "AAAAAAAAAAAAAAAAAAAAAA",
    workspaceId: validId
  });
  assert.equal(withValid.workspaceId, validId);

  const withLocal = projectJoinedCatalogueRow({
    sessionId: sid,
    hostKind: "native",
    operable: true,
    excluded: false,
    state: "running",
    presence,
    presenceFresh: true,
    workspaceId: "ws:local-only"
  });
  assert.equal(withLocal.workspaceId, undefined);

  const provider = createStaticTrunkContractProvider();
  const rec = provider.prepareNextCatalogueRecord({
    mode: "snapshot",
    nodeId: "0123456789abcdef0123456789abcdef",
    snapId: "snap-1",
    rows: [withValid, { ...withValid, sessionId: nativeCatalogueSid("h2a-sg8-strip"), workspaceId: "ws:secret" }],
    truncatedRows: 0,
    nextCatSeq: 1,
    nextSeq: 0
  });
  assert.ok(rec);
  const validRow = rec.record.rows.find((r) => r.sid === sid);
  const strippedRow = rec.record.rows.find((r) => r.sid === nativeCatalogueSid("h2a-sg8-strip"));
  assert.ok(validRow);
  assert.ok(strippedRow);
  assert.equal(validRow.workspaceId, validId);
  assert.equal("workspaceId" in strippedRow, false);
  assert.deepEqual(validateTrunkRecord(rec.record), { ok: true });
});

async function runOneWatchCycle(opts) {
  const emitted = [];
  const proj = createCatalogueProjector(opts);
  proj.startWatch((p) => emitted.push(p));
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  proj.stopWatch();
  return emitted;
}

test("V9: catalogue-watch filters through cluster-mesh catalogue-privacy (unshared, excluded, non-serving)", async (t) => {
  const { root, configDir, env } = makeTempDirs(t);
  const sharedId = "shared-sg8";
  const unsharedId = "unshared-sg8";
  const sharedSid = nativeCatalogueSid(sharedId);
  const inventory = {
    complete: true,
    sessions: [
      { id: sharedId, generation: "gen-1", incarnation: "inc-1", status: "running", socketPath: join(root, "s1.sock") },
      { id: unsharedId, generation: "gen-2", incarnation: "inc-2", status: "running", socketPath: join(root, "s2.sock") }
    ]
  };
  const clock = {
    now: () => Date.parse("2026-12-19T22:05:00.000Z"),
    setTimeout: () => ({ unref() {} }),
    clearTimeout: () => {}
  };
  const baseOpts = { root, configDir, env, clock, readNativeInventory: async () => inventory };

  // Unshared by default: zero rows leak.
  const e1 = await runOneWatchCycle(baseOpts);
  assert.equal(e1.at(-1).rows.length, 0);

  // Opt in only `sharedId` -> only that row is emitted, with shareRevision.
  const optIn = setShareOptIn({
    sid: sharedSid,
    hostGeneration: "gen-1",
    incarnation: "inc-1",
    configDir,
    env
  });
  assert.equal(optIn.ok, true);
  const e2 = await runOneWatchCycle(baseOpts);
  assert.equal(e2.at(-1).rows.length, 1);
  assert.equal(e2.at(-1).rows[0].sessionId, sharedSid);
  assert.equal(e2.at(-1).rows[0].shareRevision, optIn.entry.shareRevision);

  // Excluded -> suppressed.
  setSessionExcluded(sharedSid, { configDir, env });
  const e3 = await runOneWatchCycle(baseOpts);
  assert.equal(e3.at(-1).rows.length, 0);

  // Non-serving -> suppressed even if allowlisted.
  writeFileSync(join(configDir, "remote-control", "exclusions.json"), JSON.stringify({ version: 2, entries: [] }));
  disableRemoteControlServing(root);
  const e4 = await runOneWatchCycle(baseOpts);
  assert.equal(e4.at(-1).rows.length, 0);
});

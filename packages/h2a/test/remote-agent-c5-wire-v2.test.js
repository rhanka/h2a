import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  TrunkClient,
  createEmptyCatalogueSource,
  generateNodeKey,
  isTrunkRecord,
  parseReadyGenerationAuthority,
  remoteControlDurableKill
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// Remote activation condition (5), PR1 H1a: trunk v2 contract.
// Broker shapes are from rhanka/sentropic feat/remote-r2 @ 155663e59:
// - trunk-v1-static.ts:979 hello protocolVersions [1,2]
// - trunk-v1-static.ts:250,766 auth requires protocol 2
// - broker-generation.ts:462 bootId = 32 lowercase hex
// - trunk-v1-static.ts:809 trunkId = 22 base64url
// - trunk-v1-static.ts:820 hardExpiresAt ISO string
// - trunk-v1-static.ts:1016 killId = 22 base64url, :700-705 bye must echo it
// - trunk-v1-static.ts:365 enrol.lifecycle hard-expired
// - trunk-v1-static.ts:626-628 ping probeId, :665 pong echo

const NOW = 1_700_000_000_000;
const BOOT_ID_HEX = "a94a8fe5ccb19ba61c4c0873d391e987";
const TRUNK_ID_B64 = "ABCDEFGHIJKLMNOPQRSTUV";
const HARD_ISO = new Date(NOW + 7_200_000).toISOString();
const ENROLMENT = {
  meshId: "example-mesh",
  tenantId: "example-tenant",
  endpoint: "wss://remote.example.invalid/trunk",
  enrolmentRef: "enr-c5wire"
};

function brokerReady(overrides = {}) {
  return {
    v: 1,
    t: "ready",
    ch: 0,
    s: 1,
    linkGeneration: 1,
    serverTime: new Date(NOW).toISOString(),
    bindNonce: "AAAAAAAAAAAAAAAAAAAAAA",
    syncGeneration: 1,
    stateSync: "full",
    brokerGeneration: "18446744073709551617",
    bootId: BOOT_ID_HEX,
    stateGeneration: "9",
    trunkId: TRUNK_ID_B64,
    authorityExpiresAtMs: NOW + 900_000,
    hardExpiresAt: HARD_ISO,
    ...overrides
  };
}

function openLink() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5wire-"));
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
  const peer = new FakeBinaryTrunkPeer({ ...ENROLMENT, contract, env, clock });
  peer.registerEnrolment({
    nodeId: key.nodeId,
    enrolmentRef: ENROLMENT.enrolmentRef,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint
  });
  peer.setReadyGeneration({
    brokerGeneration: "7",
    bootId: BOOT_ID_HEX,
    stateGeneration: "9",
    trunkId: TRUNK_ID_B64,
    serverTime: new Date(NOW).toISOString(),
    authorityExpiresAtMs: NOW + 900_000,
    hardExpiresAt: HARD_ISO
  });
  const client = new TrunkClient({
    root: join(base, "root"),
    env,
    enrolment: { ...ENROLMENT, nodeId: key.nodeId },
    nodeKeyOptions: { configDir, env },
    connector: peer.createConnector("c5wire"),
    contract,
    clock,
    catalogue: createEmptyCatalogueSource(),
    authorityStore: { configDir, env, readBootMs: () => 1_000_000 + (clock.now() - NOW) }
  });
  client.start();
  return {
    base,
    client,
    clock,
    peer,
    close() {
      client.stop("test-teardown");
      rmSync(base, { recursive: true, force: true });
    }
  };
}

test("C5-WIRE-01: a broker R2 ready with opaque ids and ISO hardExpiresAt is accepted", () => {
  assert.equal(isTrunkRecord(brokerReady()), true, "ready record must validate");
  const parsed = parseReadyGenerationAuthority(brokerReady(), NOW);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.authority.bootId, BOOT_ID_HEX);
  assert.equal(parsed.authority.trunkId, TRUNK_ID_B64);
  assert.equal(parsed.hardExpiresAtMs, NOW + 7_200_000);
});

test("C5-WIRE-02: the client offers protocol revision 2", () => {
  const link = openLink();
  try {
    assert.equal(link.client.getState(), "ready", "link must reach ready with broker-shaped ids");
    const conn = link.peer.allConnections().at(-1);
    // Full hello→auth exchange (amendment 1): hello offers [1,2], auth [1,2],
    // and the v2 negotiation completes to ready with envelope v: 1.
    const hello = conn.decodedServerRecords.find((r) => r.t === "hello");
    assert.ok(hello, "hello captured");
    assert.deepEqual([...hello.protocolVersions].sort(), [1, 2], "hello offers [1,2]");
    const auth = conn.decodedClientRecords.find((r) => r.t === "auth");
    assert.ok(auth, "auth record captured");
    assert.deepEqual([...auth.protocolVersions].sort(), [1, 2], "auth must offer [1,2]");
  } finally {
    link.close();
  }
});

test("C5-WIRE-03: kill bye echoes killId", () => {
  const killId = "KILLID22chars__________".slice(0, 22);
  const kill = { v: 1, t: "kill", ch: 0, s: 1, killId, reason: "owner-kill" };
  assert.equal(isTrunkRecord(kill), true, "kill with killId must validate");
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5kill-"));
  try {
    const root = join(base, "store");
    const configHome = join(base, "config");
    const configDir = join(configHome, "sentropic", "h2a");
    for (const dir of [root, configHome, configDir, join(base, "home")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(base, "home"),
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      H2A_ROOT: root,
      H2A_REMOTE_CONTROL: "1",
      H2A_TEST_FAKES: "1"
    };
    const result = remoteControlDurableKill(root, { root, configDir, env }, { killId });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.bye.killId, killId, "bye must echo killId");
    assert.equal(result.bye.reason, "killed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("C5-WIRE-04: hard-expired stops without a reconnect loop", () => {
  const rec = { v: 1, t: "enrol.lifecycle", ch: 0, s: 1, kind: "hard-expired", hardExpiresAt: HARD_ISO };
  assert.equal(isTrunkRecord(rec), true, "enrol.lifecycle hard-expired must validate");
  const link = openLink();
  try {
    const conn = link.peer.allConnections().at(-1);
    link.peer.sendRecord(conn, { t: "enrol.lifecycle", ch: 0, kind: "hard-expired", hardExpiresAt: HARD_ISO });
    assert.notEqual(link.client.getState(), "ready", "link must leave ready");
    const attempts = link.peer.attemptsFor("c5wire");
    link.clock.advance(60_000);
    assert.equal(link.peer.attemptsFor("c5wire"), attempts, "no reconnect after hard expiry");
  } finally {
    link.close();
  }
});

test("C5-WIRE-05: ping probeId is echoed in pong", () => {
  const link = openLink();
  try {
    const conn = link.peer.allConnections().at(-1);
    const probeId = "PROBEID22chars_________".slice(0, 22);
    link.peer.sendRecord(conn, { t: "ping", ch: 0, at: NOW, probeId });
    const pong = conn.decodedClientRecords.filter((r) => r.t === "pong").at(-1);
    assert.ok(pong, "pong captured");
    assert.equal(pong.probeId, probeId, "pong must echo probeId");
    assert.equal(pong.at, NOW);
  } finally {
    link.close();
  }
});

test("C5-WIRE-03e2e: TrunkClient kill emits bye with the same killId", () => {
  const link = openLink();
  try {
    const conn = link.peer.allConnections().at(-1);
    const killId = "KILLID22chars__________".slice(0, 22);
    link.peer.sendRecord(conn, { t: "kill", ch: 0, killId, reason: "owner-kill" });
    const bye = conn.decodedClientRecords.filter((r) => r.t === "bye").at(-1);
    assert.ok(bye, "bye must be emitted after durable kill");
    assert.equal(bye.reason, "killed");
    assert.equal(bye.killId, killId, "bye must echo killId");
    assert.equal(link.client.getState(), "killed");
    const attempts = link.peer.attemptsFor("c5wire");
    link.clock.advance(30_000);
    assert.equal(link.peer.attemptsFor("c5wire"), attempts, "no reconnect after kill");
  } finally {
    link.close();
  }
});

test("C5-WIRE-03b: kill with unconfirmed durable flag suppresses bye", () => {
  const link = openLink();
  try {
    const conn = link.peer.allConnections().at(-1);
    mkdirSync(join(link.base, "root", "remote-control"), { recursive: true, mode: 0o700 });
    mkdirSync(join(link.base, "root", "remote-control", "kill"), { recursive: true, mode: 0o700 });
    const killId = "KILLID22chars__________".slice(0, 22);
    link.peer.sendRecord(conn, { t: "kill", ch: 0, killId, reason: "owner-kill" });
    const byes = conn.decodedClientRecords.filter((r) => r.t === "bye");
    assert.equal(byes.length, 0, "unconfirmed durable kill must send no bye");
    assert.equal(link.client.getState(), "killed");
  } finally {
    link.close();
  }
});

test("C5-WIRE-07: hardExpiresAtMs legacy field is not accepted (ISO-only)", () => {
  const rec = brokerReady();
  delete rec.hardExpiresAt;
  rec.hardExpiresAtMs = HARD_ISO;
  const parsed = parseReadyGenerationAuthority(rec, NOW);
  assert.equal(parsed.ok, false, `legacy hardExpiresAtMs must be refused, got ${JSON.stringify(parsed)}`);
});

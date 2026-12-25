import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  TrunkClient,
  createEmptyCatalogueSource,
  generateNodeKey,
  publishTrunkPongAnchorBootMs,
  readTrunkPongAnchorBootMs
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// Remote activation condition (5), PR1 H10: 2 s / 6 s renewal cadence,
// broker drain (1000/1001) and 7 s broker-fence-pending recovery.
// Broker constants at rhanka/sentropic feat/remote-r2 @ 155663e59
// (server/broker-generation.ts:29-34): brokerHeartbeatMs=2000,
// brokerLeaseTtlMs=6000, predecessorBarrierMs=7000.

const NOW = 1_700_000_000_000;
const WINDOW_MS = 5_800;
const HEARTBEAT_MS = 2_000;
const LEASE_TTL_MS = 6_000;
const ENROLMENT = {
  meshId: "example-mesh",
  tenantId: "example-tenant",
  endpoint: "wss://remote.example.invalid/trunk",
  enrolmentRef: "enr-c5hb"
};
const IDS = { brokerGeneration: "7", bootId: "7", stateGeneration: "9", trunkId: "42" };

function openLink(options = {}) {
  const windowMs = options.windowMs ?? WINDOW_MS;
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5hb-"));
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
    ...IDS,
    serverTime: new Date(NOW).toISOString(),
    authorityExpiresAtMs: NOW + windowMs,
    hardExpiresAt: new Date(NOW + 7_200_000).toISOString()
  });
  const root = join(base, "root");
  // A root another process already proved liveness on: what a worker restarted
  // after a crash finds, and the reason it must not dial blind.
  if (options.anchorBootMs !== undefined) publishTrunkPongAnchorBootMs(root, options.anchorBootMs);
  const client = new TrunkClient({
    root,
    env,
    enrolment: { ...ENROLMENT, nodeId: key.nodeId },
    nodeKeyOptions: { configDir, env },
    connector: peer.createConnector("c5hb"),
    contract,
    clock,
    catalogue: createEmptyCatalogueSource(),
    authorityStore: { configDir, env, readBootMs: options.readBootMs ?? (() => 1_000_000 + (clock.now() - NOW)) },
    random: () => 0.5
  });
  client.start();
  if (options.expectDeferred !== true) assert.equal(client.getState(), "ready");
  return {
    base,
    root,
    client,
    clock,
    peer,
    renew() {
      const authorityExpiresAtMs = clock.now() + WINDOW_MS;
      peer.sendRecord(peer.allConnections().at(-1), { t: "authority.renew", ch: 0, ...IDS, authorityExpiresAtMs });
      return authorityExpiresAtMs;
    },
    close() {
      client.stop("test-teardown");
      rmSync(base, { recursive: true, force: true });
    }
  };
}

test("C5-HB-03: two missed renewals keep the link, the third closes it", () => {
  const link = openLink();
  try {
    // No renewal for one heartbeat period (2 s): two missed commits is 4 s < 5.8 s window.
    link.clock.advance(2 * HEARTBEAT_MS);
    assert.equal(link.client.getState(), "ready", "two missed renewals (4 s) keep the link");
    // The 6 s lease TTL lapses: without a renewal the link must close.
    link.clock.advance(LEASE_TTL_MS - 2 * HEARTBEAT_MS + 50);
    assert.notEqual(link.client.getState(), "ready", "the third missed renewal (6 s) closes the link");
  } finally {
    link.close();
  }
});

test("C5-HB-03b: a renewal every 2 s keeps the link alive indefinitely", () => {
  const link = openLink();
  try {
    for (let i = 0; i < 5; i += 1) {
      link.clock.advance(HEARTBEAT_MS);
      link.renew();
      assert.equal(link.client.getState(), "ready", `renewal ${i + 1} keeps the link`);
    }
  } finally {
    link.close();
  }
});

test("C5-HB-04: broker drain close 1000 and 1001 reconnect by backoff", () => {
  for (const code of [1000, 1001]) {
    const link = openLink({ windowMs: 86_400_000 });
    try {
      const before = link.peer.attemptsFor("c5hb");
      const conn = link.peer.allConnections().at(-1);
      link.peer.dropConnection(conn, `ws-close-${code}`);
      assert.equal(link.client.getState(), "disconnected", `close ${code} disconnects`);
      link.clock.advance(20_000);
      assert.ok(link.peer.attemptsFor("c5hb") > before, `close ${code} reconnects`);
    } finally {
      link.close();
    }
  }
});

test("C5-HB-04b: broker-fence-pending recovery ends in ready within the 7 s barrier", () => {
  const link = openLink({ windowMs: 86_400_000 });
  try {
    const conn = link.peer.allConnections().at(-1);
    // broker-fence-pending is retryable: the link drops and reconnects. The
    // client closes on ch 0 err in ready regardless of retryable, so no
    // extra dropConnection is needed.
    link.peer.sendRecord(conn, { t: "err", ch: 0, code: "broker-fence-pending", retryable: true });
    assert.notEqual(link.client.getState(), "ready", "fence-pending leaves ready");
    // Reconnect backoff is ~1 s; the 7 s predecessor barrier is met well inside it.
    link.clock.advance(7_000);
    const fresh = link.peer.allConnections().at(-1);
    assert.ok(fresh, "a fresh connection was opened");
    assert.equal(link.client.getState(), "ready", "recovery ends in ready");
  } finally {
    link.close();
  }
});

test("C5-HB-02c: `ready` records the boot reading the hold-off is measured from", () => {
  const link = openLink({ windowMs: 86_400_000 });
  try {
    // H7 (amendment 10): the broker's pong window starts at its own heartbeat
    // scheduling, so `ready` alone is already a liveness proof it counts from.
    assert.equal(readTrunkPongAnchorBootMs(link.root), 1_000_000, "`ready` persisted the anchor");
    link.clock.advance(15_000);
    link.peer.sendPing(link.peer.allConnections().at(-1));
    assert.equal(readTrunkPongAnchorBootMs(link.root), 1_015_000, "the pong moved the anchor forward");
  } finally {
    link.close();
  }
});

test("C5-HB-02d: a worker restarted after a crash waits out the anchor it persisted", () => {
  // The previous process died without a `bye`, so the anchor it proved is still
  // on disk: dialling now is a second authenticated link the broker has not let
  // go of, which is durable quarantine (G16).
  const link = openLink({ windowMs: 86_400_000, anchorBootMs: 1_000_000, expectDeferred: true });
  try {
    assert.equal(link.client.getState(), "disconnected", "no dial while the broker may still hold the dead link");
    assert.equal(link.peer.attemptsFor("c5hb"), 0, "nothing was dialled");
    link.clock.advance(46_000);
    // One early contact may ask the site a question, but it never authenticates.
    const auths = () => link.peer.allConnections().flatMap((c) => c.decodedClientRecords.filter((r) => r.t === "auth")).length;
    assert.equal(auths(), 0, "no authentication inside the pong window");
    assert.notEqual(link.client.getState(), "ready");
    assert.equal(link.peer.liveLinkCount(), 0);
    link.clock.advance(2_000);
    assert.equal(auths(), 1, "the window closed, the fresh handshake goes out");
    assert.equal(link.client.getState(), "ready", "and it completes");
  } finally {
    link.close();
  }
});

test("C5-HB-02h: an unreadable boot clock cannot waive a restored hold-off", () => {
  let bootMs = null;
  const link = openLink({
    windowMs: 86_400_000, anchorBootMs: 1_000_000, expectDeferred: true, readBootMs: () => bootMs
  });
  try {
    link.clock.advance(60_000);
    assert.equal(link.peer.attemptsFor("c5hb"), 0, "no evidence that the window elapsed");
    bootMs = 1_047_000;
    link.clock.advance(1_000);
    assert.equal(link.peer.attemptsFor("c5hb"), 1, "retry after the boot clock recovers");
  } finally {
    link.close();
  }
});

test("C5-HB-02e: a clean stop clears the anchor, so the next `up` dials at once", () => {
  const link = openLink({ windowMs: 86_400_000 });
  try {
    assert.notEqual(readTrunkPongAnchorBootMs(link.root), null, "the live link has an anchor");
    link.client.stop("down");
    assert.equal(readTrunkPongAnchorBootMs(link.root), null, "a flushed `bye` owes the broker nothing");
  } finally {
    rmSync(link.base, { recursive: true, force: true });
  }
});

test("C5-HB-02f: a ping on a link that is gone is never answered", () => {
  const link = openLink({ windowMs: 86_400_000 });
  try {
    const first = link.peer.allConnections().at(-1);
    // The old transport is ABORTED before anything is dialled, and a `probeId`
    // that arrives on it afterwards must not be answered: row 15 makes the probe
    // answerable, so an overlap probe on a displaced link is exactly how this
    // workstation would be mistaken for a stolen key and have its key burned
    // (`trunk-v1-static.ts:671`, REVIEW amendment 10).
    link.peer.dropConnection(first, "transport-closed");
    const pongsBefore = first.decodedClientRecords.filter((r) => r.t === "pong").length;
    link.peer.sendRecord(first, { t: "ping", ch: 0, at: NOW, probeId: "PROBEID22chars_________".slice(0, 22) });
    assert.equal(
      first.decodedClientRecords.filter((r) => r.t === "pong").length,
      pongsBefore,
      "the dead link was answered"
    );
    // The hold-off is what proves the abort came FIRST: nothing is dialled while
    // the broker can still hold the old link, and when the dial happens the old
    // transport is the closed one.
    assert.equal(link.peer.attemptsFor("c5hb"), 1, "no dial inside the pong window");
    link.clock.advance(48_000);
    assert.equal(link.peer.attemptsFor("c5hb"), 2, "the fresh handshake went out after the window");
    assert.equal(first.closed, true, "the old transport stayed closed");
    assert.equal(link.client.getState(), "ready", "and the fresh link is ready");
    // The control: the SAME record on the live connection IS answered, so the
    // assertion above is about the connection, not about a frame nobody reads.
    const fresh = link.peer.allConnections().at(-1);
    assert.notEqual(fresh, first);
    link.peer.sendRecord(fresh, { t: "ping", ch: 0, at: NOW, probeId: "PROBEID22chars_________".slice(0, 22) });
    assert.equal(
      fresh.decodedClientRecords.filter((r) => r.t === "pong" && r.probeId !== undefined).length,
      1,
      "the live link answers the probe"
    );
  } finally {
    link.close();
  }
});

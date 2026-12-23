import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  TrunkClient,
  createEmptyCatalogueSource,
  generateNodeKey,
  readRunnerAuthority
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// Remote activation condition (5), increment 4: the trunk client reads server
// time from the suspend-aware boot clock. The wall clock is free to step (NTP,
// an operator, a resumed laptop) and must neither extend an authority nor end a
// healthy link.

const NOW = 1_700_000_000_000;
const BOOT_AT_NOW = 1_000_000;
const WINDOW_MS = 5_800;
const RENEW_AFTER_MS = 4_000;
const ENROLMENT = {
  meshId: "example-mesh",
  tenantId: "example-tenant",
  endpoint: "wss://remote.example.invalid/trunk",
  enrolmentRef: "enr-c5clk"
};
const IDS = { brokerGeneration: "7", bootId: "7", stateGeneration: "9", trunkId: "42" };

/**
 * One true timeline (`clock`: the broker, the timers and the boot clock) and a
 * local wall clock that a test can step away from it.
 */
function openLink() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5clk-"));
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
  const wall = { stepMs: 0 };
  const boot = { read: () => BOOT_AT_NOW + (clock.now() - NOW) };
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
    authorityExpiresAtMs: NOW + WINDOW_MS,
    hardExpiresAt: new Date(NOW + 7_200_000).toISOString()
  });
  const store = { configDir, env, readBootMs: () => boot.read() };
  const client = new TrunkClient({
    root: join(base, "root"),
    env,
    enrolment: { ...ENROLMENT, nodeId: key.nodeId },
    nodeKeyOptions: { configDir, env },
    connector: peer.createConnector("c5clk"),
    contract,
    clock: {
      now: () => clock.now() + wall.stepMs,
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (handle) => clock.clearTimeout(handle)
    },
    catalogue: createEmptyCatalogueSource(),
    authorityStore: store,
    qualifiedClockSources: { bootTimeMs: store.readBootMs, utcMs: () => clock.now(), utcErrorBoundMs: () => 40 }
  });
  client.start();
  assert.equal(client.getState(), "ready", "the link is ready");
  return {
    boot,
    clock,
    wall,
    client,
    authority: () => readRunnerAuthority(store),
    /** The broker renews for one more window, counted from the true time. */
    renew() {
      const authorityExpiresAtMs = clock.now() + WINDOW_MS;
      peer.sendRecord(peer.allConnections()[0], { t: "authority.renew", ch: 0, ...IDS, authorityExpiresAtMs });
      return authorityExpiresAtMs;
    },
    close() {
      client.stop("test-teardown");
      rmSync(base, { recursive: true, force: true });
    }
  };
}

/** The boot instant at which the stored authority stops authorizing effects. */
function localDeadlineBootMs(record) {
  return record.serverBootMs + (record.authorityExpiresAtMs - record.serverNowMs);
}

test("C5-CLK-01: a wall step back never moves the deadline later", async () => {
  for (const stepMs of [-1_000, -10_000, -3_600_000]) {
    const link = openLink();
    try {
      link.clock.advance(RENEW_AFTER_MS);
      link.wall.stepMs = stepMs;
      const deadline = link.renew();
      await new Promise(setImmediate);
      const bound = link.authority();
      assert.equal(bound.state, "valid", `the renewal is stored (step ${stepMs} ms)`);
      assert.equal(
        localDeadlineBootMs(bound.record) - (BOOT_AT_NOW + (deadline - NOW)),
        0,
        `the stored deadline is the broker's, not later (step ${stepMs} ms)`
      );
      // The live link is bound to the same instant as the stored authority.
      link.clock.advance(WINDOW_MS - 1);
      assert.equal(link.client.getState(), "ready", `the link serves until its deadline (step ${stepMs} ms)`);
      link.clock.advance(1);
      assert.equal(link.client.getState(), "disconnected", `the link stops at its deadline (step ${stepMs} ms)`);
      assert.deepEqual(link.authority(), { state: "invalid", reason: "authority-absent" });
    } finally {
      link.close();
    }
  }
});

test("C5-CLK-02: a wall step forward keeps a healthy link", async () => {
  for (const stepMs of [2_000, 10_000, 3_600_000]) {
    const link = openLink();
    try {
      link.clock.advance(RENEW_AFTER_MS);
      link.wall.stepMs = stepMs;
      link.renew();
      assert.equal(link.client.getState(), "ready", `the renewal is accepted (step ${stepMs} ms)`);
      link.clock.advance(RENEW_AFTER_MS);
      const deadline = link.renew();
      await new Promise(setImmediate);
      const bound = link.authority();
      assert.equal(bound.state, "valid", `the next renewal is stored (step ${stepMs} ms)`);
      assert.equal(
        localDeadlineBootMs(bound.record) - (BOOT_AT_NOW + (deadline - NOW)),
        0,
        `the stored deadline is the broker's, not earlier (step ${stepMs} ms)`
      );
      link.clock.advance(WINDOW_MS - 1);
      assert.equal(link.client.getState(), "ready", `the link serves its whole window (step ${stepMs} ms)`);
      link.clock.advance(1);
      assert.equal(link.client.getState(), "disconnected", `the link still stops at its deadline (step ${stepMs} ms)`);
    } finally {
      link.close();
    }
  }
});

test("C5-CLK guard: a renewal is refused when boot time is unreadable, went backwards or ran past the deadline", () => {
  for (const [label, read] of [
    ["unreadable", () => null],
    ["backwards", () => BOOT_AT_NOW - 1],
    // A suspend: boot time advances while the timers and the wall clock do not.
    ["suspended", () => BOOT_AT_NOW + WINDOW_MS]
  ]) {
    const link = openLink();
    try {
      link.clock.advance(RENEW_AFTER_MS);
      link.boot.read = read;
      link.renew();
      assert.equal(link.client.getState(), "disconnected", `${label}: the link closes`);
      assert.deepEqual(link.authority(), { state: "invalid", reason: "authority-absent" }, `${label}: nothing is left readable`);
    } finally {
      link.close();
    }
  }
});

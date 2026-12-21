import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  TrunkClient,
  createEmptyCatalogueSource,
  generateNodeKey,
  readLinkStatusFile,
  readRemoteControlStatus,
  remoteControlStatusLine
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// Remote activation condition (5), increment H3 (audit gap G8; Q3).
//
// When the workstation cannot qualify its clock, the link stays OPEN for
// observation and every control/PTY effect fails closed -- which is invisible
// to the operator unless the state is reported. So `link-status.json` carries
// the qualification itself: `clockQualified`, and either the bound it obtained
// or the reason it was refused, with the instant the sample was read. The
// broker wire is untouched (Q3 rejects a new wire field), so this is local
// status plus the local audit trail.

const NOW = 1_700_000_000_000;
const BOOT_AT_NOW = 1_000_000;
const WINDOW_MS = 5_800;
const ENROLMENT = {
  meshId: "example-mesh",
  tenantId: "example-tenant",
  endpoint: "wss://remote.example.invalid/trunk",
  enrolmentRef: "enr-c5rep"
};
const IDS = { brokerGeneration: "7", bootId: "7", stateGeneration: "9", trunkId: "42" };

/** A sampler standing in for `chronyc -n tracking`; no command is ever run. */
function fixedSampler(result) {
  return { sample: async () => result };
}

function qualified(boundMs, utcMs = NOW) {
  return { ok: true, sample: { bootTimeMs: BOOT_AT_NOW + (utcMs - NOW), utcMs, utcErrorBoundMs: boundMs } };
}

function unqualified(reason) {
  return { ok: false, reason };
}

function openLink(sampler) {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5rep-"));
  const root = join(base, "root");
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
    authorityExpiresAtMs: NOW + WINDOW_MS,
    hardExpiresAt: new Date(NOW + 7_200_000).toISOString()
  });
  const audits = [];
  const client = new TrunkClient({
    root,
    env,
    enrolment: { ...ENROLMENT, nodeId: key.nodeId },
    nodeKeyOptions: { configDir, env },
    connector: peer.createConnector("c5rep"),
    contract,
    clock: {
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (handle) => clock.clearTimeout(handle)
    },
    catalogue: createEmptyCatalogueSource(),
    authorityStore: { configDir, env, readBootMs: () => BOOT_AT_NOW + (clock.now() - NOW) },
    clockSampler: sampler,
    onAudit: (event) => audits.push(event)
  });
  client.start();
  const ready = peer.allConnections()[0].decodedServerRecords.find((record) => record.t === "ready");
  assert.equal(ready?.hardExpiresAt, new Date(NOW + 7_200_000).toISOString(), "R2 ready carries an ISO hard deadline");
  assert.equal(client.getState(), "ready", "the link is ready");
  const report = async (predicate = (status) => status?.clockQualified !== undefined) => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const status = readLinkStatusFile(root);
      if (predicate(status)) return status;
      if (Date.now() > deadline) return status;
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return {
    root,
    configDir,
    env,
    clock,
    client,
    audits,
    report,
    /** The qualification the link reported, once it settled. */
    async reported() {
      return report();
    },
    /** The broker renews for a window counted from the true time. */
    renew(expiresAtMs = clock.now() + WINDOW_MS) {
      peer.sendRecord(peer.allConnections()[0], { t: "authority.renew", ch: 0, ...IDS, authorityExpiresAtMs: expiresAtMs });
      return expiresAtMs;
    },
    close() {
      client.stop("test-teardown");
      rmSync(base, { recursive: true, force: true });
    }
  };
}

test("C5-UTC-06 status shows the bound or the refusal reason", async () => {
  const link = openLink(fixedSampler(qualified(37)));
  try {
    const status = await link.reported();
    assert.equal(status.clockQualified, true);
    assert.equal(status.utcErrorBoundMs, 37);
    assert.equal(status.clockSampledAt, NOW, "the report names the instant of the sample");
    assert.equal(status.clockRefusalReason, undefined, "a qualified clock has no refusal");

    // The operator-facing line says it too, and `h2a remote status` reads the
    // same record, so the two cannot disagree.
    const report = readRemoteControlStatus({ root: link.root, configDir: link.configDir, env: link.env });
    assert.equal(report.link.clockQualified, true);
    assert.match(remoteControlStatusLine(report), /clock=qualified:37ms/);
  } finally {
    link.close();
  }
});

test("C5-UTC-06 status keeps the link open and reports why an unqualified clock refuses", async () => {
  const link = openLink(fixedSampler(unqualified("clock-uncertain")));
  try {
    const status = await link.reported();
    assert.equal(link.client.getState(), "ready", "an unqualified clock does not tear the link down");
    assert.equal(status.clockQualified, false);
    assert.equal(status.clockRefusalReason, "clock-uncertain");
    assert.equal(status.utcErrorBoundMs, undefined, "no bound is reported for a refused sample");

    const report = readRemoteControlStatus({ root: link.root, configDir: link.configDir, env: link.env });
    assert.match(remoteControlStatusLine(report), /clock=unqualified:clock-uncertain/);
  } finally {
    link.close();
  }
});

test("C5-UTC-07 an unqualified ready is audited", async () => {
  const link = openLink(fixedSampler(unqualified("clock-unqualified")));
  try {
    assert.equal((await link.reported()).clockQualified, false);
    const refused = link.audits.filter((event) => event.kind === "clock-unqualified");
    assert.equal(refused.length, 1, "the unqualified handshake leaves one audit event");
    assert.equal(refused[0].reason, "clock-unqualified");
    assert.equal(refused[0].at, NOW);
    assert.equal(refused[0].meshId, ENROLMENT.meshId, "the event carries the link identity");
    assert.equal(refused[0].linkGeneration !== undefined, true);
  } finally {
    link.close();
  }
});

test("C5-UTC-07 a qualification transition is audited, a steady state is not", async () => {
  // ready is unqualified, the first renewal qualifies, the second confirms.
  const states = [unqualified("clock-unqualified"), qualified(21, NOW + WINDOW_MS), qualified(22, NOW + 2 * WINDOW_MS)];
  let reads = 0;
  const link = openLink({ sample: async () => states[Math.min(reads++, states.length - 1)] });
  try {
    assert.equal((await link.reported()).clockQualified, false);
    assert.equal(link.audits.filter((event) => event.kind === "clock-unqualified").length, 1);
    assert.equal(link.audits.filter((event) => event.kind === "clock-qualified").length, 0);

    link.clock.advance(2_000);
    link.renew(NOW + 2 * WINDOW_MS);
    const recovered = await link.report((status) => status?.clockQualified === true);
    assert.equal(recovered.clockQualified, true);
    assert.equal(recovered.utcErrorBoundMs, 21);
    assert.equal(recovered.clockSampledAt, NOW + WINDOW_MS);
    const transitions = link.audits.filter((event) => event.kind === "clock-qualified");
    assert.equal(transitions.length, 1, "the transition is audited exactly once");

    link.clock.advance(2_000);
    link.renew(NOW + 3 * WINDOW_MS);
    const steady = await link.report((status) => status?.utcErrorBoundMs === 22);
    assert.equal(steady.clockQualified, true);
    assert.equal(link.audits.filter((event) => event.kind === "clock-qualified").length, 1, "no second transition");
    assert.equal(link.audits.filter((event) => event.kind === "clock-unqualified").length, 1);
  } finally {
    link.close();
  }
});

test("C5-UTC-07 an unqualified clock staying unqualified is audited once, not per renewal", async () => {
  const link = openLink(fixedSampler(unqualified("clock-invalid")));
  try {
    assert.equal((await link.reported()).clockQualified, false);
    // The broker renews every 2 s, so a clock that stays unqualified for an hour
    // would write ~1 800 identical events if every renewal were audited. The
    // current state is in `link-status.json` regardless, so repeating it in the
    // audit trail buys nothing and costs the log.
    for (let step = 2; step <= 5; step += 1) {
      link.clock.advance(2_000);
      link.renew(NOW + step * WINDOW_MS);
    }
    // Waiting for the LAST renewal's stamp proves all four were processed.
    const steady = await link.report((status) => status?.clockSampledAt === NOW + 8_000);
    assert.equal(steady.clockSampledAt, NOW + 8_000, "every renewal was processed");
    assert.equal(steady.clockQualified, false);
    assert.equal(steady.clockRefusalReason, "clock-invalid");
    assert.equal(
      link.audits.filter((event) => event.kind === "clock-unqualified").length,
      1,
      "one event for the ready, none while the state is unchanged"
    );
  } finally {
    link.close();
  }
});

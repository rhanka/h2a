import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  createEmptyCatalogueSource,
  createRemoteUpRunner,
  generateNodeKey,
  readPublishedQualifiedClock
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// H2A-RA r4 (BRIEF §7 "The generation-authority deadline may expire earlier and
// always takes precedence", §7.10): the generation side of the deadline.
//
// The anchor is taken at the native host when a handshake becomes an authority,
// is stored once, and is dropped with the authority. It is what a later reader
// projects an absolute deadline from, so it must survive the process that
// established it and must not survive the authority.

const NOW = 1_700_000_000_000;

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4gen-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_REMOTE_MESH_ID: "remote-preprod",
    H2A_REMOTE_TENANT_ID: "sentropic",
    H2A_REMOTE_ENDPOINT: "wss://remote-preprod.example.invalid/trunk",
    H2A_REMOTE_ENROLMENT_REF: "enrol-test",
    H2A_TEST_FAKES: "1"
  };
  const options = { root, configDir: configHome, env, now: () => NOW, readBootMs: () => 1_000_000 };
  return { base, root, configHome, env, options };
}

const LIVE_IDS = {
  brokerGeneration: "18446744073709551617",
  bootId: "7",
  trunkId: "42"
};

test("RA-R4-09: ready installs the qualified anchor, and down drops it with the authority", async () => {
  const fx = makeFixture();
  const clock = new FakeClock(NOW);
  const contract = createSimulatedTrunkContractProvider();
  let runner = null;
  try {
    const key = generateNodeKey({ configDir: fx.configHome, env: fx.env });
    assert.equal(key.state, "present");
    const peer = new FakeBinaryTrunkPeer({
      meshId: "remote-preprod",
      tenantId: "sentropic",
      endpoint: "wss://remote-preprod.example.invalid/trunk",
      contract,
      env: fx.env,
      clock
    });
    peer.registerEnrolment({
      nodeId: key.nodeId,
      enrolmentRef: "enrol-test",
      publicKeyPem: key.publicKeyPem,
      fingerprint: key.fingerprint
    });
    peer.setReadyGeneration({
      ...LIVE_IDS,
      stateGeneration: "9",
      serverTime: new Date(NOW).toISOString(),
      authorityExpiresAtMs: NOW + 60_000,
      hardExpiresAt: new Date(NOW + 120_000).toISOString()
    });

    assert.equal(readPublishedQualifiedClock({ root: fx.root }).state, "absent", "nothing is anchored before up");

    runner = createRemoteUpRunner({
      ...fx.options,
      connector: peer.createConnector("r4gen-anchor"),
      contract,
      clock,
      catalogue: createEmptyCatalogueSource(),
      // The workstation's own readings, injected: boot uptime and the wall
      // clock, plus the uncertainty the time daemon publishes.
      qualifiedClockSources: {
        bootTimeMs: () => 1_000_000,
        utcMs: () => NOW,
        utcErrorBoundMs: () => 4
      }
    });
    const started = runner.start();
    assert.equal(started.ok, true, JSON.stringify(started));

    // The handshake is driven by the peer, so the anchor appears when `ready`
    // is handled rather than when `start()` returns.
    const deadline = Date.now() + 5_000;
    let anchor = readPublishedQualifiedClock({ root: fx.root });
    while (anchor.state !== "valid" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
      anchor = readPublishedQualifiedClock({ root: fx.root });
    }
    assert.equal(anchor.state, "valid", "ready installs the anchor");
    assert.equal(anchor.anchor.sample.utcMs, NOW);
    assert.equal(anchor.anchor.sample.utcErrorBoundMs, 4);
    assert.equal(anchor.anchor.sample.bootTimeMs, 1_000_000);
    // The anchor is published for the deadline and identity it was taken for,
    // not merely stored next to them (REVUE Q4).
    assert.equal(anchor.anchor.boundExpiresAtMs > NOW, true, "the record names the deadline it was taken for");

    runner.stop("down");
    runner = null;
    assert.equal(
      readPublishedQualifiedClock({ root: fx.root }).state,
      "absent",
      "the anchor must not outlive the authority it belongs to"
    );
  } finally {
    runner?.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

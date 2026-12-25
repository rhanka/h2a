// This subprocess runs the worker CLI with its normal WebSocket connector.
// Keep every frame in memory, including any attempted reconnect.
import assert from "node:assert/strict";
import { existsSync, writeSync } from "node:fs";
import { activeRemoteUpRunner } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/cli-up-runner";
import { readRunnerAuthority } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-authority-store";
import { loadNodeKey } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/node-key";
import { readRemoteRunnerRecord } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";
import { runRemoteRunnerWorkerCli } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-worker";
import { createStaticTrunkContractProvider } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/trunk-contract";
import { FakeBinaryTrunkPeer, FakeClock } from "./remote-trunk-peer.js";

const [configDir, scenario] = process.argv.slice(2);
const env = process.env;
const options = { root: env.H2A_ROOT, configDir, env };
const clock = new FakeClock(Date.now());
const peer = new FakeBinaryTrunkPeer({
  env, clock,
  meshId: env.H2A_REMOTE_MESH_ID,
  tenantId: env.H2A_REMOTE_TENANT_ID,
  endpoint: env.H2A_REMOTE_ENDPOINT,
  contract: createStaticTrunkContractProvider(),
  manualAuthoritySync: scenario === "syncing"
});
const { nodeId, publicKeyPem, fingerprint } = loadNodeKey(options);
peer.registerEnrolment({ nodeId, publicKeyPem, fingerprint, enrolmentRef: env.H2A_REMOTE_ENROLMENT_REF });
const hardMs = scenario === "disconnect" || scenario === "hard" ? 600 : 60_000;
const hardExpiresAt = new Date(clock.now() + hardMs).toISOString();
peer.setReadyGeneration({
  hardExpiresAt,
  authorityExpiresAtMs: clock.now() + (scenario === "recover" ? 400 : hardMs)
});

let onReconnect;
globalThis.WebSocket = class extends EventTarget {
  readyState = 1;
  constructor(endpoint) {
    super();
    if (peer.allConnections().length) {
      if (!onReconnect) throw new Error("offline");
      setImmediate(onReconnect);
    }
    this.connection = peer.createConnector("worker", { holdHandshake: true }).open(endpoint, {
      onMessage: (data) => this.dispatchEvent(new MessageEvent("message", { data })),
      onClose: () => this.#closed()
    });
  }
  #done = false;
  #closed(code) {
    if (this.#done) return;
    this.#done = true;
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), code === undefined ? {} : { code }));
  }
  send(frame) { this.connection.send(frame); }
  close(_code, reason) {
    this.connection.close(reason);
    // Like the site: a close is answered with a clean close.
    setImmediate(() => this.#closed(1000));
  }
};

process.once("disconnect", () => {
  const record = readRemoteRunnerRecord(options);
  assert.ok(existsSync(record.socketPath));
  const client = activeRemoteUpRunner().client;
  const start = performance.now();
  peer.releaseHandshakes();
  assert.equal(client.getState(), scenario === "syncing" ? "syncing" : "ready");
  const [conn] = peer.liveConnections();
  const expire = (link) => {
    peer.sendRecord(link, { t: "enrol.lifecycle", ch: 0, kind: "hard-expired", hardExpiresAt });
    // Access ends in the same turn; the process then leaves on its own.
    assert.equal(client.getState(), "disconnected");
    assert.equal(client.getAuthority(), null);
    assert.notEqual(readRunnerAuthority(options).state, "valid");
  };
  if (scenario === "disconnect" || scenario === "hard") {
    if (scenario === "disconnect") {
      peer.dropConnection(conn);
      assert.equal(client.getState(), "disconnected");
    }
    // Without a renewed pairing this cutoff binds the socket alone (cluster-mesh
    // 0.52.0): access must end, while the worker stays up to renew and reconnect.
    const check = () => {
      if (client.getAuthority() !== null || peer.liveConnections().length) return setTimeout(check, 10);
      assert.ok(performance.now() - start >= hardMs - 50, "checked before the cutoff");
      assert.equal(client.getState(), "disconnected");
      assert.notEqual(readRunnerAuthority(options).state, "valid");
      assert.ok(existsSync(record.socketPath), "the worker still answers its control socket");
      writeSync(1, "access ended, worker running");
      process.kill(process.pid, "SIGTERM");
    };
    setTimeout(check, hardMs);
  } else if (scenario === "recover") {
    onReconnect = () => {
      assert.equal(conn.closeReason, "authority-expired");
      assert.ok(client.getHardExpiryRemainingMs() > 0);
      assert.ok(existsSync(record.socketPath));
      clock.advance(Math.floor(performance.now() - start));
      peer.setReadyGeneration({ hardExpiresAt, authorityExpiresAtMs: clock.now() + 5_800 });
      peer.releaseHandshakes();
      assert.equal(client.getState(), "ready");
      const [fresh] = peer.liveConnections();
      assert.notEqual(fresh, conn);
      writeSync(1, "reconnected");
      expire(fresh);
    };
  } else {
    if (scenario === "late") setTimeout(expire, 1200, conn);
    else expire(conn);
  }
  setTimeout(() => assert.fail("worker still alive after " + scenario), scenario === "recover" ? 5000 : 2500);
});
await runRemoteRunnerWorkerCli(options);

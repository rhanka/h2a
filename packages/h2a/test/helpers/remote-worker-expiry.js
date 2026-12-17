// This subprocess runs the worker CLI with its normal WebSocket connector.
// Keep every frame in memory, including any attempted reconnect.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { activeRemoteUpRunner } from "../../dist/runtime/remote-agent/cli-up-runner.js";
import { loadNodeKey } from "../../dist/runtime/remote-agent/node-key.js";
import { readRemoteRunnerRecord } from "../../dist/runtime/remote-agent/runner-control.js";
import { runRemoteRunnerWorkerCli } from "../../dist/runtime/remote-agent/runner-worker.js";
import { createStaticTrunkContractProvider } from "../../dist/runtime/remote-agent/trunk-contract.js";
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
const hardMs = scenario === "disconnect" ? 600 : 60_000;
const hardExpiresAt = new Date(clock.now() + hardMs).toISOString();
peer.setReadyGeneration({
  hardExpiresAt,
  authorityExpiresAtMs: clock.now() + (scenario === "authority" ? 400 : 60_000)
});

globalThis.WebSocket = class extends EventTarget {
  readyState = 1;
  constructor(endpoint) {
    super();
    if (peer.allConnections().length) throw new Error("offline");
    this.connection = peer.createConnector("worker", { holdHandshake: true }).open(endpoint, {
      onMessage: (data) => this.dispatchEvent(new MessageEvent("message", { data })),
      onClose: () => this.dispatchEvent(new Event("close"))
    });
  }
  send(frame) { this.connection.send(frame); }
  close(_code, reason) { this.connection.close(reason); }
};

process.once("disconnect", () => {
  const record = readRemoteRunnerRecord(options);
  assert.ok(existsSync(record.socketPath));
  const client = activeRemoteUpRunner().client;
  const start = performance.now();
  peer.releaseHandshakes();
  assert.equal(client.getState(), scenario === "syncing" ? "syncing" : "ready");
  const [conn] = peer.liveConnections();
  if (scenario === "disconnect") {
    peer.dropConnection(conn);
    assert.equal(client.getState(), "disconnected");
    process.on("exit", () => assert.ok(performance.now() - start >= hardMs - 50, "premature exit"));
  } else if (scenario !== "authority") {
    const expire = () => {
      peer.sendRecord(conn, { t: "enrol.lifecycle", ch: 0, kind: "hard-expired", hardExpiresAt });
      assert.equal(client.getState(), "hard-expired");
    };
    if (scenario === "late") setTimeout(expire, 1200);
    else expire();
  }
  setTimeout(() => assert.fail("worker still alive after " + scenario), 2500);
});
await runRemoteRunnerWorkerCli(options);

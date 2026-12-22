// End-to-end test over a REAL shared central MCP server on an isolated state
// root: two plugin-like central-attached sessions (grantor = swarm, grantee =
// running workspace session). No relaunch, no provider proof:
//  1. Grantee's h2a_conductor_claim is refused over central.
//  2. Both sessions have central-owned attachmentId stamped on their presence.
//  3. Grantor calls h2a_conductor_grant over central for grantee.
//  4. h2a_conductor on both sessions shows grantee with assurance=operator-grant,
//     providerVerified=false, claimedBy=null; launch-check sees conductorLive=true.
//  5. Grantee's h2a_trust is refused (trust-not-conductor); h2a_conductor_release
//     cannot drop the grant.
//  6. Grantor calls h2a_conductor_revoke over central; conductor clears to null.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";

import { conductorLaunchCheck, listPresence } from "../dist/index.js";
import { readLegacyClaimCutoff } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/index";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { bridgeCentralMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client";
import { captureCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { centralOperator } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { qualificationRoot } from "./helpers/qual-env.js";
import { fixtureCommit } from "./helpers/claim-history.js";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture() {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, "op-grant-e2e-"));
  for (const name of ["home", "runtime", "config", "swarm-ws", "target-ws"]) {
    mkdirSync(join(dir, name), { mode: 0o700 });
  }
  const root = join(dir, "state");
  const runtimeBase = join(dir, "runtime");
  const swarmWs = join(dir, "swarm-ws");
  const targetWs = join(dir, "target-ws");
  execFileSync("git", ["init", "-q", swarmWs], { cwd: dir });
  writeFileSync(join(swarmWs, "swarm.txt"), "swarm operator repo\n");
  execFileSync("git", ["add", "swarm.txt"], { cwd: swarmWs });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "-m", "swarm"], { cwd: swarmWs });
  execFileSync("git", ["init", "-q", targetWs], { cwd: dir });
  fixtureCommit(targetWs);
  const env = {
    PATH: process.env.PATH, LANG: "C.UTF-8",
    HOME: join(dir, "home"), XDG_RUNTIME_DIR: runtimeBase,
    XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state-home"),
    XDG_DATA_HOME: join(dir, "data"), XDG_CACHE_HOME: join(dir, "cache"),
    H2A_ROOT: root, H2A_MCP_CENTRAL: "1"
  };
  return { dir, root, runtimeBase, swarmWs, targetWs, env, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

async function endpoint() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return `http://127.0.0.1:${port}/mcp`;
}

function rpcChannel(input, output) {
  const pending = new Map();
  let nextId = 0;
  const reader = createInterface({ input: output });
  reader.on("line", line => {
    const frame = JSON.parse(line);
    const handler = pending.get(frame.id);
    if (handler) { pending.delete(frame.id); handler(frame); }
  });
  return {
    call(method, params, timeout = 15_000) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} timed out`)); }, timeout);
        pending.set(id, frame => { clearTimeout(timer); resolve(frame); });
        input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
      });
    },
    close() { reader.close(); input.end(); }
  };
}

function connect(f, url, host, workspace, sessionId) {
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  const flags = { host, "auto-open": "true" };
  const channel = rpcChannel(input, output);
  const env = host === "claude" ? { CLAUDE_CODE_SESSION_ID: sessionId } : {};
  const running = bridgeCentralMcpStdio({
    endpoint: url, runtimeBase: f.runtimeBase, stdin: input, stdout: output, signal: controller.signal,
    attachment: captureCentralAttachment(f.root, workspace, flags, env)
  });
  return { ...channel, async close() { controller.abort(); channel.close(); await running; output.end(); } };
}

async function waitReady(channel) {
  const end = Date.now() + 20_000;
  while (Date.now() < end) {
    const response = await channel.call("tools/call", { name: "h2a_identity_status", arguments: {} });
    if (!response.error) {
      const status = JSON.parse(response.result.content[0].text);
      if (status.state === "identity_ready") return status;
      if (status.state === "identity_failed") throw new Error(JSON.stringify(status));
    }
    await delay(100);
  }
  throw new Error("identity never became ready");
}

function grantControl(root, instance, scope) {
  const dir = join(root, "registry");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(join(dir, "org-membership.jsonl"), JSON.stringify({ instance, role: "CONTROL", scope, at: new Date().toISOString() }) + "\n");
}

function parseToolResult(response) {
  assert.equal(response.error, undefined, `RPC error: ${JSON.stringify(response.error)}`);
  return JSON.parse(response.result.content[0].text);
}

test("E2E central: swarm grants and revokes conductor seat of an already-attached session with no relaunch", { timeout: 90_000 }, async () => {
  const f = fixture();
  let server;
  let grantorCh;
  let granteeCh;
  try {
    const url = await endpoint();
    server = await startCentralMcpServer({
      root: f.root, runtimeBase: f.runtimeBase,
      env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: url },
      runExecutor: request => ({ workspace: request.workspace })
    });

    grantorCh = connect(f, url, "claude", f.swarmWs, "e2e-grantor-conv");
    assert.ok(!(await grantorCh.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } })).error);
    const grantor = await waitReady(grantorCh);

    granteeCh = connect(f, url, "claude", f.targetWs, "e2e-grantee-conv");
    assert.ok(!(await granteeCh.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } })).error);
    const grantee = await waitReady(granteeCh);
    assert.notEqual(grantor.instance, grantee.instance);

    // Wait for both sessions to publish presence with central attachmentId
    const deadline = Date.now() + 10_000;
    let granteePresence;
    while (Date.now() < deadline) {
      granteePresence = listPresence(f.root, { sweep: false }).find(s => s.instance === grantee.instance);
      if (granteePresence?.attachmentId) break;
      await delay(100);
    }
    assert.ok(granteePresence?.sessionId, "grantee presence must be live");
    assert.ok(granteePresence?.attachmentId, "central attachmentId must be plumbed onto H2ASession presence");

    const workspaceId = durableWorkspaceId(f.targetWs);

    // 1. Before grant: direct claim is refused over central; conductor is null
    const deniedClaim = parseToolResult(await granteeCh.call("tools/call", {
      name: "h2a_conductor_claim", arguments: { instance: grantee.instance, workspacePath: f.targetWs }
    }));
    assert.equal(deniedClaim.error, "attachment-provider-unverified");

    const before = parseToolResult(await granteeCh.call("tools/call", {
      name: "h2a_conductor", arguments: { workspacePath: f.targetWs }
    }));
    assert.equal(before.conductor, null);

    // 2. Non-CONTROL grantor is refused; grant CONTROL via org-membership then grant over central
    const deniedGrant = parseToolResult(await grantorCh.call("tools/call", {
      name: "h2a_conductor_grant",
      arguments: { instance: grantee.instance, workspacePath: f.targetWs, reason: "before control role" }
    }));
    assert.match(String(deniedGrant.error), /trust-caller-subagent-forbidden/);
    grantControl(f.root, grantor.instance, workspaceId);

    const granted = parseToolResult(await grantorCh.call("tools/call", {
      name: "h2a_conductor_grant",
      arguments: { instance: grantee.instance, workspacePath: f.targetWs, reason: "e2e swarm delegation" }
    }));
    assert.equal(granted.granted, true, JSON.stringify(granted));
    assert.equal(granted.assurance, "operator-grant");
    assert.equal(granted.providerVerified, false);
    assert.equal(granted.grantee.attachmentId, granteePresence.attachmentId);
    assert.equal(granted.grantee.sessionId, granteePresence.sessionId);

    // 3. Both sessions now see grantee as conductor with operator-grant assurance
    const seenByGrantee = parseToolResult(await granteeCh.call("tools/call", {
      name: "h2a_conductor", arguments: { workspacePath: f.targetWs }
    }));
    const seenByGrantor = parseToolResult(await grantorCh.call("tools/call", {
      name: "h2a_conductor", arguments: { workspacePath: f.targetWs }
    }));
    for (const view of [seenByGrantee, seenByGrantor]) {
      assert.equal(view.conductor, grantee.instance);
      assert.equal(view.claimedBy, null);
      assert.equal(view.assurance, "operator-grant");
      assert.equal(view.providerVerified, false);
      assert.equal(view.grantId, granted.grantId);
      assert.equal(view.grantedBy, grantor.instance);
    }

    // Piloting: launch-check sees grantee live as conductor
    const lc = conductorLaunchCheck({
      root: f.root, workspaceId,
      runTrackActivity: () => ({ pending: 1, stalled: [{ id: "s1", title: "stalled" }] })
    });
    assert.equal(lc.conductor, grantee.instance);
    assert.equal(lc.conductorLive, true);

    // Security: h2a_trust stays refused for an operator-granted seat
    const trustRes = parseToolResult(await granteeCh.call("tools/call", {
      name: "h2a_trust", arguments: { action: "list" }
    }));
    assert.match(JSON.stringify(trustRes), /trust-not-conductor|operator-grant/);

    // Release cannot drop a grant (must revoke)
    const relRes = parseToolResult(await granteeCh.call("tools/call", {
      name: "h2a_conductor_release", arguments: { instance: grantee.instance, workspacePath: f.targetWs }
    }));
    assert.ok(relRes.error, "h2a_conductor_release must not drop an operator grant");

    // 4. Grantor revokes over central; seat clears immediately
    const revoked = parseToolResult(await grantorCh.call("tools/call", {
      name: "h2a_conductor_revoke",
      arguments: { grantId: granted.grantId, workspacePath: f.targetWs, reason: "e2e revoke" }
    }));
    assert.equal(revoked.revoked, true, JSON.stringify(revoked));

    const after = parseToolResult(await granteeCh.call("tools/call", {
      name: "h2a_conductor", arguments: { workspacePath: f.targetWs }
    }));
    assert.equal(after.conductor, null);
    const lcAfter = conductorLaunchCheck({
      root: f.root, workspaceId,
      runTrackActivity: () => ({ pending: 1, stalled: [{ id: "s1", title: "stalled" }] })
    });
    assert.equal(lcAfter.conductor, null);
    assert.equal(lcAfter.conductorLive, false);
  } finally {
    await grantorCh?.close().catch(() => {});
    await granteeCh?.close().catch(() => {});
    if (server) {
      await centralOperator("stop", { runtimeBase: f.runtimeBase }).catch(() => {});
      await server.stop?.().catch(() => {});
    }
    f.cleanup();
  }
});

test("E2E central upgrade: rc.8 unversioned claim survives upgrade as legacy-claim until swarm replaces with operator grant", { timeout: 90_000 }, async () => {
  const f = fixture();
  let server;
  let holderCh;
  let swarmCh;
  try {
    // Phase 1: create real identities for holder and swarm (simulating existing fleet before rollback).
    const url1 = await endpoint();
    server = await startCentralMcpServer({
      root: f.root, runtimeBase: f.runtimeBase,
      env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: url1 },
      runExecutor: request => ({ workspace: request.workspace })
    });
    holderCh = connect(f, url1, "claude", f.targetWs, "e2e-legacy-holder-conv");
    assert.ok(!(await holderCh.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } })).error);
    const holder = await waitReady(holderCh);
    await holderCh.close(); holderCh = undefined;
    await centralOperator("stop", { runtimeBase: f.runtimeBase }).catch(() => {});
    await server.stop?.().catch(() => {});
    server = undefined;

    // Phase 2: simulate rollback to rc.8 (remove cutoff if present, write rc.8 unversioned claim without providerEvidence).
    const govDir = join(f.root, "governance");
    mkdirSync(govDir, { recursive: true, mode: 0o700 });
    rmSync(join(govDir, "conductor-legacy-cutoff.json"), { force: true });
    const workspaceId = durableWorkspaceId(f.targetWs);
    const gitCommonDir = join(f.targetWs, ".git");
    writeFileSync(
      join(govDir, "conductor-claims.jsonl"),
      JSON.stringify({ type: "claim", workspaceId, instance: holder.instance, at: "2026-12-20T13:00:00.000Z", gitCommonDir }) + "\n"
    );

    // Phase 3: upgrade central boots on the rc.8 journal and records the tamper-evident cutoff ONCE.
    const url2 = await endpoint();
    server = await startCentralMcpServer({
      root: f.root, runtimeBase: f.runtimeBase,
      env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: url2 },
      runExecutor: request => ({ workspace: request.workspace })
    });
    const cutoff = readLegacyClaimCutoff(f.root);
    assert.ok(cutoff, "upgrade central boot must capture legacy cutoff");
    assert.equal(cutoff.lineCount, 1);

    holderCh = connect(f, url2, "claude", f.targetWs, "e2e-legacy-holder-conv");
    assert.ok(!(await holderCh.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } })).error);
    const holderRe = await waitReady(holderCh);
    assert.equal(holderRe.instance, holder.instance);

    swarmCh = connect(f, url2, "claude", f.swarmWs, "e2e-legacy-swarm-conv");
    assert.ok(!(await swarmCh.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } })).error);
    const swarm = await waitReady(swarmCh);
    grantControl(f.root, swarm.instance, workspaceId);

    // Wait for live presence of holder
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (listPresence(f.root, { sweep: false }).some(s => s.instance === holder.instance)) break;
      await delay(100);
    }

    // Legacy seat still elects with piloting-only scope!
    const view = parseToolResult(await holderCh.call("tools/call", {
      name: "h2a_conductor", arguments: { workspacePath: f.targetWs }
    }));
    assert.equal(view.conductor, holder.instance, JSON.stringify(view));
    assert.equal(view.claimedBy, null);
    assert.equal(view.assurance, "legacy-claim");
    assert.equal(view.providerVerified, false);

    const lc = conductorLaunchCheck({
      root: f.root, workspaceId,
      runTrackActivity: () => ({ pending: 1, stalled: [{ id: "s1", title: "stalled" }] })
    });
    assert.equal(lc.conductor, holder.instance);
    assert.equal(lc.conductorLive, true);

    // New unverified claim over central stays refused; h2a_trust stays refused.
    const deniedClaim = parseToolResult(await holderCh.call("tools/call", {
      name: "h2a_conductor_claim", arguments: { instance: holder.instance, workspacePath: f.targetWs }
    }));
    assert.equal(deniedClaim.error, "attachment-provider-unverified");
    const trustRes = parseToolResult(await holderCh.call("tools/call", {
      name: "h2a_trust", arguments: { action: "list" }
    }));
    assert.match(JSON.stringify(trustRes), /trust-not-conductor|legacy-claim/);

    // Swarm replaces legacy seat with an operator grant; revoking clears it (no resurrection).
    const granted = parseToolResult(await swarmCh.call("tools/call", {
      name: "h2a_conductor_grant",
      arguments: { instance: holder.instance, workspacePath: f.targetWs, reason: "replace legacy seat with grant" }
    }));
    assert.equal(granted.granted, true, JSON.stringify(granted));
    const afterGrant = parseToolResult(await holderCh.call("tools/call", {
      name: "h2a_conductor", arguments: { workspacePath: f.targetWs }
    }));
    assert.equal(afterGrant.assurance, "operator-grant");
    assert.equal(afterGrant.providerVerified, false);
    assert.equal(afterGrant.claimedBy, null);

    const revoked = parseToolResult(await swarmCh.call("tools/call", {
      name: "h2a_conductor_revoke",
      arguments: { grantId: granted.grantId, workspacePath: f.targetWs, reason: "end replaced grant" }
    }));
    assert.equal(revoked.revoked, true, JSON.stringify(revoked));
    const afterRevoke = parseToolResult(await holderCh.call("tools/call", {
      name: "h2a_conductor", arguments: { workspacePath: f.targetWs }
    }));
    assert.equal(afterRevoke.conductor, null);
  } finally {
    await holderCh?.close().catch(() => {});
    await swarmCh?.close().catch(() => {});
    if (server) {
      await centralOperator("stop", { runtimeBase: f.runtimeBase }).catch(() => {});
      await server.stop?.().catch(() => {});
    }
    f.cleanup();
  }
});

test("E2E central restart: the same attachment returns under a new sessionId and keeps its operator grant", { timeout: 120_000 }, async () => {
  const f = fixture();
  let server, grantorCh, granteeCh;
  const start = url => startCentralMcpServer({
    root: f.root, runtimeBase: f.runtimeBase, env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: url },
    runExecutor: request => ({ workspace: request.workspace })
  });
  const hello = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-client", version: "1.0.0" } };
  const rowOf = instance => listPresence(f.root, { sweep: false }).find(s => s.instance === instance);
  try {
    const url = await endpoint();
    server = await start(url);
    grantorCh = connect(f, url, "claude", f.swarmWs, "restart-grantor-conv");
    granteeCh = connect(f, url, "claude", f.targetWs, "restart-grantee-conv");
    for (const channel of [grantorCh, granteeCh]) assert.ok(!(await channel.call("initialize", hello)).error);
    const grantor = await waitReady(grantorCh), grantee = await waitReady(granteeCh);
    grantControl(f.root, grantor.instance, durableWorkspaceId(f.targetWs));
    const granted = parseToolResult(await grantorCh.call("tools/call", {
      name: "h2a_conductor_grant", arguments: { instance: grantee.instance, workspacePath: f.targetWs, reason: "restart survival" }
    }));
    assert.equal(granted.granted, true, JSON.stringify(granted));
    const before = rowOf(grantee.instance);
    const journal = join(f.root, "governance", "conductor-claims.jsonl"), bytes = readFileSync(journal, "utf8");

    await centralOperator("stop", { runtimeBase: f.runtimeBase });
    await server.stop?.();
    server = await start(url);

    let after;
    const end = Date.now() + 45_000;
    while (Date.now() < end && !(after && after.sessionId !== before.sessionId)) {
      await granteeCh.call("tools/call", { name: "h2a_identity_status", arguments: {} }).catch(() => {});
      after = rowOf(grantee.instance);
      await delay(100);
    }
    assert.ok(after && after.sessionId !== before.sessionId, "the restarted central must mint a new sessionId");
    assert.equal(after.attachmentId, before.attachmentId, "the shim keeps its attachmentId across generations");
    const seat = parseToolResult(await granteeCh.call("tools/call", { name: "h2a_conductor", arguments: { workspacePath: f.targetWs } }));
    assert.equal(seat.conductor, grantee.instance, JSON.stringify(seat));
    assert.equal(seat.grantId, granted.grantId);
    assert.equal(readFileSync(journal, "utf8"), bytes, "re-attachment never writes the seat journal");
  } finally {
    await grantorCh?.close().catch(() => {});
    await granteeCh?.close().catch(() => {});
    if (server) {
      await centralOperator("stop", { runtimeBase: f.runtimeBase }).catch(() => {});
      await server.stop?.().catch(() => {});
    }
    f.cleanup();
  }
});

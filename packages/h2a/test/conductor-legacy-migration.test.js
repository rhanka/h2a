import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import test from "node:test";

import {
  conductorFor,
  conductorLaunchCheck,
  createLocalStore,
  createMcpServer,
  writePresence
} from "../dist/index.js";
import { captureLegacyClaimCutoff, LEGACY_CLAIM_ASSURANCE, LEGACY_CLAIM_CUTOFF_FILE, readLegacyClaimCutoff } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/index";
import { handleConductorClaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";
import { switchAgent } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/agent-switch";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readProcessFrame } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { operatorKeyId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/operator-grant";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { centralOperator } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator";
import { verifyConductorRoleProofSync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/trust/role-proof";
import { qualificationRoot } from "./helpers/qual-env.js";
import { fixtureCommit } from "./helpers/claim-history.js";

const FRAME = readProcessFrame();
const MACHINE = FRAME.machineId ?? "0123456789abcdef0123456789abcdef";
const BOOT = FRAME.bootId ?? "0f0e0d0c-0b0a-4908-8706-050403020100";
const hex = (ch, n = 64) => ch.repeat(n);

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { publicKeyPem, privateKeyPem, keyId: operatorKeyId(publicKeyPem) };
}

function proof(pid, startTime, host = "claude") {
  return {
    host, sessionClass: "human", origin: [],
    attachmentId: hex("a"), attemptId: hex("b"), launchId: hex("c"),
    agentProcessIdentity: {
      machineId: MACHINE, bootId: BOOT,
      pidNamespace: FRAME.pidNamespace ?? "4026531836", nsNet: FRAME.nsNet ?? "4026531992",
      pid, startTime
    }
  };
}

function fixture(t) {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, "legacy-mig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store");
  const runtimeBase = join(dir, "runtime");
  const mainRepo = join(dir, "main");
  mkdirSync(runtimeBase, { mode: 0o700 });
  mkdirSync(join(dir, "home"), { mode: 0o700 });
  mkdirSync(join(dir, "config"), { mode: 0o700 });
  execFileSync("git", ["init", "-q", mainRepo], { cwd: dir });
  fixtureCommit(mainRepo);

  const workspaceId = durableWorkspaceId(mainRepo);
  const gitCommonDir = join(mainRepo, ".git");
  const store = createLocalStore({ root });
  const govDir = join(root, "governance");
  const file = join(govDir, "conductor-claims.jsonl");
  const cutoffFile = join(govDir, LEGACY_CLAIM_CUTOFF_FILE);
  const startTime = observeProcess(process.pid).startTime;
  const nowIso = new Date().toISOString();

  const swarm = { instance: "claude:swarm:111111111111", agentUuid: "11111111-1111-4111-8111-111111111111", ...keypair(), sessionId: "sess:swarm-1", attachmentId: "att-swarm-1" };
  const legacyHolder = { instance: "claude:pine:222222222222", agentUuid: "22222222-2222-4222-8222-222222222222", ...keypair(), sessionId: "sess:pine-1", attachmentId: "att-pine-1" };
  const rival = { instance: "muse:oak:333333333333", agentUuid: "33333333-3333-4333-8333-333333333333", ...keypair(), sessionId: "sess:oak-1", attachmentId: "att-oak-1" };

  for (const [who, roles] of [[swarm, ["CONTROL"]], [legacyHolder, ["AGENTS"]], [rival, ["AGENTS"]]]) {
    store.registerInstance({
      id: who.instance, instance: who.instance, agentUuid: who.agentUuid,
      roles, scopes: [workspaceId], capabilities: [], endpoints: [],
      publicKeys: [who.publicKeyPem], acceptedPolicies: [], createdAt: nowIso
    });
  }

  const env = {
    PATH: process.env.PATH, LANG: "C.UTF-8",
    HOME: join(dir, "home"), XDG_RUNTIME_DIR: runtimeBase,
    XDG_CONFIG_HOME: join(dir, "config"), XDG_STATE_HOME: join(dir, "state-home"),
    XDG_DATA_HOME: join(dir, "data"), XDG_CACHE_HOME: join(dir, "cache"),
    H2A_ROOT: root, H2A_MCP_CENTRAL: "1",
    H2A_SESSION_CLASS: "human"
  };

  function seedRaw(row) {
    mkdirSync(govDir, { recursive: true, mode: 0o700 });
    const prev = (() => { try { return readFileSync(file, "utf8"); } catch { return ""; } })();
    writeFileSync(file, prev + JSON.stringify(row) + "\n");
  }

  function revision() {
    const prev = (() => { try { return readFileSync(file); } catch { return Buffer.alloc(0); } })();
    return createHash("sha256").update(prev).digest("hex");
  }

  function rc8Claim(who, at = "2026-12-20T13:00:00.000Z") {
    seedRaw({ type: "claim", workspaceId, instance: who.instance, at, gitCommonDir });
  }

  function rc8Release(who, at = "2026-12-20T13:05:00.000Z") {
    seedRaw({ type: "release", workspaceId, instance: who.instance, at, gitCommonDir });
  }

  function v1UnverifiedClaim(who, at) {
    seedRaw({
      version: 1, revision: revision(), decisionId: randomUUID(),
      type: "claim", workspaceId, gitCommonDir, instance: who.instance,
      at, sessionId: who.sessionId
    });
  }

  function v1VerifiedClaim(who, at) {
    seedRaw({
      version: 1, providerEvidence: proof(process.pid, startTime, who.instance.split(":")[0]),
      decisionId: randomUUID(), revision: revision(),
      type: "claim", workspaceId, gitCommonDir, instance: who.instance,
      at, sessionId: who.sessionId
    });
  }

  function livePresence(who, overrides = {}) {
    const ts = overrides.heartbeatAt ?? new Date().toISOString();
    const transport = Object.hasOwn(overrides, "providerTransport") ? overrides.providerTransport : "central";
    writePresence(root, {
      instance: who.instance,
      host: who.instance.split(":")[0],
      sessionId: overrides.sessionId ?? who.sessionId,
      ...(who.attachmentId ? { attachmentId: who.attachmentId } : {}),
      state: "live",
      startedAt: ts,
      heartbeatAt: ts,
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      pid: overrides.pid ?? process.pid,
      startTime: overrides.startTime ?? startTime,
      bootId: BOOT,
      ...(transport !== undefined ? { providerTransport: transport } : {}),
      ...(overrides.providerEvidence !== undefined ? { providerEvidence: overrides.providerEvidence } : {}),
      workspace: { id: workspaceId, path: mainRepo, host: who.instance.split(":")[0], label: "fixture" }
    });
  }

  function mcpAs(who, extraEnv = {}) {
    return createMcpServer({
      root, store, workspaceRoot: mainRepo, transport: "central",
      sendContext: { instance: who.instance, privateKeyPem: who.privateKeyPem },
      focusEnv: { ...env, ...extraEnv }
    });
  }

  function elect(opts = {}) {
    return conductorFor({ root, workspaceId, workspacePath: mainRepo, gitCommonDir, ...opts });
  }

  return {
    dir, root, runtimeBase, mainRepo, workspaceId, gitCommonDir, store, govDir, file, cutoffFile, env,
    swarm, legacyHolder, rival, startTime,
    seedRaw, revision, rc8Claim, rc8Release, v1UnverifiedClaim, v1VerifiedClaim, livePresence, mcpAs, elect
  };
}

async function freeEndpoint() {
  const srv = createServer().listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = srv.address().port;
  await new Promise(resolve => srv.close(resolve));
  return `http://127.0.0.1:${port}/mcp`;
}

test("upgrade: rc.8 unversioned claim elects as legacy-claim after new central boots, piloting only", { timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
  f.livePresence(f.legacyHolder, { providerTransport: "central" });

  // Before cutoff capture: rc.12 behavior refuses central-attached unverified claim.
  const preCutoffRevision = f.revision();
  const beforeUpgrade = f.elect();
  assert.equal(beforeUpgrade.conductor, null);
  assert.equal(beforeUpgrade.reason, "attachment-provider-unverified");

  // First boot of upgraded central captures the tamper-evident cutoff ONCE.
  const url = await freeEndpoint();
  let server;
  try {
    server = await startCentralMcpServer({
      root: f.root, runtimeBase: f.runtimeBase,
      env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: url },
      runExecutor: req => ({ workspace: req.workspace })
    });
    const cutoff = readLegacyClaimCutoff(f.root);
    assert.ok(cutoff, "cutoff file must be created at first boot of upgraded central");
    assert.equal(cutoff.version, 1);
    assert.equal(cutoff.lineCount, 1);
    assert.equal(cutoff.revision, preCutoffRevision);

    // Seat keeps electing with assurance 'legacy-claim', providerVerified false, claimedBy null.
    const elected = f.elect();
    assert.equal(elected.conductor, f.legacyHolder.instance);
    assert.equal(elected.claimedBy, null);
    assert.equal(elected.assurance, LEGACY_CLAIM_ASSURANCE);
    assert.equal(elected.providerVerified, false);

    // Piloting works: launch-check sees conductorLive=true.
    const lc = conductorLaunchCheck({
      root: f.root, workspaceId: f.workspaceId,
      runTrackActivity: () => ({ pending: 1, stalled: [{ id: "s1", title: "stalled" }] })
    });
    assert.equal(lc.conductor, f.legacyHolder.instance);
    assert.equal(lc.conductorLive, true);

    // Security: h2a_trust MUST refuse legacy-claim seat.
    const trust = verifyConductorRoleProofSync({
      root: f.root, instance: f.legacyHolder.instance, channel: "mcp",
      sessionId: f.legacyHolder.sessionId, bootId: BOOT, machineId: MACHINE,
      env: f.env
    });
    assert.equal(trust.ok, false);
    assert.equal(trust.code, "trust-not-conductor");

    // Security: agent-switch over central MUST refuse legacy-claim seat.
    f.livePresence(f.rival, { providerTransport: "central" });
    const sw = await switchAgent(
      { agent: f.legacyHolder.instance, to: f.rival.instance },
      f.root,
      { store: f.store, owns: s => s.instance === f.legacyHolder.instance, alive: () => true, key: () => f.legacyHolder.privateKeyPem },
      f.env
    );
    assert.ok(sw.exit !== 0, `agent-switch must refuse legacy-claim: ${JSON.stringify(sw)}`);
    assert.match(String(sw.error), /No incumbent proof/);

    // Re-running captureLegacyClaimCutoff is write-once (does not overwrite).
    const cutoffAgain = captureLegacyClaimCutoff(f.root);
    assert.deepEqual(cutoffAgain, cutoff);
  } finally {
    if (server) {
      await centralOperator("stop", { runtimeBase: f.runtimeBase }).catch(() => {});
      await server.stop?.().catch(() => {});
    }
  }
});

test("legacy-claim: pre-cutoff mixed journal (rc.12 v1 -> rollback rc.8 unversioned -> upgrade) elects", (t) => {
  const f = fixture(t);
  f.v1VerifiedClaim(f.rival, "2026-12-20T12:00:00.000Z");
  f.seedRaw({
    version: 1, revision: f.revision(), decisionId: randomUUID(),
    type: "release", workspaceId: f.workspaceId, gitCommonDir: f.gitCommonDir,
    instance: f.rival.instance, at: "2026-12-20T12:30:00.000Z",
    sessionId: f.rival.sessionId, receiver: f.rival.instance, switchId: `reconcile-${randomUUID()}`
  });
  f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
  f.livePresence(f.legacyHolder, { providerTransport: "central" });

  const cutoff = captureLegacyClaimCutoff(f.root);
  assert.equal(cutoff.lineCount, 3);
  const elected = f.elect();
  assert.equal(elected.conductor, f.legacyHolder.instance);
  assert.equal(elected.claimedBy, null);
  assert.equal(elected.assurance, "legacy-claim");
  assert.equal(elected.providerVerified, false);
});

test("legacy-claim: even with providerTransport undefined, pre-cutoff unverified claim is downgraded (no claimedBy)", (t) => {
  const f = fixture(t);
  f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
  f.livePresence(f.legacyHolder, { providerTransport: undefined });

  captureLegacyClaimCutoff(f.root);
  const elected = f.elect();
  assert.equal(elected.conductor, f.legacyHolder.instance);
  assert.equal(elected.claimedBy, null);
  assert.equal(elected.assurance, "legacy-claim");
  assert.equal(elected.providerVerified, false);
});

test("post-cutoff unverified claims are refused (unversioned, v1 without proof, fresh store)", (t) => {
  // (a) Post-cutoff unversioned claim appended after cutoff -> journal rejected
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    captureLegacyClaimCutoff(f.root);
    f.rc8Claim(f.rival, "2026-12-20T14:00:00.000Z");
    f.livePresence(f.rival, { providerTransport: "central" });
    const elected = f.elect();
    assert.equal(elected.conductor, null);
    assert.equal(elected.reason, "claim-journal-reconciliation-required");
  }
  // (b) Post-cutoff v1 claim WITHOUT providerEvidence -> refused (central AND undefined transport)
  {
    const f = fixture(t);
    const cutoff = captureLegacyClaimCutoff(f.root);
    assert.equal(cutoff.lineCount, 0);
    f.v1UnverifiedClaim(f.rival, "2026-12-20T14:00:00.000Z");
    f.livePresence(f.rival, { providerTransport: "central" });
    assert.equal(f.elect().conductor, null);
    assert.equal(f.elect().reason, "attachment-provider-unverified");
    f.livePresence(f.rival, { providerTransport: undefined });
    assert.equal(f.elect().conductor, null);
    assert.equal(f.elect().reason, "attachment-provider-unverified");
  }
  // (c) Fresh store with cutoff lineCount=0 rejects later unversioned claim
  {
    const f = fixture(t);
    captureLegacyClaimCutoff(f.root);
    f.rc8Claim(f.rival, "2026-12-20T14:00:00.000Z");
    f.livePresence(f.rival, { providerTransport: "central" });
    assert.equal(f.elect().conductor, null);
    assert.equal(f.elect().reason, "claim-journal-reconciliation-required");
  }
});

test("cutoff tamper-evidence: forged cutoff, symlink, modified pre-cutoff line, truncation, or missing cutoff with grant fail closed", (t) => {
  // Tampered cutoff digest/position
  {
    const f = fixture(t);
    captureLegacyClaimCutoff(f.root);
    f.rc8Claim(f.rival, "2026-12-20T14:00:00.000Z");
    const raw = readFileSync(f.file);
    const rev = createHash("sha256").update(raw).digest("hex");
    const forged = { version: 1, lineCount: 1, byteLength: raw.byteLength, revision: rev, capturedAt: new Date().toISOString(), digest: hex("0") };
    writeFileSync(f.cutoffFile, JSON.stringify(forged) + "\n");
    assert.equal(f.elect().reason, "claim-journal-reconciliation-required");
  }
  // Symlinked cutoff
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    captureLegacyClaimCutoff(f.root);
    const alt = join(f.dir, "real-cutoff.json");
    writeFileSync(alt, readFileSync(f.cutoffFile));
    unlinkSync(f.cutoffFile);
    symlinkSync(alt, f.cutoffFile);
    assert.equal(f.elect().reason, "claim-journal-reconciliation-required");
  }
  // Modified byte in pre-cutoff journal line
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    captureLegacyClaimCutoff(f.root);
    const content = readFileSync(f.file, "utf8").replace("13:00:00", "13:00:01");
    writeFileSync(f.file, content);
    assert.equal(f.elect().reason, "claim-journal-reconciliation-required");
  }
  // Truncated journal below cutoff byteLength
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    captureLegacyClaimCutoff(f.root);
    writeFileSync(f.file, "");
    assert.equal(f.elect().reason, "claim-journal-reconciliation-required");
  }
  // Deleting cutoff after a grant exists refuses re-capture
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.livePresence(f.legacyHolder);
    captureLegacyClaimCutoff(f.root);
    const swarmMcp = f.mcpAs(f.swarm);
    const granted = swarmMcp.callTool("h2a_conductor_grant", {
      instance: f.legacyHolder.instance, workspacePath: f.mainRepo, reason: "replace legacy"
    });
    assert.equal(granted.granted, true, JSON.stringify(granted));
    unlinkSync(f.cutoffFile);
    assert.throws(() => captureLegacyClaimCutoff(f.root), /claim-journal-reconciliation-required/);
  }
});

test("legacy-claim lifecycle: ends on release, holder death, operator grant (no resurrection on revoke), or holder verified claim", (t) => {
  // (a) Released
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.rc8Release(f.legacyHolder, "2026-12-20T13:05:00.000Z");
    f.livePresence(f.legacyHolder);
    captureLegacyClaimCutoff(f.root);
    const elected = f.elect();
    assert.equal(elected.conductor, null);
    assert.equal(elected.claimedBy, null);
  }
  // (b) Holder dies
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.livePresence(f.legacyHolder, { pid: 999999999, startTime: 1 });
    captureLegacyClaimCutoff(f.root);
    const elected = f.elect();
    assert.equal(elected.conductor, null);
    assert.equal(elected.claimedBy, null);
    assert.equal(elected.reason, "claim-dormant");
  }
  // (c) Swarm replaces with operator grant; revoking grant does NOT resurrect legacy claim
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.livePresence(f.legacyHolder);
    f.livePresence(f.rival);
    captureLegacyClaimCutoff(f.root);
    assert.equal(f.elect().assurance, "legacy-claim");

    const swarmMcp = f.mcpAs(f.swarm);
    const granted = swarmMcp.callTool("h2a_conductor_grant", {
      instance: f.rival.instance, workspacePath: f.mainRepo, reason: "replace legacy with grant"
    });
    assert.equal(granted.granted, true, JSON.stringify(granted));
    const afterGrant = f.elect();
    assert.equal(afterGrant.conductor, f.rival.instance);
    assert.equal(afterGrant.claimedBy, null);
    assert.equal(afterGrant.assurance, "operator-grant");
    assert.equal(afterGrant.providerVerified, false);

    const revoked = swarmMcp.callTool("h2a_conductor_revoke", {
      grantId: granted.grantId, workspacePath: f.mainRepo, reason: "end grant"
    });
    assert.equal(revoked.revoked, true, JSON.stringify(revoked));
    const afterRevoke = f.elect();
    assert.equal(afterRevoke.conductor, null, "legacy claim must NOT resurrect after grant replacement is revoked");
    assert.equal(afterRevoke.claimedBy, null);
  }
  // (d) Holder upgrades its own legacy claim with a verified direct-stdio claim; rival blocked; central blocked
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    const ev = proof(process.pid, f.startTime, "claude");
    f.livePresence(f.legacyHolder, { providerTransport: "stdio", providerEvidence: ev });
    f.livePresence(f.rival, { providerTransport: "stdio", providerEvidence: proof(process.pid, f.startTime, "muse") });
    captureLegacyClaimCutoff(f.root);
    assert.equal(f.elect().assurance, "legacy-claim");

    // Rival cannot steal legacy seat
    const rivalClaim = handleConductorClaim(f.root, { instance: f.rival.instance, workspacePath: f.mainRepo }, {
      identity: { state: "identity_ready", instance: f.rival.instance, sessionId: f.rival.sessionId },
      env: { ...f.env, H2A_SESSION_CLASS: "human" },
      provider: s => s.providerEvidence
    });
    assert.equal(rivalClaim.error, "conductor-claim-conflict");

    // Holder CAN upgrade its own legacy seat with verified stdio claim
    const upgraded = handleConductorClaim(f.root, { instance: f.legacyHolder.instance, workspacePath: f.mainRepo }, {
      identity: { state: "identity_ready", instance: f.legacyHolder.instance, sessionId: f.legacyHolder.sessionId },
      env: { ...f.env, H2A_SESSION_CLASS: "human" },
      provider: s => s.providerEvidence
    });
    assert.equal(upgraded.conductor, f.legacyHolder.instance, JSON.stringify(upgraded));
    assert.equal(upgraded.claimedBy, f.legacyHolder.instance);
    assert.equal(upgraded.assurance, undefined);
    assert.equal(upgraded.providerVerified, undefined);

    // Verified standing claim STILL cannot be replaced by an operator grant
    const swarmMcp = f.mcpAs(f.swarm);
    const blockedGrant = swarmMcp.callTool("h2a_conductor_grant", {
      instance: f.rival.instance, workspacePath: f.mainRepo, reason: "must fail over verified"
    });
    assert.match(String(blockedGrant.error), /conductor-claim-conflict/);
  }
});

test("B1 regression: deleting conductor-legacy-cutoff.json before any grant fails closed", (t) => {
  // Probe 1 (Helium) / B1 (Mistral): post-upgrade unversioned claim + delete cutoff + restart
  {
    const f = fixture(t);
    captureLegacyClaimCutoff(f.root);
    f.rc8Claim(f.rival, "2026-12-20T14:00:00.000Z");
    f.livePresence(f.rival, { providerTransport: "central" });
    assert.equal(f.elect().conductor, null);
    assert.equal(f.elect().reason, "claim-journal-reconciliation-required");

    unlinkSync(f.cutoffFile);
    assert.throws(() => captureLegacyClaimCutoff(f.root), /claim-journal-reconciliation-required/);
    const after = f.elect();
    assert.equal(after.conductor, null);
    assert.equal(after.reason, "claim-journal-reconciliation-required");
  }
  // Probe 2 (Helium): post-upgrade v1 unverified claim + delete cutoff + restart
  {
    const f = fixture(t);
    captureLegacyClaimCutoff(f.root);
    f.v1UnverifiedClaim(f.rival, "2026-12-20T14:00:00.000Z");
    f.livePresence(f.rival, { providerTransport: "central" });
    assert.equal(f.elect().conductor, null);
    assert.equal(f.elect().reason, "attachment-provider-unverified");

    unlinkSync(f.cutoffFile);
    assert.throws(() => captureLegacyClaimCutoff(f.root), /claim-journal-reconciliation-required/);
    const after = f.elect();
    assert.equal(after.conductor, null);
    assert.equal(after.reason, "claim-journal-reconciliation-required");
  }
  // Probe 3 (Helium): delete cutoff WITHOUT restart when providerTransport is undefined
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.livePresence(f.legacyHolder, { providerTransport: undefined });
    captureLegacyClaimCutoff(f.root);
    const before = f.elect();
    assert.equal(before.assurance, "legacy-claim");
    assert.equal(before.claimedBy, null);

    unlinkSync(f.cutoffFile);
    const after = f.elect();
    assert.equal(after.conductor, null, `must fail closed after cutoff deletion: ${JSON.stringify(after)}`);
    assert.equal(after.claimedBy, null);
    assert.ok(
      after.reason === "claim-journal-reconciliation-required" || after.reason === "attachment-provider-unverified",
      `unexpected reason: ${after.reason}`
    );
  }
  // Rollback-and-forward: upgrade -> rollback appends rc.8 claim & deletes cutoff -> roll forward
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    captureLegacyClaimCutoff(f.root);
    unlinkSync(f.cutoffFile);
    f.rc8Claim(f.rival, "2026-12-20T14:00:00.000Z");
    f.livePresence(f.rival, { providerTransport: "central" });
    assert.throws(() => captureLegacyClaimCutoff(f.root), /claim-journal-reconciliation-required/);
    assert.equal(f.elect().conductor, null);
  }
  // Truncating the cutoff marker row while keeping conductor-legacy-cutoff.json fails closed
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    const preRaw = readFileSync(f.file);
    captureLegacyClaimCutoff(f.root);
    f.livePresence(f.legacyHolder, { providerTransport: "central" });
    assert.equal(f.elect().assurance, "legacy-claim");
    writeFileSync(f.file, preRaw);
    assert.equal(f.elect().conductor, null);
    assert.equal(f.elect().reason, "claim-journal-reconciliation-required");
  }
  // Editing conductor-legacy-cutoff.json with a recomputed SHA-256 digest fails closed (marker cross-anchor)
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    captureLegacyClaimCutoff(f.root);
    const cutoff = JSON.parse(readFileSync(f.cutoffFile, "utf8").trim());
    const forgedFields = {
      version: 1,
      lineCount: cutoff.lineCount,
      byteLength: cutoff.byteLength,
      revision: cutoff.revision,
      capturedAt: new Date(Date.parse(cutoff.capturedAt) + 1000).toISOString()
    };
    const forgedDigest = createHash("sha256").update(JSON.stringify(forgedFields)).digest("hex");
    writeFileSync(f.cutoffFile, JSON.stringify({ ...forgedFields, digest: forgedDigest }) + "\n");
    assert.equal(f.elect().conductor, null);
    assert.equal(f.elect().reason, "claim-journal-reconciliation-required");
  }
});

test("B2 & M5 regression: superseded legacy claim never deadlocks later verified direct-stdio claim after grant revoke or expiry", async (t) => {
  // Probe 8 (Helium): single legacy claim -> grant -> revoke -> rival (oak) verified stdio claim succeeds
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.livePresence(f.legacyHolder, { providerTransport: "central" });
    f.livePresence(f.rival, { providerTransport: "central" });
    captureLegacyClaimCutoff(f.root);
    assert.equal(f.elect().assurance, "legacy-claim");

    const swarmMcp = f.mcpAs(f.swarm);
    const granted = swarmMcp.callTool("h2a_conductor_grant", {
      instance: f.rival.instance, workspacePath: f.mainRepo, reason: "supersede legacy"
    });
    assert.equal(granted.granted, true, JSON.stringify(granted));
    await new Promise(r => setTimeout(r, 5));
    const revoked = swarmMcp.callTool("h2a_conductor_revoke", {
      grantId: granted.grantId, workspacePath: f.mainRepo, reason: "revoke superseding grant"
    });
    assert.equal(revoked.revoked, true, JSON.stringify(revoked));

    const afterRev = f.elect();
    assert.equal(afterRev.conductor, null);
    assert.equal(afterRev.standing.length, 0, `superseded legacy claim must not remain standing: ${JSON.stringify(afterRev.standing)}`);

    // Rival upgrades via verified direct stdio
    f.livePresence(f.rival, { providerTransport: "stdio", providerEvidence: proof(process.pid, f.startTime, "muse") });
    const rivalClaim = handleConductorClaim(f.root, { instance: f.rival.instance, workspacePath: f.mainRepo }, {
      identity: { state: "identity_ready", instance: f.rival.instance, sessionId: f.rival.sessionId },
      env: { ...f.env, H2A_SESSION_CLASS: "human" },
      provider: s => s.providerEvidence
    });
    assert.equal(rivalClaim.conductor, f.rival.instance, JSON.stringify(rivalClaim));
    assert.equal(rivalClaim.claimedBy, f.rival.instance);
  }
  // Former legacy holder (pine) can also land a verified direct-stdio claim after revoke
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.livePresence(f.legacyHolder, { providerTransport: "central" });
    f.livePresence(f.rival, { providerTransport: "central" });
    captureLegacyClaimCutoff(f.root);

    const swarmMcp = f.mcpAs(f.swarm);
    const granted = swarmMcp.callTool("h2a_conductor_grant", {
      instance: f.rival.instance, workspacePath: f.mainRepo, reason: "supersede legacy"
    });
    assert.equal(granted.granted, true, JSON.stringify(granted));
    await new Promise(r => setTimeout(r, 5));
    const revoked = swarmMcp.callTool("h2a_conductor_revoke", {
      grantId: granted.grantId, workspacePath: f.mainRepo, reason: "revoke superseding grant"
    });
    assert.equal(revoked.revoked, true, JSON.stringify(revoked));

    f.livePresence(f.legacyHolder, { providerTransport: "stdio", providerEvidence: proof(process.pid, f.startTime, "claude") });
    const pineClaim = handleConductorClaim(f.root, { instance: f.legacyHolder.instance, workspacePath: f.mainRepo }, {
      identity: { state: "identity_ready", instance: f.legacyHolder.instance, sessionId: f.legacyHolder.sessionId },
      env: { ...f.env, H2A_SESSION_CLASS: "human" },
      provider: s => s.providerEvidence
    });
    assert.equal(pineClaim.conductor, f.legacyHolder.instance, JSON.stringify(pineClaim));
    assert.equal(pineClaim.claimedBy, f.legacyHolder.instance);
  }
  // Expiry variant: superseded legacy claim after grant expires does not block verified claim
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.livePresence(f.legacyHolder, { providerTransport: "central" });
    f.livePresence(f.rival, { providerTransport: "central" });
    captureLegacyClaimCutoff(f.root);

    const swarmMcp = f.mcpAs(f.swarm);
    const granted = swarmMcp.callTool("h2a_conductor_grant", {
      instance: f.rival.instance, workspacePath: f.mainRepo, ttlMs: 1000, reason: "short superseding grant"
    });
    assert.equal(granted.granted, true, JSON.stringify(granted));
    const afterExpiry = f.elect({ now: Date.parse(granted.expiresAt) + 1000 });
    assert.equal(afterExpiry.conductor, null);
    assert.equal(afterExpiry.standing.length, 0);
  }
  // M5: two pre-cutoff legacy claims superseded by a grant do not deadlock after revoke
  {
    const f = fixture(t);
    f.rc8Claim(f.legacyHolder, "2026-12-20T13:00:00.000Z");
    f.rc8Claim(f.rival, "2026-12-20T13:01:00.000Z");
    f.livePresence(f.legacyHolder, { providerTransport: "central" });
    f.livePresence(f.rival, { providerTransport: "central" });
    captureLegacyClaimCutoff(f.root);

    const swarmMcp = f.mcpAs(f.swarm);
    const granted = swarmMcp.callTool("h2a_conductor_grant", {
      instance: f.rival.instance, workspacePath: f.mainRepo, reason: "supersede multi legacy"
    });
    assert.equal(granted.granted, true, JSON.stringify(granted));
    await new Promise(r => setTimeout(r, 5));
    const revoked = swarmMcp.callTool("h2a_conductor_revoke", {
      grantId: granted.grantId, workspacePath: f.mainRepo, reason: "revoke multi legacy grant"
    });
    assert.equal(revoked.revoked, true, JSON.stringify(revoked));

    const afterRev = f.elect();
    assert.equal(afterRev.conductor, null);
    assert.equal(afterRev.reason, undefined);
    assert.equal(afterRev.standing.length, 0);

    f.livePresence(f.rival, { providerTransport: "stdio", providerEvidence: proof(process.pid, f.startTime, "muse") });
    const rivalClaim = handleConductorClaim(f.root, { instance: f.rival.instance, workspacePath: f.mainRepo }, {
      identity: { state: "identity_ready", instance: f.rival.instance, sessionId: f.rival.sessionId },
      env: { ...f.env, H2A_SESSION_CLASS: "human" },
      provider: s => s.providerEvidence
    });
    assert.equal(rivalClaim.conductor, f.rival.instance, JSON.stringify(rivalClaim));
    assert.equal(rivalClaim.claimedBy, f.rival.instance);
  }
});

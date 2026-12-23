import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  conductorFor,
  conductorLaunchCheck,
  createLocalStore,
  createMcpServer,
  listConductorClaims,
  runCli,
  writePresence
} from "../dist/index.js";
import { foldActiveClaims } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/claims";
import { handleConductorClaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readProcessFrame } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { operatorKeyId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/operator-grant";
import { verifyConductorRoleProofSync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/trust/role-proof";
import { signCanonical } from "../dist/signature.js";
import { qualificationRoot } from "./helpers/qual-env.js";
import { fixtureCommit } from "./helpers/claim-history.js";

const FRAME = readProcessFrame();
const MACHINE = FRAME.machineId ?? "0123456789abcdef0123456789abcdef";
const BOOT = FRAME.bootId ?? "0f0e0d0c-0b0a-4908-8706-050403020100";
const hex = (ch, n = 64) => ch.repeat(n);
const DEFAULT_TTL_MS = 4 * 60 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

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
  const dir = mkdtempSync(join(qualificationRoot, "op-grant-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store");
  const mainRepo = join(dir, "main");
  const linkedWt = join(dir, "linked");
  const otherClone = join(dir, "other-clone");
  execFileSync("git", ["init", "-q", mainRepo], { cwd: dir });
  fixtureCommit(mainRepo);
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt", linkedWt], { cwd: mainRepo });
  execFileSync("git", ["clone", "-q", mainRepo, otherClone], { cwd: dir });

  const workspaceId = durableWorkspaceId(mainRepo);
  const gitCommonDir = join(mainRepo, ".git");
  const store = createLocalStore({ root });
  const file = join(root, "governance", "conductor-claims.jsonl");
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const startTime = observeProcess(process.pid).startTime;

  const grantor = { instance: "claude:swarm:111111111111", agentUuid: "11111111-1111-4111-8111-111111111111", ...keypair() };
  const grantee = { instance: "claude:pine:222222222222", agentUuid: "22222222-2222-4222-8222-222222222222", ...keypair(), sessionId: "sess:grantee-1", attachmentId: "att-grantee-1" };
  const other = { instance: "codex:oak:333333333333", agentUuid: "33333333-3333-4333-8333-333333333333", ...keypair(), sessionId: "sess:other-1", attachmentId: "att-other-1" };
  const rogue = { instance: "claude:rogue:444444444444", agentUuid: "44444444-4444-4444-8444-444444444444", ...keypair() };

  function register(who, roles = ["AGENTS"]) {
    store.registerInstance({
      id: who.instance, instance: who.instance, agentUuid: who.agentUuid,
      roles, scopes: [workspaceId], capabilities: [], endpoints: [],
      publicKeys: [who.publicKeyPem], acceptedPolicies: [], createdAt: nowIso
    });
  }
  register(grantor, ["CONTROL"]);
  register(grantee, ["AGENTS"]);
  register(other, ["AGENTS"]);

  function writeKeyFile(who) {
    const p = join(dir, `${who.instance.replace(/[:/]/g, "-")}.key.pem`);
    writeFileSync(p, who.privateKeyPem, { mode: 0o600 });
    chmodSync(p, 0o600);
    return p;
  }

  function livePresence(who, overrides = {}) {
    const ts = overrides.heartbeatAt ?? new Date().toISOString();
    writePresence(root, {
      instance: who.instance,
      sessionId: overrides.sessionId ?? who.sessionId,
      ...(Object.hasOwn(overrides, "attachmentId") ? (overrides.attachmentId !== undefined ? { attachmentId: overrides.attachmentId } : {}) : who.attachmentId ? { attachmentId: who.attachmentId } : {}),
      state: "live",
      startedAt: ts,
      heartbeatAt: ts,
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      pid: process.pid,
      startTime,
      bootId: BOOT,
      providerTransport: overrides.providerTransport ?? "central",
      ...(overrides.providerEvidence !== undefined ? { providerEvidence: overrides.providerEvidence } : {}),
      workspace: { id: overrides.workspaceId ?? workspaceId, path: overrides.workspacePath ?? mainRepo, host: who.instance.split(":")[0], label: "fixture" }
    });
  }

  function seedRow(row) {
    mkdirSync(join(root, "governance"), { recursive: true, mode: 0o700 });
    const existing = (() => { try { return readFileSync(file, "utf8"); } catch { return ""; } })();
    const revision = createHash("sha256").update(existing).digest("hex");
    const full = { version: 1, revision, ...row };
    writeFileSync(file, existing + JSON.stringify(full) + "\n");
    return full;
  }

  function seedSignedGrant(overrides = {}, signer = grantor) {
    const base = {
      decisionId: overrides.decisionId ?? randomUUID(),
      type: "grant",
      workspaceId: overrides.workspaceId ?? workspaceId,
      gitCommonDir: overrides.gitCommonDir ?? gitCommonDir,
      at: overrides.at ?? new Date(Date.now() - 1000).toISOString(),
      expiresAt: overrides.expiresAt ?? new Date(Date.now() + DEFAULT_TTL_MS).toISOString(),
      reason: overrides.reason ?? "owner delegated grant to swarm",
      grantor: overrides.grantor ?? { instance: signer.instance, keyId: signer.keyId },
      grantee: overrides.grantee ?? { instance: grantee.instance, agentUuid: grantee.agentUuid, keyId: grantee.keyId, sessionId: grantee.sessionId, attachmentId: grantee.attachmentId },
      assurance: "operator-grant"
    };
    const existing = (() => { try { return readFileSync(file, "utf8"); } catch { return ""; } })();
    const revision = createHash("sha256").update(existing).digest("hex");
    const unsigned = { version: 1, revision, ...base };
    const signature = overrides.signature ?? signCanonical(unsigned, { by: base.grantor.instance, privateKeyPem: signer.privateKeyPem });
    mkdirSync(join(root, "governance"), { recursive: true, mode: 0o700 });
    const full = { ...unsigned, signature };
    writeFileSync(file, existing + JSON.stringify(full) + "\n");
    return full;
  }

  function serverFor(who, transport = "central", env = { PATH: process.env.PATH, HOME: dir }) {
    return createMcpServer({
      root, store, transport, workspaceRoot: mainRepo, focusEnv: env,
      getSendContext: () => who ? { instance: who.instance, privateKeyPem: who.privateKeyPem } : undefined
    });
  }

  const elect = (opts = {}) => conductorFor({ root, workspaceId, workspacePath: mainRepo, gitCommonDir, ...opts });

  const cli = (subArgs, env = { PATH: process.env.PATH, HOME: dir }) => {
    let stdout = "", stderr = "";
    const rc = runCli(["conductor", ...subArgs, "--root", root],
      { stdout: { write: s => stdout += s }, stderr: { write: s => stderr += s }, cwd: () => mainRepo },
      { env });
    return { rc, stdout, stderr };
  };

  return { dir, root, store, mainRepo, linkedWt, otherClone, workspaceId, gitCommonDir, file, nowMs, startTime, grantor, grantee, other, rogue, register, writeKeyFile, livePresence, seedRow, seedSignedGrant, serverFor, elect, cli };
}

test("1. unsigned, wrong-key, tampered, unregistered grantor, and self-grant are refused (fail closed)", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);

  // Self-grant via MCP
  const selfServer = f.serverFor(f.grantee);
  const selfRes = await selfServer.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "self" });
  assert.ok(selfRes.error, "self-grant must be refused");
  assert.equal(f.elect().conductor, null);

  // Unregistered grantor via MCP
  const rogueServer = f.serverFor(f.rogue);
  const rogueRes = await rogueServer.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "rogue" });
  assert.ok(rogueRes.error, "unregistered grantor must be refused");

  // Missing signer via MCP
  const anonServer = f.serverFor(null);
  const anonRes = await anonServer.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "anon" });
  assert.ok(anonRes.error, "missing signer must be refused");

  // Tampered body in journal
  const row = f.seedSignedGrant();
  const tampered = readFileSync(f.file, "utf8").replace("owner delegated grant to swarm", "tampered reason");
  writeFileSync(f.file, tampered);
  const afterTamper = f.elect();
  assert.equal(afterTamper.conductor, null, "tampered grant must not elect");
  assert.ok(afterTamper.reason, "must report fail-closed reason");

  // Reset journal and test wrong signature
  rmSync(f.file, { force: true });
  const badSig = signCanonical({ fake: true }, { by: f.grantor.instance, privateKeyPem: f.other.privateKeyPem });
  f.seedSignedGrant({ signature: badSig });
  assert.equal(f.elect().conductor, null, "wrong-key signature must fail closed");
});

test("2. missing reason, missing/past/over-cap expiresAt refused; default 4h TTL; renewable by new grant", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const swarm = f.serverFor(f.grantor);

  // Missing reason
  const noReason = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "   " });
  assert.ok(noReason.error);

  // Past expiresAt
  const past = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "r", expiresAt: new Date(Date.now() - 60_000).toISOString() });
  assert.ok(past.error);

  // Over 24h cap via ttlMs
  const overCap = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "r", ttlMs: MAX_TTL_MS + 1000 });
  assert.ok(overCap.error);

  // Over 24h cap via expiresAt
  const overCapIso = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "r", expiresAt: new Date(Date.now() + MAX_TTL_MS + 60_000).toISOString() });
  assert.ok(overCapIso.error);

  // Default TTL is 4h
  const before = Date.now();
  const g1 = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "initial grant" });
  assert.equal(g1.granted, true, JSON.stringify(g1));
  const delta = Date.parse(g1.expiresAt) - before;
  assert.ok(delta >= DEFAULT_TTL_MS - 10_000 && delta <= DEFAULT_TTL_MS + 10_000, `expected ~4h TTL, got ${delta}ms`);

  // Renew by issuing a new grant for the same grantee (no conflict)
  await new Promise(r => setTimeout(r, 5));
  const g2 = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "renewed grant", ttlMs: 2 * 60 * 60 * 1000 });
  assert.equal(g2.granted, true, JSON.stringify(g2));
  assert.notEqual(g2.grantId, g1.grantId);
  const res = f.elect();
  assert.equal(res.conductor, f.grantee.instance);
  assert.equal(res.grantId, g2.grantId, "renewal supersedes previous grant for the same grantee");
});

test("3. CONTROL grantor allowed from background/child env with audit log; non-CONTROL (clean or background/child) refused naming markers", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const keyPath = f.writeKeyFile(f.grantor);
  const otherKeyPath = f.writeKeyFile(f.other);
  const auditFile = join(f.root, "governance", "operator-seat-grant-audit.jsonl");

  // CONTROL grantor with H2A_SESSION_CLASS=background and CHILD_MARKERS succeeds and records audit metadata
  for (const [env, expectedMarkers, expectedClass] of [
    [{ PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "background" }, ["H2A_SESSION_CLASS=background"], "background"],
    [{ PATH: process.env.PATH, HOME: f.dir, H2A_JOB_ID: "job-1" }, ["H2A_JOB_ID"], "unknown"],
    [{ PATH: process.env.PATH, HOME: f.dir, REMOTE_JOB_ID: "rjob-1" }, ["REMOTE_JOB_ID"], "unknown"],
    [{ PATH: process.env.PATH, HOME: f.dir, CLAUDE_CODE_CHILD_SESSION: "1" }, ["CLAUDE_CODE_CHILD_SESSION"], "unknown"],
    [{ PATH: process.env.PATH, HOME: f.dir, H2A_SUBAGENT: "1" }, ["H2A_SUBAGENT"], "unknown"],
    [{ PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "background", CLAUDE_CODE_CHILD_SESSION: "1" }, ["H2A_SESSION_CLASS=background", "CLAUDE_CODE_CHILD_SESSION"], "background"]
  ]) {
    await new Promise(r => setTimeout(r, 5));
    const r = f.cli(["grant", "--instance", f.grantee.instance, "--workspace", f.mainRepo, "--grantor", f.grantor.instance, "--grantor-signing-key", keyPath, "--reason", "control background try"], env);
    assert.equal(r.rc, 0, `expected CONTROL grant allowed for ${JSON.stringify(env)}, got ${r.rc}: ${r.stderr}`);
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.granted, true);
    assert.equal(parsed.grantorSessionClass, expectedClass);
    assert.deepEqual(parsed.grantorMarkers, expectedMarkers);
    assert.equal(parsed.authorizedBy, "control-role");
  }
  const auditLines = readFileSync(auditFile, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.equal(auditLines.length, 6);
  assert.equal(auditLines[0].grantorSessionClass, "background");
  assert.deepEqual(auditLines[0].grantorMarkers, ["H2A_SESSION_CLASS=background"]);
  assert.deepEqual(auditLines[5].grantorMarkers, ["H2A_SESSION_CLASS=background", "CLAUDE_CODE_CHILD_SESSION"]);

  // CONTROL grantor can also revoke from background env
  const lastGrantId = auditLines.at(-1).grantId;
  await new Promise(r => setTimeout(r, 5));
  const revOk = f.cli(["revoke", "--grant", lastGrantId, "--workspace", f.mainRepo, "--grantor", f.grantor.instance, "--grantor-signing-key", keyPath, "--reason", "control bg revoke"], { PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "background" });
  assert.equal(revOk.rc, 0, `expected CONTROL revoke allowed from background, got ${revOk.rc}: ${revOk.stderr}`);
  const revParsed = JSON.parse(revOk.stdout);
  assert.equal(revParsed.revoked, true);
  assert.equal(revParsed.grantorSessionClass, "background");
  assert.deepEqual(revParsed.grantorMarkers, ["H2A_SESSION_CLASS=background"]);

  // Non-CONTROL non-child grantor is NOW refused (scope narrowed)
  const nonCtrlClean = f.cli(["grant", "--instance", f.grantee.instance, "--workspace", f.mainRepo, "--grantor", f.other.instance, "--grantor-signing-key", otherKeyPath, "--reason", "non-control clean"], { PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "human" });
  assert.equal(nonCtrlClean.rc, 2, `non-CONTROL non-child grantor must be refused, got ${nonCtrlClean.rc}: ${nonCtrlClean.stdout}`);
  assert.match(nonCtrlClean.stderr, /trust-caller-subagent-forbidden/);

  // Non-CONTROL non-child grantor via MCP is also refused
  const otherMcp = f.serverFor(f.other, "central", { PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "human" });
  const otherMcpRes = await otherMcp.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "non-control mcp" });
  assert.match(String(otherMcpRes.error), /trust-caller-subagent-forbidden/);

  // Non-CONTROL background/child grantor is refused AND names the matched marker(s)
  for (const [env, expectedMarker] of [
    [{ PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "background" }, "H2A_SESSION_CLASS=background"],
    [{ PATH: process.env.PATH, HOME: f.dir, H2A_JOB_ID: "job-1" }, "H2A_JOB_ID"],
    [{ PATH: process.env.PATH, HOME: f.dir, REMOTE_JOB_ID: "rjob-2" }, "REMOTE_JOB_ID"],
    [{ PATH: process.env.PATH, HOME: f.dir, CLAUDE_CODE_CHILD_SESSION: "1" }, "CLAUDE_CODE_CHILD_SESSION"],
    [{ PATH: process.env.PATH, HOME: f.dir, H2A_SUBAGENT: "1" }, "H2A_SUBAGENT"]
  ]) {
    const r = f.cli(["grant", "--instance", f.grantee.instance, "--workspace", f.mainRepo, "--grantor", f.other.instance, "--grantor-signing-key", otherKeyPath, "--reason", "child try"], env);
    assert.equal(r.rc, 2, `expected refusal for ${JSON.stringify(env)}, got ${r.rc}: ${r.stderr}`);
    assert.match(r.stderr, /trust-caller-subagent-forbidden/);
    assert.ok(r.stderr.includes(expectedMarker), `stderr must name marker ${expectedMarker}: ${r.stderr}`);
  }

  // Reconcile stays strictly refused on background/child markers and names the marker
  const rec = f.cli(["reconcile", "--instance", f.grantee.instance, "--release-dead", "--workspace", f.mainRepo], { PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "background", H2A_SUBAGENT: "1" });
  assert.equal(rec.rc, 2);
  assert.ok(rec.stderr.includes("H2A_SESSION_CLASS=background"), `reconcile stderr must name marker: ${rec.stderr}`);
  assert.ok(rec.stderr.includes("H2A_SUBAGENT"), `reconcile stderr must name marker: ${rec.stderr}`);

  // Non-TTY CONTROL operator session with CLAUDE_CODE_SESSION_ID IS allowed
  await new Promise(r => setTimeout(r, 5));
  const ok = f.cli(["grant", "--instance", f.grantee.instance, "--workspace", f.mainRepo, "--grantor", f.grantor.instance, "--grantor-signing-key", keyPath, "--reason", "swarm non-tty grant"], { PATH: process.env.PATH, HOME: f.dir, CLAUDE_CODE_SESSION_ID: "swarm-sess" });
  assert.equal(ok.rc, 0, `expected success without ownerTerminalRefusal, got ${ok.rc}: ${ok.stderr}`);
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.granted, true);
  assert.equal(f.elect().conductor, f.grantee.instance);
});

test("3b. '~' grantor refused even with CONTROL; self-grant refused even with CONTROL; pinned grantor keyId & org-membership CONTROL work", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  f.livePresence(f.grantor, { sessionId: "sess:swarm-live", attachmentId: "att-swarm-live" });

  // '~' subagent grantor is refused even if registered with CONTROL
  const subGrantor = { instance: "claude:swarm:111111111111~sub1", agentUuid: "55555555-5555-4555-8555-555555555555", ...keypair() };
  f.register(subGrantor, ["CONTROL"]);
  const subKeyPath = f.writeKeyFile(subGrantor);
  const subRes = f.cli(["grant", "--instance", f.grantee.instance, "--workspace", f.mainRepo, "--grantor", subGrantor.instance, "--grantor-signing-key", subKeyPath, "--reason", "subagent"], { PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "human" });
  assert.equal(subRes.rc, 2);
  assert.match(subRes.stderr, /trust-caller-subagent-forbidden/);

  // Self-grant is refused even by a CONTROL grantor
  const ctrlSelfSrv = f.serverFor(f.grantor, "central", { PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "background" });
  const ctrlSelfRes = await ctrlSelfSrv.callTool("h2a_conductor_grant", { instance: f.grantor.instance, workspacePath: f.mainRepo, reason: "self control" });
  assert.match(String(ctrlSelfRes.error), /operator-grant-self-forbidden/);

  // Pinned grantor keyId (governance/operator-grantor.pub.pem, 0o600) authorizes non-CONTROL grantor even from background
  const pinFile = join(f.root, "governance", "operator-grantor.pub.pem");
  mkdirSync(join(f.root, "governance"), { recursive: true, mode: 0o700 });
  writeFileSync(pinFile, f.other.publicKeyPem, { mode: 0o600 });
  chmodSync(pinFile, 0o600);
  const otherBgSrv = f.serverFor(f.other, "central", { PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "background" });
  const pinnedOk = await otherBgSrv.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "pinned key grant" });
  assert.equal(pinnedOk.granted, true, JSON.stringify(pinnedOk));
  assert.equal(pinnedOk.authorizedBy, "pinned-key");
  assert.equal(pinnedOk.grantorSessionClass, "background");
  assert.deepEqual(pinnedOk.grantorMarkers, ["H2A_SESSION_CLASS=background"]);

  // Group-readable pin file fails closed
  chmodSync(pinFile, 0o644);
  const badPinRes = await otherBgSrv.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "insecure pin" });
  assert.ok(badPinRes.error, "group-readable pin file must fail closed");
  rmSync(pinFile, { force: true });

  // CONTROL granted via org-membership.jsonl (effectiveOrgInstances) authorizes grant from background
  const extra = { instance: "claude:lead:666666666666", agentUuid: "66666666-6666-4666-8666-666666666666", ...keypair() };
  f.register(extra, ["AGENTS"]);
  const extraSrv = f.serverFor(extra, "central", { PATH: process.env.PATH, HOME: f.dir, H2A_SESSION_CLASS: "background" });
  const beforeOrg = await extraSrv.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "before CONTROL" });
  assert.match(String(beforeOrg.error), /trust-caller-subagent-forbidden/);
  f.store.grantOrgMembership({ instance: extra.instance, role: "CONTROL", scope: f.workspaceId, at: new Date().toISOString() });
  await new Promise(r => setTimeout(r, 5));
  const afterOrg = await extraSrv.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "after CONTROL membership" });
  assert.equal(afterOrg.granted, true, JSON.stringify(afterOrg));
  assert.equal(afterOrg.authorizedBy, "control-role");
});

test("4. expired grant stops electing immediately and never blocks a later verified direct-stdio claim", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const at = new Date(Date.now() - 10_000).toISOString();
  const expiresAt = new Date(Date.now() - 1_000).toISOString();
  f.seedSignedGrant({ at, expiresAt });
  assert.equal(f.elect().conductor, null, "expired grant must not elect");
  assert.equal(foldActiveClaims(listConductorClaims(f.root), f.workspaceId, [], { gitCommonDir: f.gitCommonDir }).length, 0);

  // Subsequent verified direct-stdio claim succeeds cleanly
  f.livePresence(f.other, { providerTransport: "stdio", providerEvidence: proof(process.pid, f.startTime, "codex") });
  const claim = handleConductorClaim(f.root, { instance: f.other.instance, workspacePath: f.mainRepo }, {
    provider: s => s.providerEvidence, env: { H2A_SESSION_CLASS: "human" }, transport: "stdio",
    identity: { state: "identity_ready", instance: f.other.instance, sessionId: f.other.sessionId }
  });
  assert.equal(claim.conductor, f.other.instance, JSON.stringify(claim));
  assert.equal(claim.claimedBy, f.other.instance);
});

test("5. revoked grant stops electing immediately, blocks grantee self-revoke, and never blocks a later verified claim", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const swarm = f.serverFor(f.grantor);
  const g = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "temporary seat" });
  assert.equal(g.granted, true);
  assert.equal(f.elect().conductor, f.grantee.instance);

  // Grantee self-revoke is refused
  const granteeSrv = f.serverFor(f.grantee);
  const selfRev = await granteeSrv.callTool("h2a_conductor_revoke", { grantId: g.grantId, workspacePath: f.mainRepo, reason: "self revoke" });
  assert.ok(selfRev.error, "grantee must not revoke its own grant");
  assert.equal(f.elect().conductor, f.grantee.instance);

  // Grantor revokes
  await new Promise(r => setTimeout(r, 5));
  const rev = await swarm.callTool("h2a_conductor_revoke", { grantId: g.grantId, workspacePath: f.mainRepo, reason: "done" });
  assert.equal(rev.revoked, true, JSON.stringify(rev));
  assert.equal(f.elect().conductor, null);

  // Subsequent verified direct-stdio claim succeeds
  await new Promise(r => setTimeout(r, 5));
  f.livePresence(f.other, { providerTransport: "stdio", providerEvidence: proof(process.pid, f.startTime, "codex") });
  const claim = handleConductorClaim(f.root, { instance: f.other.instance, workspacePath: f.mainRepo }, {
    provider: s => s.providerEvidence, env: { H2A_SESSION_CLASS: "human" }, transport: "stdio",
    identity: { state: "identity_ready", instance: f.other.instance, sessionId: f.other.sessionId }
  });
  assert.equal(claim.conductor, f.other.instance, JSON.stringify(claim));
});

test("6. wrong sessionId, attachmentId, workspaceId/gitCommonDir, linked worktree, or revoked grantee key fails closed", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const swarm = f.serverFor(f.grantor);
  const g = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "binding test" });
  assert.equal(g.granted, true);
  assert.equal(g.grantee.attachmentId, f.grantee.attachmentId);
  assert.equal(f.elect().conductor, f.grantee.instance);

  // Wrong sessionId (replace old presence so only the mismatched sessionId is live)
  rmSync(join(f.root, "presence"), { recursive: true, force: true });
  f.livePresence(f.grantee, { sessionId: "sess:different" });
  assert.equal(f.elect().conductor, null, "wrong sessionId must fail closed");

  // Wrong attachmentId
  rmSync(join(f.root, "presence"), { recursive: true, force: true });
  f.livePresence(f.grantee, { attachmentId: "att-different" });
  assert.equal(f.elect().conductor, null, "wrong attachmentId must fail closed");

  // Missing attachmentId on a grant that bound attachmentId
  rmSync(join(f.root, "presence"), { recursive: true, force: true });
  f.livePresence(f.grantee, { attachmentId: undefined });
  assert.equal(f.elect().conductor, null, "missing attachmentId must fail closed when grant binds it");

  // Linked worktree presence is excluded
  rmSync(join(f.root, "presence"), { recursive: true, force: true });
  f.livePresence(f.grantee, { workspacePath: f.linkedWt });
  assert.equal(f.elect().conductor, null, "linked worktree must fail closed");

  // Restore valid presence, then verify other clone does not see grant
  rmSync(join(f.root, "presence"), { recursive: true, force: true });
  f.livePresence(f.grantee);
  assert.equal(conductorFor({ root: f.root, workspaceId: f.workspaceId, workspacePath: f.otherClone, gitCommonDir: join(f.otherClone, ".git") }).conductor, null);

  // Revoke grantee's key → grant immediately stops electing
  f.store.revokeInstanceKey(f.grantee.instance, f.grantee.publicKeyPem, { reason: "test-rotation" });
  assert.equal(f.elect().conductor, null, "revoked grantee key must invalidate grant");
});

test("7. live standing claim + active grant returns multiple-claims-reconciliation-required; grant refuses over standing claim", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  f.livePresence(f.other, { providerTransport: "stdio", providerEvidence: proof(process.pid, f.startTime, "codex") });

  // First grant directly, then seed a standing claim → conductorFor must fail closed
  f.seedSignedGrant();
  f.seedRow({
    decisionId: randomUUID(), type: "claim", workspaceId: f.workspaceId, gitCommonDir: f.gitCommonDir,
    instance: f.other.instance, at: new Date(Date.now() - 500).toISOString(), sessionId: f.other.sessionId,
    providerEvidence: proof(process.pid, f.startTime, "codex")
  });
  const conflict = f.elect();
  assert.equal(conflict.conductor, null);
  assert.equal(conflict.reason, "multiple-claims-reconciliation-required");

  // grantConductorSeat refuses when standing claim already exists
  rmSync(f.file, { force: true });
  const claim = handleConductorClaim(f.root, { instance: f.other.instance, workspacePath: f.mainRepo }, {
    provider: s => s.providerEvidence, env: { H2A_SESSION_CLASS: "human" }, transport: "stdio",
    identity: { state: "identity_ready", instance: f.other.instance, sessionId: f.other.sessionId }
  });
  assert.equal(claim.conductor, f.other.instance);
  const swarm = f.serverFor(f.grantor);
  const refused = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "must not override claim" });
  assert.ok(refused.error || refused.granted === false, "grant must not override a standing claim");
  assert.equal(f.elect().conductor, f.other.instance, "standing verified claim remains conductor");

  // Two distinct active grantees fail closed
  rmSync(f.file, { force: true });
  f.livePresence(f.other);
  f.seedSignedGrant();
  f.seedSignedGrant({
    at: new Date(Date.now() - 500).toISOString(),
    grantee: { instance: f.other.instance, agentUuid: f.other.agentUuid, keyId: f.other.keyId, sessionId: f.other.sessionId, attachmentId: f.other.attachmentId }
  });
  const two = f.elect();
  assert.equal(two.conductor, null);
  assert.equal(two.reason, "multiple-claims-reconciliation-required");
});

test("8. journal replay, duplicate decisionId, and broken revision hash fail closed", t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const g = f.seedSignedGrant();

  // Duplicate decisionId replay
  const lines = readFileSync(f.file, "utf8");
  const dupRevision = createHash("sha256").update(lines).digest("hex");
  writeFileSync(f.file, lines + JSON.stringify({ ...g, revision: dupRevision }) + "\n");
  assert.equal(f.elect().reason, "claim-journal-reconciliation-required");

  // Broken revision hash
  writeFileSync(f.file, JSON.stringify({ ...g, revision: hex("0") }) + "\n");
  assert.equal(f.elect().reason, "claim-journal-reconciliation-required");
});

test("9. h2a_trust refuses operator-granted seat; launch-check honors it", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const swarm = f.serverFor(f.grantor);
  const g = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "piloting only" });
  assert.equal(g.granted, true);

  // launch-check honors granted conductor
  const lc = conductorLaunchCheck({
    root: f.root, workspaceId: f.workspaceId,
    runTrackActivity: () => ({ pending: 2, stalled: [{ id: "t1", title: "stalled" }] })
  });
  assert.equal(lc.conductor, f.grantee.instance);
  assert.equal(lc.conductorLive, true);

  // h2a_trust role proof refuses granted seat
  const rp = verifyConductorRoleProofSync({
    root: f.root, instance: f.grantee.instance, channel: "mcp",
    sessionId: f.grantee.sessionId, machineId: MACHINE, bootId: BOOT,
    env: { H2A_SESSION_CLASS: "human" }
  });
  assert.equal(rp.ok, false);
  assert.equal(rp.code, "trust-not-conductor");
});

test("10. conductorFor marks assurance='operator-grant' and providerVerified=false distinctly from claims", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const swarm = f.serverFor(f.grantor);
  const g = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "distinct assurance" });
  assert.equal(g.granted, true);

  const granted = f.elect();
  assert.equal(granted.conductor, f.grantee.instance);
  assert.equal(granted.claimedBy, null);
  assert.equal(granted.assurance, "operator-grant");
  assert.equal(granted.providerVerified, false);
  assert.equal(granted.grantId, g.grantId);
  assert.equal(granted.grantedBy, f.grantor.instance);
  assert.equal(granted.expiresAt, g.expiresAt);
});

test("11. M1 regression: revoking a renewed grant does not resurrect the older unexpired grant", async t => {
  const f = fixture(t);
  f.livePresence(f.grantee);
  const swarm = f.serverFor(f.grantor);
  const g1 = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "first grant" });
  assert.equal(g1.granted, true);
  await new Promise(r => setTimeout(r, 5));
  const g2 = await swarm.callTool("h2a_conductor_grant", { instance: f.grantee.instance, workspacePath: f.mainRepo, reason: "renewed grant" });
  assert.equal(g2.granted, true);
  assert.equal(f.elect().grantId, g2.grantId);

  await new Promise(r => setTimeout(r, 5));
  const r2 = await swarm.callTool("h2a_conductor_revoke", { grantId: g2.grantId, workspacePath: f.mainRepo, reason: "revoke latest" });
  assert.equal(r2.revoked, true);
  const after = f.elect();
  assert.equal(after.conductor, null, `older grant ${g1.grantId} must not resurrect after revoking ${g2.grantId}`);
  assert.equal(after.grantId, undefined);
});

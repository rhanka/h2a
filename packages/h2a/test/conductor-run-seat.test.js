import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { conductorFor, createLocalStore, listConductorClaims, writePresence } from "../dist/index.js";
import { captureLegacyClaimCutoff, grantConductorSeat } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/index";
import { reconcileDeadConductorClaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/reconcile";
import { resolveConductorGrantor, resolveSeatWorkspace, transferConductorSeat } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/seat-conductor";
import { seatConductorForRun } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/seat-conductor-run";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readProcessFrame } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { identityKeyPaths } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live";
import { operatorKeyId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/operator-grant";
import { resolveLocalRepoBinding } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { readTrustMachineId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/onboarding-core";
import { qualificationRoot } from "./helpers/qual-env.js";
import { fixtureCommit } from "./helpers/claim-history.js";

const FRAME = readProcessFrame();
const MACHINE = FRAME.machineId ?? "0123456789abcdef0123456789abcdef";
const BOOT = FRAME.bootId ?? "0f0e0d0c-0b0a-4908-8706-050403020100";
const OPERATOR_ENV = { PATH: process.env.PATH, HOME: process.env.HOME };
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
  const dir = mkdtempSync(join(qualificationRoot, "run-seat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store");
  const mainRepo = join(dir, "main");
  const linkedWt = join(dir, "linked");
  const otherClone = join(dir, "clone-b");
  execFileSync("git", ["init", "-q", mainRepo], { cwd: dir });
  fixtureCommit(mainRepo);
  execFileSync("git", ["worktree", "add", "-q", "-b", "wt", linkedWt], { cwd: mainRepo });
  execFileSync("git", ["clone", "-q", "--local", mainRepo, otherClone], { cwd: dir });

  const binding = resolveLocalRepoBinding(mainRepo, readTrustMachineId() ?? MACHINE);
  const { workspaceId, legacyWorkspaceId, gitCommonDir, repoMainRoot } = binding;
  const cloneBinding = resolveLocalRepoBinding(otherClone, readTrustMachineId() ?? MACHINE);
  const store = createLocalStore({ root });
  const file = join(root, "governance", "conductor-claims.jsonl");
  const startTime = observeProcess(process.pid).startTime;
  const nowIso = new Date().toISOString();

  const grantor = { instance: "claude:owner:111111111111", agentUuid: "11111111-1111-4111-8111-111111111111", ...keypair() };
  const pinned = { instance: "claude:pin:444444444444", agentUuid: "44444444-4444-4444-8444-444444444444", ...keypair() };
  const oldHolder = { instance: "claude:old:222222222222", agentUuid: "22222222-2222-4222-8222-222222222222", ...keypair(), sessionId: "sess:old" };
  const newHolder = { instance: "codex:new:333333333333", agentUuid: "33333333-3333-4333-8333-333333333333", ...keypair(), sessionId: "sess:new" };

  function register(who, roles = ["AGENTS"], writeKey = false) {
    store.registerInstance({
      id: who.instance, instance: who.instance, agentUuid: who.agentUuid,
      roles, scopes: [workspaceId], capabilities: [], endpoints: [],
      publicKeys: [who.publicKeyPem], acceptedPolicies: [], createdAt: nowIso
    });
    if (writeKey) {
      const kp = identityKeyPaths(root, who.instance);
      mkdirSync(dirname(kp.privateKeyPath), { recursive: true, mode: 0o700 });
      writeFileSync(kp.privateKeyPath, who.privateKeyPem, { mode: 0o600 });
      chmodSync(kp.privateKeyPath, 0o600);
    }
  }
  register(grantor, ["CONTROL"], true);
  register(oldHolder, ["AGENTS"]);
  register(newHolder, ["AGENTS"]);

  function livePresence(who, overrides = {}) {
    const ts = overrides.startedAt ?? new Date().toISOString();
    writePresence(root, {
      instance: who.instance,
      sessionId: overrides.sessionId ?? who.sessionId,
      state: "live",
      startedAt: ts,
      heartbeatAt: overrides.heartbeatAt ?? ts,
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
      pid: overrides.pid ?? process.pid,
      startTime: overrides.startTime ?? startTime,
      bootId: BOOT,
      providerTransport: overrides.providerTransport ?? "stdio",
      ...(overrides.providerEvidence ? { providerEvidence: overrides.providerEvidence } : {}),
      workspace: {
        id: overrides.workspaceId ?? workspaceId,
        path: overrides.workspacePath ?? repoMainRoot,
        host: who.instance.split(":")[0],
        label: "fixture"
      }
    });
  }

  function seedRow(row) {
    mkdirSync(join(root, "governance"), { recursive: true, mode: 0o700 });
    const existing = (() => { try { return readFileSync(file, "utf8"); } catch { return ""; } })();
    const revision = createHash("sha256").update(existing).digest("hex");
    const full = row.version === 1 ? { ...row, revision } : row;
    writeFileSync(file, existing + JSON.stringify(full) + "\n", { mode: 0o600 });
    return full;
  }

  const elect = () => conductorFor({ root, workspaceId, workspacePath: repoMainRoot });
  return {
    dir, root, mainRepo: repoMainRoot, linkedWt, otherClone, cloneBinding,
    workspaceId, legacyWorkspaceId, gitCommonDir, store, file, startTime,
    grantor, pinned, oldHolder, newHolder, register, livePresence, seedRow, elect
  };
}

test("transferConductorSeat releases a dead v1 claim and grants the seat in one step", t => {
  const f = fixture(t);
  f.seedRow({
    version: 1, decisionId: randomUUID(), type: "claim",
    workspaceId: f.workspaceId, gitCommonDir: f.gitCommonDir,
    instance: f.oldHolder.instance, at: "2026-01-01T00:00:00.000Z",
    sessionId: f.oldHolder.sessionId, providerEvidence: proof(process.pid, 1)
  });
  f.livePresence(f.newHolder);
  const res = transferConductorSeat({
    root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, env: OPERATOR_ENV
  });
  assert.equal(res.seated, true);
  assert.equal(res.released.length, 1);
  assert.equal(res.released[0].instance, f.oldHolder.instance);
  assert.equal(res.released[0].proof, "start-time-changed");
  assert.equal(res.grant.grantee.instance, f.newHolder.instance);
  const elected = f.elect();
  assert.equal(elected.conductor, f.newHolder.instance);
  assert.equal(elected.assurance, "operator-grant");
});

test("transferConductorSeat revokes an existing operator grant and prefers pinned grantor key", t => {
  const f = fixture(t);
  f.register(f.pinned, ["AGENTS"], true);
  const pinPath = join(f.root, "governance", "operator-grantor.pub.pem");
  mkdirSync(dirname(pinPath), { recursive: true, mode: 0o700 });
  writeFileSync(pinPath, f.pinned.publicKeyPem, { mode: 0o600 });
  chmodSync(pinPath, 0o600);

  f.livePresence(f.oldHolder);
  const oldGrant = grantConductorSeat({
    root: f.root, grantor: { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem },
    instance: f.oldHolder.instance, workspacePath: f.mainRepo, reason: "initial seat", env: OPERATOR_ENV
  });
  f.livePresence(f.newHolder);
  const chosen = resolveConductorGrantor(f.root, f.store, { excludeInstance: f.newHolder.instance });
  assert.equal(chosen.instance, f.pinned.instance);

  const res = transferConductorSeat({
    root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, env: OPERATOR_ENV
  });
  assert.equal(res.revoked.length, 1);
  assert.equal(res.revoked[0].grantId, oldGrant.grantId);
  assert.equal(res.grant.grantor.instance, f.pinned.instance);
  assert.equal(f.elect().conductor, f.newHolder.instance);
});

test("transferConductorSeat supersedes a qualified legacy claim without error", t => {
  const f = fixture(t);
  f.seedRow({ type: "claim", workspaceId: f.legacyWorkspaceId, instance: f.oldHolder.instance, at: "2026-01-01T00:00:00.000Z" });
  captureLegacyClaimCutoff(f.root);
  f.livePresence(f.newHolder);
  const res = transferConductorSeat({
    root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, env: OPERATOR_ENV
  });
  assert.equal(res.superseded.length, 1);
  assert.equal(res.superseded[0].instance, f.oldHolder.instance);
  assert.equal(f.elect().conductor, f.newHolder.instance);
});

test("legacy workspace id repos are handled by reconcile, grant, and transferConductorSeat", t => {
  const f = fixture(t);
  f.seedRow({
    version: 1, decisionId: randomUUID(), type: "claim",
    workspaceId: f.legacyWorkspaceId, gitCommonDir: f.gitCommonDir,
    instance: f.oldHolder.instance, at: "2026-01-01T00:00:00.000Z",
    sessionId: f.oldHolder.sessionId, providerEvidence: proof(process.pid, 1)
  });
  const rec = reconcileDeadConductorClaim({
    root: f.root, workspaceId: f.legacyWorkspaceId, workspacePath: f.mainRepo,
    instance: f.oldHolder.instance, actor: "operator:test"
  });
  assert.equal(rec.released, true, JSON.stringify(rec));

  // New session present with legacy workspace id can receive seat via legacy --workspace override
  f.livePresence(f.newHolder, { workspaceId: f.legacyWorkspaceId });
  const res = transferConductorSeat({
    root: f.root, instance: f.newHolder.instance, workspace: f.legacyWorkspaceId, env: OPERATOR_ENV
  });
  assert.equal(res.seated, true);
  assert.equal(res.workspaceId, f.workspaceId);
  assert.equal(res.legacyWorkspaceId, f.legacyWorkspaceId);
});

test("ambiguous multi-clone without override fails clearly; explicit --workspace resolves it", t => {
  const f = fixture(t);
  f.livePresence(f.newHolder, { workspacePath: f.mainRepo, sessionId: "sess:main" });
  f.livePresence(f.oldHolder, { workspacePath: f.otherClone, sessionId: "sess:clone" });
  assert.throws(
    () => resolveSeatWorkspace({ root: f.root, workspace: f.workspaceId, env: OPERATOR_ENV }),
    /claim-clone-ambiguous.*--workspace/
  );
  assert.throws(
    () => transferConductorSeat({ root: f.root, instance: f.newHolder.instance, workspace: f.workspaceId, env: OPERATOR_ENV }),
    /claim-clone-ambiguous.*--workspace/
  );
  const res = transferConductorSeat({
    root: f.root, instance: f.newHolder.instance, workspace: f.mainRepo, sessionId: "sess:main", env: OPERATOR_ENV
  });
  assert.equal(res.repoMainRoot, f.mainRepo);
  assert.equal(f.elect().conductor, f.newHolder.instance);
});

test("grant chooses the unique main-root workspace deterministically over a linked worktree", t => {
  const f = fixture(t);
  f.livePresence(f.newHolder, { workspacePath: f.linkedWt, sessionId: "sess:wt" });
  f.livePresence(f.newHolder, { workspacePath: f.mainRepo, sessionId: "sess:main" });
  const res = transferConductorSeat({ root: f.root, instance: f.newHolder.instance, env: OPERATOR_ENV });
  assert.equal(res.repoMainRoot, f.mainRepo);
  assert.equal(f.elect().conductor, f.newHolder.instance);
});

test("live v1 claim is refused by preflight and transfer without mutating the journal", async t => {
  const f = fixture(t);
  f.seedRow({
    version: 1, decisionId: randomUUID(), type: "claim",
    workspaceId: f.workspaceId, gitCommonDir: f.gitCommonDir,
    instance: f.oldHolder.instance, at: "2026-01-01T00:00:00.000Z",
    sessionId: f.oldHolder.sessionId, providerEvidence: proof(process.pid, f.startTime)
  });
  f.livePresence(f.oldHolder, { providerEvidence: proof(process.pid, f.startTime) });
  f.livePresence(f.newHolder);
  const before = listConductorClaims(f.root).length;
  await assert.rejects(
    () => seatConductorForRun({ phase: "preflight", root: f.root, profile: "codex", cwd: f.mainRepo, env: OPERATOR_ENV }),
    /conductor-claim-live/
  );
  assert.throws(
    () => transferConductorSeat({ root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, env: OPERATOR_ENV }),
    /conductor-claim-live/
  );
  assert.equal(listConductorClaims(f.root).length, before);
});

test("child/background markers are refused and seatConductorForRun seats a newly appeared session", async t => {
  const f = fixture(t);
  await assert.rejects(
    () => seatConductorForRun({
      phase: "preflight", root: f.root, profile: "codex", cwd: f.mainRepo,
      env: { ...OPERATOR_ENV, H2A_SESSION_CLASS: "background" }
    }),
    /trust-caller-subagent-forbidden/
  );
  const launchStartedAtMs = Date.now();
  setTimeout(() => f.livePresence(f.newHolder, { startedAt: new Date().toISOString() }), 50);
  const res = await seatConductorForRun({
    phase: "seat", root: f.root, profile: "codex", cwd: f.mainRepo,
    launched: { slug: "fixture-new", pid: process.pid },
    launchStartedAtMs, waitMs: 2_000, pollMs: 25, env: OPERATOR_ENV
  });
  assert.equal(res.seated, true);
  assert.equal(f.elect().conductor, f.newHolder.instance);
});

const journalBytes = f => { try { return readFileSync(f.file, "utf8"); } catch { return ""; } };
const activeGrantGrantees = f => {
  const events = listConductorClaims(f.root);
  const revoked = new Set(events.filter(e => e.type === "revoke").map(e => e.grantId));
  return events.filter(e => e.type === "grant" && !revoked.has(e.decisionId)).map(e => e.grantee.instance);
};
const writeGrantorKey = (f, who) => {
  const kp = identityKeyPaths(f.root, who.instance);
  mkdirSync(dirname(kp.privateKeyPath), { recursive: true, mode: 0o700 });
  writeFileSync(kp.privateKeyPath, who.privateKeyPem, { mode: 0o600 });
  chmodSync(kp.privateKeyPath, 0o600);
};

test("RV-1247 MF1: grantConductorSeat refuses a second active grant for a different grantee", t => {
  const f = fixture(t);
  const past = new Date(Date.now() - 3_000).toISOString();
  f.livePresence(f.oldHolder, { startedAt: past });
  f.livePresence(f.newHolder, { startedAt: past });
  const signer = { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem };
  const t0 = Date.now() - 2_000;
  grantConductorSeat({ root: f.root, grantor: signer, instance: f.oldHolder.instance, workspacePath: f.mainRepo, reason: "first seat", env: OPERATOR_ENV, now: () => t0 });
  const before = journalBytes(f);
  assert.throws(
    () => grantConductorSeat({ root: f.root, grantor: signer, instance: f.newHolder.instance, workspacePath: f.mainRepo, reason: "second seat", env: OPERATOR_ENV, now: () => t0 + 500 }),
    /operator-grant-conflict/
  );
  assert.equal(journalBytes(f), before, "refused grant must not append");
  assert.deepEqual(activeGrantGrantees(f), [f.oldHolder.instance]);
  assert.equal(f.elect().conductor, f.oldHolder.instance);
  // Renewal for the same grantee stays allowed.
  grantConductorSeat({ root: f.root, grantor: signer, instance: f.oldHolder.instance, workspacePath: f.mainRepo, reason: "renew seat", env: OPERATOR_ENV, now: () => t0 + 1_000 });
  assert.equal(f.elect().conductor, f.oldHolder.instance);
});

test("RV-1247 MF1/MF2: a grant raced into a transfer leaves exactly one active grant and a parseable journal", async t => {
  const f = fixture(t);
  const intruder = { instance: "claude:intruder:777777777777", agentUuid: "77777777-7777-4777-8777-777777777777", ...keypair(), sessionId: "sess:intruder" };
  f.register(intruder, ["AGENTS"]);
  f.livePresence(f.oldHolder, { startedAt: new Date(Date.now() - 3_000).toISOString() });
  const signer = { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem };
  const oldGrant = grantConductorSeat({ root: f.root, grantor: signer, instance: f.oldHolder.instance, workspacePath: f.mainRepo, reason: "initial seat", env: OPERATOR_ENV, now: () => Date.now() - 2_000 });
  f.livePresence(f.newHolder);
  f.livePresence(intruder);
  let caught;
  try {
    transferConductorSeat({
      root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, env: OPERATOR_ENV,
      beforeGrant: () => grantConductorSeat({ root: f.root, grantor: signer, instance: intruder.instance, workspacePath: f.mainRepo, reason: "raced seat", env: OPERATOR_ENV, now: () => Date.now() + 50 })
    });
  } catch (error) { caught = error; }
  assert.ok(caught, "transfer must fail when a raced grant wins the seat");
  assert.match(caught.message, /conductor-transfer-partial/);
  assert.ok(caught.message.includes(oldGrant.grantId), "partial error names the committed revoke by grant id");
  assert.deepEqual(activeGrantGrantees(f), [intruder.instance], "exactly one active grant survives the race");
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(f.elect().conductor, intruder.instance);
});

test("RV-1247 MF2: a grant failure after revoke restores the previous conductor and names committed steps", t => {
  const f = fixture(t);
  f.livePresence(f.oldHolder, { startedAt: new Date(Date.now() - 3_000).toISOString() });
  const signer = { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem };
  const oldGrant = grantConductorSeat({ root: f.root, grantor: signer, instance: f.oldHolder.instance, workspacePath: f.mainRepo, reason: "initial seat", env: OPERATOR_ENV, now: () => Date.now() - 2_000 });
  f.livePresence(f.newHolder);
  let caught;
  try {
    transferConductorSeat({
      root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, env: OPERATOR_ENV,
      beforeGrant: () => f.store.revokeInstanceKey(f.newHolder.instance, f.newHolder.publicKeyPem, { reason: "force grant failure" })
    });
  } catch (error) { caught = error; }
  assert.ok(caught, "transfer must fail when the grant leg fails");
  assert.match(caught.message, /conductor-transfer-partial/);
  assert.ok(caught.message.includes(oldGrant.grantId), "partial error names the revoked grant id");
  assert.ok(caught.message.includes(f.oldHolder.instance), "partial error names the restored grantee");
  assert.equal(f.elect().conductor, f.oldHolder.instance, "failed grant must not retire the old conductor");
  assert.deepEqual(activeGrantGrantees(f), [f.oldHolder.instance]);
});

test("RV-1247 MF2: transfer pre-checks the grant before retiring the old conductor (byte-identical journal)", t => {
  const f = fixture(t);
  f.livePresence(f.oldHolder, { startedAt: new Date(Date.now() - 3_000).toISOString() });
  const signer = { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem };
  grantConductorSeat({ root: f.root, grantor: signer, instance: f.oldHolder.instance, workspacePath: f.mainRepo, reason: "initial seat", env: OPERATOR_ENV, now: () => Date.now() - 2_000 });
  // No live presence for the new holder: the grant leg cannot succeed.
  const before = journalBytes(f);
  assert.throws(
    () => transferConductorSeat({ root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, env: OPERATOR_ENV }),
    /trust-presence-not-live/
  );
  assert.equal(journalBytes(f), before, "no release or revoke may commit when the grant pre-check fails");
  assert.equal(f.elect().conductor, f.oldHolder.instance);
});

test("RV-1247 MF3: unauthorized or self grantor is refused before any append (byte-identical journal)", async t => {
  const f = fixture(t);
  writeGrantorKey(f, f.newHolder); // AGENTS-only session holding its own key
  f.livePresence(f.newHolder);
  const before = journalBytes(f);
  await assert.rejects(
    () => seatConductorForRun({ phase: "preflight", root: f.root, profile: "codex", cwd: f.mainRepo, env: { ...OPERATOR_ENV, H2A_INSTANCE: f.newHolder.instance } }),
    /CONTROL role or pinned grantor key/
  );
  assert.throws(
    () => resolveConductorGrantor(f.root, f.store, { grantorInstance: f.newHolder.instance }),
    /CONTROL role or pinned grantor key/
  );
  assert.throws(
    () => transferConductorSeat({ root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, grantor: { instance: f.newHolder.instance, privateKeyPem: f.newHolder.privateKeyPem }, env: OPERATOR_ENV }),
    /CONTROL role or pinned grantor key|operator-grant-self-forbidden/
  );
  // Self-grant by an otherwise authorized CONTROL grantor is also refused pre-append.
  assert.throws(
    () => transferConductorSeat({ root: f.root, instance: f.grantor.instance, workspacePath: f.mainRepo, grantor: { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem }, env: OPERATOR_ENV }),
    /operator-grant-self-forbidden/
  );
  assert.equal(journalBytes(f), before, "authority failures must not append");
});

test("RV-1247 MF4: seat phase seats the exact launched pid for alias profiles and ignores decoys", async t => {
  const f = fixture(t);
  const aliasHolder = { instance: "claude:alias:555555555555", agentUuid: "55555555-5555-4555-8555-555555555555", ...keypair(), sessionId: "sess:alias" };
  const decoy = { instance: "claude:decoy:666666666666", agentUuid: "66666666-6666-4666-8666-666666666666", ...keypair(), sessionId: "sess:decoy" };
  f.register(aliasHolder, ["AGENTS"]);
  f.register(decoy, ["AGENTS"]);
  const ppidStart = observeProcess(process.ppid).startTime;
  f.livePresence(decoy, { pid: process.ppid, startTime: ppidStart, startedAt: new Date(Date.now() - 60_000).toISOString(), heartbeatAt: new Date().toISOString() });
  f.livePresence(aliasHolder);
  const res = await seatConductorForRun({
    phase: "seat", root: f.root, profile: "claude-code", cwd: f.mainRepo,
    launched: { slug: "fixture-alias", pid: process.pid }, waitMs: 2_000, pollMs: 25, env: OPERATOR_ENV
  });
  assert.equal(res.grant.grantee.instance, aliasHolder.instance, "alias profile must seat the launched pid, not the decoy");
  assert.equal(f.elect().conductor, aliasHolder.instance);
  await assert.rejects(
    () => seatConductorForRun({ phase: "seat", root: f.root, profile: "claude-code", cwd: f.mainRepo, waitMs: 300, pollMs: 25, env: OPERATOR_ENV }),
    /conductor-seat-identity/,
    "seat phase without launched identity must fail closed"
  );
});

test("RV-1247 MF4: non-agent profiles are refused in preflight", async t => {
  const f = fixture(t);
  await assert.rejects(
    () => seatConductorForRun({ phase: "preflight", root: f.root, profile: "shell", cwd: f.mainRepo, env: OPERATOR_ENV }),
    /conductor-profile-unsupported/
  );
});

test("RV-1247 nit: transfer refuses a tampered active grant instead of reporting seated", t => {
  const f = fixture(t);
  f.livePresence(f.oldHolder, { startedAt: new Date(Date.now() - 3_000).toISOString() });
  const signer = { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem };
  grantConductorSeat({ root: f.root, grantor: signer, instance: f.oldHolder.instance, workspacePath: f.mainRepo, reason: "initial seat", env: OPERATOR_ENV, now: () => Date.now() - 2_000 });
  const rows = journalBytes(f).trim().split("\n").map(line => JSON.parse(line));
  const grantRow = rows.find(r => r.type === "grant");
  grantRow.signature.value = (grantRow.signature.value.startsWith("A") ? "B" : "A") + grantRow.signature.value.slice(1);
  const tampered = rows.map(r => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(f.file, tampered, { mode: 0o600 });
  f.livePresence(f.newHolder);
  assert.throws(
    () => transferConductorSeat({ root: f.root, instance: f.newHolder.instance, workspacePath: f.mainRepo, env: OPERATOR_ENV }),
    /operator-grant-invalid/
  );
  assert.equal(journalBytes(f), tampered, "invalid grant state must fail closed with no append");
});

test("RV-1247 gap: grantConductorSeat without a path chooses the unique main root directly", t => {
  const f = fixture(t);
  f.livePresence(f.newHolder, { workspacePath: f.linkedWt, sessionId: "sess:wt" });
  f.livePresence(f.newHolder, { workspacePath: f.mainRepo, sessionId: "sess:main" });
  const grant = grantConductorSeat({
    root: f.root, grantor: { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem },
    instance: f.newHolder.instance, sessionId: "sess:main", reason: "direct grant", env: OPERATOR_ENV
  });
  assert.equal(grant.workspaceId, f.workspaceId);
  assert.equal(f.elect().conductor, f.newHolder.instance);
});

test("RV-1247 eviction naming: preflight names the live grant holder it will retire", async t => {
  const f = fixture(t);
  f.livePresence(f.oldHolder, { startedAt: new Date(Date.now() - 3_000).toISOString() });
  const oldGrant = grantConductorSeat({
    root: f.root, grantor: { instance: f.grantor.instance, privateKeyPem: f.grantor.privateKeyPem },
    instance: f.oldHolder.instance, workspacePath: f.mainRepo, reason: "initial seat", env: OPERATOR_ENV, now: () => Date.now() - 2_000
  });
  const before = journalBytes(f);
  const info = await seatConductorForRun({ phase: "preflight", root: f.root, profile: "codex", cwd: f.mainRepo, env: OPERATOR_ENV });
  assert.deepEqual(info.evictingGrantees, [{ grantId: oldGrant.grantId, grantee: f.oldHolder.instance }]);
  assert.equal(journalBytes(f), before, "preflight naming must not mutate the journal");
});

test("RV-1247 gap: preflight refuses a standing claim whose liveness is unprovable without mutating the journal", async t => {
  const f = fixture(t);
  f.seedRow({
    version: 1, decisionId: randomUUID(), type: "claim",
    workspaceId: f.workspaceId, gitCommonDir: f.gitCommonDir,
    instance: f.oldHolder.instance, at: "2026-01-01T00:00:00.000Z",
    sessionId: f.oldHolder.sessionId
  });
  const before = journalBytes(f);
  await assert.rejects(
    () => seatConductorForRun({ phase: "preflight", root: f.root, profile: "codex", cwd: f.mainRepo, env: OPERATOR_ENV }),
    /conductor-claim-liveness-unknown/
  );
  assert.equal(journalBytes(f), before);
});

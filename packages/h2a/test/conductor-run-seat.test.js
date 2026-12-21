import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { conductorFor, createLocalStore, listConductorClaims, writePresence } from "../dist/index.js";
import { captureLegacyClaimCutoff, grantConductorSeat } from "../dist/runtime/governance/index.js";
import { reconcileDeadConductorClaim } from "../dist/runtime/governance/reconcile.js";
import { resolveConductorGrantor, resolveSeatWorkspace, transferConductorSeat } from "../dist/runtime/governance/seat-conductor.js";
import { seatConductorForRun } from "../dist/runtime/governance/seat-conductor-run.js";
import { observeProcess } from "../dist/runtime/handover/admission.js";
import { readProcessFrame } from "../dist/runtime/handover/proc-identity.js";
import { identityKeyPaths } from "../dist/runtime/identity/live.js";
import { operatorKeyId } from "../dist/runtime/identity/operator-grant.js";
import { resolveLocalRepoBinding } from "../dist/runtime/identity/workspace-id.js";
import { readTrustMachineId } from "../dist/runtime/onboarding-core.js";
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
      pid: process.pid,
      startTime,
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
    launchStartedAtMs, waitMs: 2_000, pollMs: 25, env: OPERATOR_ENV
  });
  assert.equal(res.seated, true);
  assert.equal(f.elect().conductor, f.newHolder.instance);
});

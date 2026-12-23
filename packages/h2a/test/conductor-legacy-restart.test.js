import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { conductorFor, createLocalStore, writePresence } from "../dist/index.js";
import { deletePresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { captureLegacyClaimCutoff } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/index";
import { reconcileDeadConductorClaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/reconcile";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readProcessFrame } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { durableWorkspaceId, resolveLocalRepoBinding } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { qualificationRoot } from "./helpers/qual-env.js";
import { fixtureCommit } from "./helpers/claim-history.js";

const FRAME = readProcessFrame();
const MACHINE = FRAME.machineId ?? "0123456789abcdef0123456789abcdef";
const BOOT = FRAME.bootId ?? "0f0e0d0c-0b0a-4908-8706-050403020100";
const hex = (ch, n = 64) => ch.repeat(n);

function proof(pid, startTime, overrides = {}) {
  return {
    host: "claude", sessionClass: "human", origin: [],
    attachmentId: hex("a"), attemptId: hex("b"), launchId: hex("c"),
    agentProcessIdentity: {
      machineId: MACHINE, bootId: BOOT,
      pidNamespace: FRAME.pidNamespace ?? "4026531836", nsNet: FRAME.nsNet ?? "4026531992",
      pid, startTime, ...overrides
    }
  };
}

/**
 * Fleet incident 20/12 (track 01MAB2WDXYPXT6QCXC22SJCDQX): upgrading the central
 * rc.8 -> rc.14 dropped every legacy seat. rc.8 predates the clone-scoping commit
 * (57c2087e0), so its journal rows are unversioned and carry gitCommonDir only
 * when the MCP claim path resolved a binding — the CLI claim/release verbs and
 * the MCP release verb never stamp it. rc.14's gitCommonDir-scoped election then
 * either refuses the resolution as claim-clone-ambiguous (read-only lookup) or
 * throws claim-clone-unknown inside foldActiveClaims, surfaced as
 * claim-journal-reconciliation-required. A pre-cutoff row WITHOUT gitCommonDir
 * predates clone scoping, so its missing gitCommonDir must be treated as
 * scope-wildcard, not as a clone proof failure. A pre-cutoff row WITH an explicit
 * gitCommonDir keeps strict clone isolation (the dir is authoritative, matching
 * v0.98.13-rc.8 itself). Post-cutoff rows keep the strict scoping.
 */

function fixture(t) {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, "legacy-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store");
  const mainRepo = join(dir, "main");
  const otherRepo = join(dir, "other");
  mkdirSync(join(dir, "home"), { mode: 0o700 });
  execFileSync("git", ["init", "-q", mainRepo], { cwd: dir });
  fixtureCommit(mainRepo);
  execFileSync("git", ["init", "-q", otherRepo], { cwd: dir });
  fixtureCommit(otherRepo);

  const workspaceId = durableWorkspaceId(mainRepo);
  const gitCommonDir = join(mainRepo, ".git");
  const otherGitCommonDir = join(otherRepo, ".git");
  const store = createLocalStore({ root });
  const govDir = join(root, "governance");
  const file = join(govDir, "conductor-claims.jsonl");
  const startTime = observeProcess(process.pid).startTime;
  const nowIso = new Date().toISOString();
  const holder = { instance: "claude:h2a:3d8b4304c927", sessionId: "sess:old-1", attachmentId: "att-old-1" };
  const other = { instance: "claude:other:999999999999", sessionId: "sess:other-1", attachmentId: "att-other-1" };

  for (const who of [holder, other]) {
    store.registerInstance({
      id: who.instance, instance: who.instance, roles: ["AGENTS"], scopes: [workspaceId],
      capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: nowIso
    });
  }

  function seedRaw(row) {
    mkdirSync(govDir, { recursive: true, mode: 0o700 });
    const prev = (() => { try { return readFileSync(file, "utf8"); } catch { return ""; } })();
    writeFileSync(file, prev + JSON.stringify(row) + "\n");
  }

  // rc.8 MCP claim path: stamps gitCommonDir only when the binding resolved.
  function rc8McpClaim(who, at, withDir = true) {
    seedRaw({ type: "claim", workspaceId, instance: who.instance, at, ...(withDir ? { gitCommonDir } : {}) });
  }
  // rc.8 CLI `h2a conductor claim/release` and MCP release: never stamp gitCommonDir.
  function rc8BareClaim(who, at) {
    seedRaw({ type: "claim", workspaceId, instance: who.instance, at });
  }
  function rc8BareRelease(who, at) {
    seedRaw({ type: "release", workspaceId, instance: who.instance, at });
  }

  // Presence re-registration after the central restart: same perennial instance,
  // NEW sessionId and attachmentId.
  function livePresence(who, sessionId, attachmentId, checkout = mainRepo) {
    const ts = new Date().toISOString();
    writePresence(root, {
      instance: who.instance, host: who.instance.split(":")[0], sessionId,
      ...(attachmentId ? { attachmentId } : {}),
      state: "live", startedAt: ts, heartbeatAt: ts,
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
      pid: process.pid, startTime, bootId: BOOT, providerTransport: "central",
      workspace: { id: workspaceId, path: checkout, host: who.instance.split(":")[0], label: "fixture" }
    });
  }

  // Central restart: the old attachment's presence row is gone; the same
  // perennial instance re-registers under a NEW sessionId/attachmentId.
  function restartPresence(who, sessionId, attachmentId) {
    deletePresence(root, who.sessionId);
    who.sessionId = sessionId;
    who.attachmentId = attachmentId;
    livePresence(who, sessionId, attachmentId);
  }

  const electFull = () => conductorFor({ root, workspaceId, workspacePath: mainRepo, gitCommonDir });
  const electReadOnly = () => conductorFor({ root, workspaceId });

  return { dir, root, mainRepo, otherRepo, workspaceId, gitCommonDir, otherGitCommonDir, store, govDir, file,
    holder, other, seedRaw, rc8McpClaim, rc8BareClaim, rc8BareRelease, livePresence, restartPresence, electFull, electReadOnly };
}

/**
 * Two REAL git clones of the same repo sharing one durable workspaceId, with
 * distinct gitCommonDir values. Used for the B1 clone-isolation regression
 * tests: a pre-cutoff row with an explicit gitCommonDir must stay isolated to
 * its own clone.
 */
function cloneFixture(t) {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, "legacy-clone-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store");
  const mainRepo = join(dir, "main");
  const cloneRepo = join(dir, "clone");
  execFileSync("git", ["init", "-q", mainRepo], { cwd: dir });
  fixtureCommit(mainRepo);
  execFileSync("git", ["clone", "-q", mainRepo, cloneRepo], { cwd: dir });

  const workspaceId = durableWorkspaceId(mainRepo);
  assert.equal(durableWorkspaceId(cloneRepo), workspaceId, "two real clones share one durable workspaceId");
  const bindMain = resolveLocalRepoBinding(mainRepo, MACHINE);
  const bindClone = resolveLocalRepoBinding(cloneRepo, MACHINE);
  assert.ok(bindMain && bindClone, "both clone bindings resolve");
  const commonA = bindMain.gitCommonDir;
  const commonB = bindClone.gitCommonDir;
  assert.notEqual(commonA, commonB, "two real clones have distinct gitCommonDir values");

  const store = createLocalStore({ root });
  const govDir = join(root, "governance");
  const file = join(govDir, "conductor-claims.jsonl");
  const cutoffFile = join(govDir, "conductor-legacy-cutoff.json");
  const startTime = observeProcess(process.pid).startTime;
  const nowIso = new Date().toISOString();
  const holder = { instance: "claude:holder:111111111111", sessionId: "sess:h-1", attachmentId: "att:h-1" };

  store.registerInstance({
    id: holder.instance, instance: holder.instance, roles: ["AGENTS"], scopes: [workspaceId],
    capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: nowIso
  });

  function seedRaw(row) {
    mkdirSync(govDir, { recursive: true, mode: 0o700 });
    const prev = (() => { try { return readFileSync(file, "utf8"); } catch { return ""; } })();
    writeFileSync(file, prev + JSON.stringify(row) + "\n");
  }

  function resetJournal() {
    writeFileSync(file, "");
    rmSync(cutoffFile, { force: true });
  }

  function livePresence(who, sessionId, attachmentId, checkout, transport = "central", evidence = undefined) {
    const ts = new Date().toISOString();
    writePresence(root, {
      instance: who.instance, host: who.instance.split(":")[0], sessionId,
      ...(attachmentId ? { attachmentId } : {}),
      state: "live", startedAt: ts, heartbeatAt: ts,
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
      pid: process.pid, startTime, bootId: BOOT, providerTransport: transport,
      ...(evidence ? { providerEvidence: evidence } : {}),
      workspace: { id: workspaceId, path: checkout, host: who.instance.split(":")[0], label: "fixture" }
    });
  }

  const electA = () => conductorFor({ root, workspaceId, workspacePath: mainRepo, gitCommonDir: commonA });
  const electB = () => conductorFor({ root, workspaceId, workspacePath: cloneRepo, gitCommonDir: commonB });
  const electReadOnly = () => conductorFor({ root, workspaceId });

  return { dir, root, mainRepo, cloneRepo, workspaceId, commonA, commonB, store, govDir, file, cutoffFile,
    holder, startTime, seedRaw, resetJournal, livePresence, electA, electB, electReadOnly };
}

// --- Restart regression tests (fleet incident 20/12) ---

test("restart: rc.8 MCP claim (with gitCommonDir) + dir-less rc.8 history rows elect legacy-claim after re-registration", (t) => {
  const f = fixture(t);
  // Fleet journal shape: an older claimant claimed and released through the
  // dir-less rc.8 CLI/release verbs, then the holder claimed via the MCP path.
  f.rc8BareClaim(f.other, "2026-12-20T12:00:00.000Z");
  f.rc8BareRelease(f.other, "2026-12-20T12:30:00.000Z");
  f.rc8McpClaim(f.holder, "2026-12-20T13:08:00.000Z", true);
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);

  captureLegacyClaimCutoff(f.root);

  // Central restart: the same instance re-registers with a new session/attachment.
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");

  // Collect BOTH results before asserting so each field reason is explicitly
  // observed in the RED output (review M1).
  const full = f.electFull();
  const readOnly = f.electReadOnly();
  for (const [label, elected] of [["full opts", full], ["read-only", readOnly]]) {
    assert.equal(elected.conductor, f.holder.instance, `${label}: ${JSON.stringify(elected)}`);
    assert.equal(elected.claimedBy, null, label);
    assert.equal(elected.assurance, "legacy-claim", label);
    assert.equal(elected.providerVerified, false, label);
    assert.equal(elected.reason, undefined, label);
  }
});

test("restart: dir-less rc.8 claim (CLI verb / binding-less MCP claim) elects legacy-claim after re-registration", (t) => {
  const f = fixture(t);
  f.rc8BareClaim(f.holder, "2026-12-20T13:08:00.000Z");
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);

  captureLegacyClaimCutoff(f.root);
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");

  const full = f.electFull();
  const readOnly = f.electReadOnly();
  for (const [label, elected] of [["full opts", full], ["read-only", readOnly]]) {
    assert.equal(elected.conductor, f.holder.instance, `${label}: ${JSON.stringify(elected)}`);
    assert.equal(elected.claimedBy, null, label);
    assert.equal(elected.assurance, "legacy-claim", label);
    assert.equal(elected.providerVerified, false, label);
    assert.equal(elected.reason, undefined, label);
  }
});

test("restart: dir-less rc.8 release cancels a dir-less rc.8 claim (fold must see both rows)", (t) => {
  const f = fixture(t);
  f.rc8BareClaim(f.holder, "2026-12-20T13:08:00.000Z");
  f.rc8BareRelease(f.holder, "2026-12-20T13:30:00.000Z");
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");

  captureLegacyClaimCutoff(f.root);

  const full = f.electFull();
  const readOnly = f.electReadOnly();
  for (const [label, elected] of [["full opts", full], ["read-only", readOnly]]) {
    assert.equal(elected.conductor, null, `${label}: released seat must not elect: ${JSON.stringify(elected)}`);
    assert.equal(elected.claimedBy, null, label);
    assert.equal(elected.reason, undefined, label);
    assert.equal(elected.standing.length, 0, label);
  }
});

test("security: post-cutoff dir-less unverified claim never elects (fail closed)", (t) => {
  const f = fixture(t);
  f.rc8BareClaim(f.holder, "2026-12-20T13:08:00.000Z");
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId);
  captureLegacyClaimCutoff(f.root);
  f.restartPresence(f.holder, "sess:new-2", "att-new-2");
  assert.equal(f.electFull().assurance, "legacy-claim");

  // Post-cutoff unversioned row (rc.8 rollback wrote one) -> journal rejected.
  f.rc8BareClaim(f.other, "2026-12-20T14:00:00.000Z");
  f.livePresence(f.other, "sess:other-2", "att-other-2");
  const full = f.electFull();
  const readOnly = f.electReadOnly();
  for (const [label, elected] of [["full opts", full], ["read-only", readOnly]]) {
    assert.equal(elected.conductor, null, `${label}: post-cutoff unverified claim must not elect`);
    assert.equal(elected.reason, "claim-journal-reconciliation-required", label);
  }
});

test("security: a genuine clone (two live processes, verified claims on different git common dirs) stays ambiguous", (t) => {
  const f = cloneFixture(t);
  // Pre-cutoff dir-less legacy claim in cloneA; holder live in cloneA.
  f.seedRaw({ type: "claim", workspaceId: f.workspaceId, instance: f.holder.instance, at: "2026-12-20T13:08:00.000Z" });
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId, f.mainRepo);
  captureLegacyClaimCutoff(f.root);
  assert.equal(f.electA().assurance, "legacy-claim");

  // Post-cutoff verified v1 claim stamped with cloneB's git common dir (a real
  // second clone of the same repo, same workspaceId) must not elect in cloneA's
  // scope, and the read-only lookup must keep refusing as claim-clone-ambiguous.
  const revision = createHash("sha256").update(readFileSync(f.file)).digest("hex");
  const other = { instance: "claude:other:999999999999", sessionId: "sess:other-2" };
  f.store.registerInstance({
    id: other.instance, instance: other.instance, roles: ["AGENTS"], scopes: [f.workspaceId],
    capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: new Date().toISOString()
  });
  const otherProof = proof(process.pid, f.startTime);
  f.seedRaw({
    version: 1, revision, decisionId: "11111111-1111-4111-8111-111111111111",
    type: "claim", workspaceId: f.workspaceId, gitCommonDir: f.commonB,
    instance: other.instance, at: "2026-12-20T14:00:00.000Z", sessionId: other.sessionId,
    providerEvidence: otherProof
  });
  f.livePresence(other, other.sessionId, undefined, f.cloneRepo, "stdio", otherProof);

  const inScope = f.electA();
  assert.equal(inScope.conductor, f.holder.instance, "legacy seat stays elected in its own clone scope");
  assert.equal(inScope.assurance, "legacy-claim");

  const readOnly = f.electReadOnly();
  assert.equal(readOnly.conductor, null, "read-only lookup over two clone dirs stays ambiguous");
  assert.equal(readOnly.reason, "claim-clone-ambiguous");
});

// --- B1: pre-cutoff rows WITH an explicit gitCommonDir keep strict clone isolation ---

test("B1/P1d: pre-cutoff rc.8 claim stamped with cloneA's gitCommonDir does not elect in cloneB", (t) => {
  const f = cloneFixture(t);
  // rc.8 MCP claim path resolved the binding: the row carries cloneA's dir.
  f.seedRaw({ type: "claim", workspaceId: f.workspaceId, instance: f.holder.instance,
    at: "2026-12-20T13:08:00.000Z", gitCommonDir: f.commonA });
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId, f.mainRepo);
  captureLegacyClaimCutoff(f.root);

  // CloneA's own scoped lookup still elects the legacy seat.
  const inA = f.electA();
  assert.equal(inA.conductor, f.holder.instance, `cloneA must elect: ${JSON.stringify(inA)}`);
  assert.equal(inA.assurance, "legacy-claim");
  assert.equal(inA.claimedBy, null);

  // CloneB's scoped lookup must NOT see cloneA's claim at all.
  const inB = f.electB();
  assert.equal(inB.conductor, null, `cloneB must not elect cloneA's claim: ${JSON.stringify(inB)}`);
  assert.equal(inB.claimedBy, null);
  assert.equal(inB.assurance, undefined);
  assert.equal(inB.standing.length, 0, "cloneB sees zero standing claims");
});

test("B1/P1e: pre-cutoff v1 VERIFIED claim stamped with cloneA does not elect with full claimedBy authority in cloneB", (t) => {
  const f = cloneFixture(t);
  // A pre-cutoff version:1 row (permitted by allowUnversionedAfterV1) with
  // providerEvidence — gitCommonDir is the ONLY clone binding on such a row.
  const revision = createHash("sha256").digest("hex");
  const holderProof = proof(process.pid, f.startTime);
  f.seedRaw({
    version: 1, revision, decisionId: "11111111-1111-4111-8111-111111111111",
    type: "claim", workspaceId: f.workspaceId, gitCommonDir: f.commonA,
    instance: f.holder.instance, at: "2026-12-20T13:08:00.000Z", sessionId: f.holder.sessionId,
    providerEvidence: holderProof
  });
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId, f.mainRepo, "stdio", holderProof);
  captureLegacyClaimCutoff(f.root);

  // CloneA elects with full verified authority.
  const inA = f.electA();
  assert.equal(inA.conductor, f.holder.instance, `cloneA must elect: ${JSON.stringify(inA)}`);
  assert.equal(inA.claimedBy, f.holder.instance, "cloneA gets full claimedBy authority");

  // CloneB must see NOTHING — no election, no claimedBy, no standing.
  const inB = f.electB();
  assert.equal(inB.conductor, null, `cloneB must not elect: ${JSON.stringify(inB)}`);
  assert.equal(inB.claimedBy, null, "cloneB must not get cross-clone claimedBy authority");
  assert.equal(inB.standing.length, 0, "cloneB sees zero standing claims");
});

test("B1/P1f: pre-cutoff release stamped with cloneB does not cancel cloneA's claim", (t) => {
  const f = cloneFixture(t);
  f.seedRaw({ type: "claim", workspaceId: f.workspaceId, instance: f.holder.instance,
    at: "2026-12-20T13:08:00.000Z", gitCommonDir: f.commonA });
  // A release explicitly stamped with cloneB's dir must not reach cloneA's claim.
  f.seedRaw({ type: "release", workspaceId: f.workspaceId, instance: f.holder.instance,
    at: "2026-12-20T13:30:00.000Z", gitCommonDir: f.commonB });
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId, f.mainRepo);
  captureLegacyClaimCutoff(f.root);

  const inA = f.electA();
  assert.equal(inA.conductor, f.holder.instance, `cloneA's claim must survive cloneB's release: ${JSON.stringify(inA)}`);
  assert.equal(inA.assurance, "legacy-claim");
  assert.equal(inA.standing.length, 1);
});

test("B1/P1g: pre-cutoff claim stamped with cloneA does not block cloneB with claim-dormant", (t) => {
  const f = cloneFixture(t);
  f.seedRaw({ type: "claim", workspaceId: f.workspaceId, instance: f.holder.instance,
    at: "2026-12-20T13:08:00.000Z", gitCommonDir: f.commonA });
  // Holder is live in cloneA only; cloneB has no live presence for this instance.
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId, f.mainRepo);
  captureLegacyClaimCutoff(f.root);

  const inB = f.electB();
  assert.equal(inB.conductor, null, `cloneB must not be blocked: ${JSON.stringify(inB)}`);
  assert.notEqual(inB.reason, "claim-dormant", "cloneB must not see cloneA's claim as dormant");
  assert.equal(inB.standing.length, 0, "cloneB sees zero standing claims");
});

test("B1/P1h: reconcileDeadConductorClaim on cloneB does not release cloneA's pre-cutoff v1 claim", (t) => {
  const f = cloneFixture(t);
  // Pre-cutoff v1 claim stamped with cloneA, holder proven dead via stale boot.
  const otherBoot = BOOT === "0f0e0d0c-0b0a-4908-8706-050403020100"
    ? "1f0e0d0c-0b0a-4908-8706-050403020100" : "0f0e0d0c-0b0a-4908-8706-050403020100";
  const revision = createHash("sha256").digest("hex");
  f.seedRaw({
    version: 1, revision, decisionId: "22222222-2222-4222-8222-222222222222",
    type: "claim", workspaceId: f.workspaceId, gitCommonDir: f.commonA,
    instance: f.holder.instance, at: "2026-12-20T13:08:00.000Z", sessionId: f.holder.sessionId,
    providerEvidence: proof(process.pid, f.startTime, { bootId: otherBoot })
  });
  captureLegacyClaimCutoff(f.root);
  const before = readFileSync(f.file, "utf8");

  // Reconcile scoped to cloneB must NOT release cloneA's claim.
  const resultB = reconcileDeadConductorClaim({
    root: f.root, workspaceId: f.workspaceId, workspacePath: f.cloneRepo,
    instance: f.holder.instance, actor: "operator:fixture"
  });
  assert.equal(resultB.released, false, `cloneB reconcile must not release cloneA's claim: ${JSON.stringify(resultB)}`);
  assert.equal(readFileSync(f.file, "utf8"), before, "no journal append from cloneB reconcile");

  // Reconcile scoped to cloneA DOES release (same-clone isolation preserved).
  const resultA = reconcileDeadConductorClaim({
    root: f.root, workspaceId: f.workspaceId, workspacePath: f.mainRepo,
    instance: f.holder.instance, actor: "operator:fixture"
  });
  assert.equal(resultA.released, true, `cloneA reconcile must release: ${JSON.stringify(resultA)}`);
  assert.equal(resultA.proof, "stale-boot");
});

test("B1/read-only: pre-cutoff row with explicit gitCommonDir keeps read-only lookup clone-ambiguous", (t) => {
  const f = cloneFixture(t);
  // Pre-cutoff rc.8 claim stamped with cloneA; holder live in cloneA, a second
  // instance live in cloneB (two live presences in two clones).
  const other = { instance: "claude:other:999999999999", sessionId: "sess:o-1" };
  f.store.registerInstance({
    id: other.instance, instance: other.instance, roles: ["AGENTS"], scopes: [f.workspaceId],
    capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: new Date().toISOString()
  });
  f.seedRaw({ type: "claim", workspaceId: f.workspaceId, instance: f.holder.instance,
    at: "2026-12-20T13:08:00.000Z", gitCommonDir: f.commonA });
  f.livePresence(f.holder, f.holder.sessionId, f.holder.attachmentId, f.mainRepo);
  f.livePresence(other, other.sessionId, undefined, f.cloneRepo);
  captureLegacyClaimCutoff(f.root);

  // Read-only lookup with two live presences in two clones must stay ambiguous:
  // the pre-cutoff row carries an explicit gitCommonDir, so it is NOT wildcard.
  const readOnly = f.electReadOnly();
  assert.equal(readOnly.conductor, null, `read-only must stay ambiguous: ${JSON.stringify(readOnly)}`);
  assert.equal(readOnly.reason, "claim-clone-ambiguous");

  // Each clone's scoped lookup stays isolated.
  const inA = f.electA();
  assert.equal(inA.conductor, f.holder.instance);
  assert.equal(inA.assurance, "legacy-claim");
  const inB = f.electB();
  assert.equal(inB.conductor, null);
  assert.equal(inB.standing.length, 0);
});

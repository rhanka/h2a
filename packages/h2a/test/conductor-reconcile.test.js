import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { conductorFor, createLocalStore, listConductorClaims, runCli, writePresence } from "../dist/index.js";
import { handleConductorClaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readProcessFrame } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { reconcileDeadConductorClaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/reconcile";
import { fixtureCommit } from "./helpers/claim-history.js";

// Well-formed v1 proof values (claimJournal validates formats strictly):
// 64-hex ids, real machine/boot id shapes, numeric namespaces, human class.
// The identity frame MUST match the real current frame (readProcessFrame) or
// classifyDurableProcFrame returns foreign-frame and death is unprovable.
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

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "reconcile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store"), path = join(dir, "main");
  execFileSync("git", ["init", "-q", path], { cwd: dir });
  fixtureCommit(path);
  const workspaceId = durableWorkspaceId(path);
  assert.match(workspaceId, /^ws:[a-f0-9]{64}$/);
  const gitCommonDir = join(path, ".git");
  const store = createLocalStore({ root });
  const file = join(root, "governance", "conductor-claims.jsonl");
  const instance = "claude:pine:aaaaaaaaaaaa";
  const holder = { instance, sessionId: "sess:dead-holder" };
  function seedClaim(evidence, at = "2026-01-01T00:00:00.000Z") {
    mkdirSync(join(root, "governance"), { recursive: true, mode: 0o700 });
    // A v1 claim row exactly as checkConductorClaim writes it: the revision
    // chain starts at the empty-journal hash.
    const revision = createHash("sha256").digest("hex");
    const row = { version: 1, providerEvidence: evidence, decisionId: "11111111-2222-4333-8444-555555555555",
      revision, type: "claim", workspaceId, gitCommonDir, instance, at, sessionId: holder.sessionId };
    writeFileSync(file, JSON.stringify(row) + "\n");
    return row;
  }
  function livePresence(pid = process.pid, startTime = observeProcess(process.pid).startTime, who = instance, sessionId = holder.sessionId) {
    const now = new Date().toISOString();
    store.registerInstance({ id: who, instance: who, roles: ["AGENTS"], scopes: [workspaceId], capabilities: [],
      endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: now });
    writePresence(root, { instance: who, sessionId, state: "live", startedAt: now, heartbeatAt: now,
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [], pid, startTime,
      providerTransport: "stdio", providerEvidence: proof(pid, startTime),
      workspace: { id: workspaceId, path, host: who.split(":")[0], label: "fixture" } });
  }
  // A verified direct-stdio claim call for a live presence, as the MCP handler sees it.
  const claimArgs = (who, sessionId) => [root, { instance: who, workspacePath: path }, {
    provider: s => s.providerEvidence, env: { H2A_SESSION_CLASS: "human" },
    identity: { state: "identity_ready", instance: who, sessionId } }];
  const elect = () => conductorFor({ root, workspaceId, gitCommonDir });
  const reconcile = (overrides = {}) => reconcileDeadConductorClaim({
    root, workspaceId, workspacePath: path, instance, actor: "operator:fixture", ...overrides
  });
  // An operator terminal env: no child/background markers. Tests that exercise
  // marker refusal pass their marker env explicitly; the ambient process env of
  // a test runner may itself carry markers and must not leak into the verb.
  const OPERATOR_ENV = { PATH: process.env.PATH, HOME: process.env.HOME };
  const cli = (args, env = OPERATOR_ENV) => {
    let stdout = "", stderr = "";
    const rc = runCli(["conductor", "reconcile", ...args, "--root", root],
      { stdout: { write: s => stdout += s }, stderr: { write: s => stderr += s }, cwd: () => path },
      { env });
    return { rc, stdout, stderr };
  };
  return { dir, root, path, workspaceId, gitCommonDir, file, instance, holder, seedClaim, livePresence, claimArgs, elect, reconcile, cli };
}

test("a live holder is refused and the journal is untouched", t => {
  const f = fixture(t);
  const startTime = observeProcess(process.pid).startTime;
  f.seedClaim(proof(process.pid, startTime));
  f.livePresence(process.pid, startTime);
  assert.equal(f.elect().claimedBy, f.instance, "fixture must elect the live holder first");
  const before = readFileSync(f.file, "utf8");
  const result = f.reconcile();
  assert.equal(result.released, false);
  assert.equal(result.error, "conductor-claim-live");
  assert.equal(readFileSync(f.file, "utf8"), before, "no journal append for a live holder");
  assert.equal(listConductorClaims(f.root).length, 1);
});

test("a holder whose pid is gone is proven dead and released with one chained event", t => {
  const f = fixture(t);
  // A pid that cannot exist on this boot: far past the pid_max ceiling of a
  // fresh fixture namespace is not portable, so use a pid we spawn and reap.
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  const deadPid = dead.pid ?? 999999;
  // Reap and confirm absence through the same kernel primitive the proof uses.
  const seen = observeProcess(deadPid);
  if (!(seen.absent && seen.visible)) {
    // Fall back to a startTime-mismatch proof on a live pid we control.
    f.seedClaim(proof(process.pid, 1));
    const result = f.reconcile();
    assert.equal(result.released, true, JSON.stringify(result));
    assert.equal(result.proof, "start-time-changed");
  } else {
    f.seedClaim(proof(deadPid, 12345));
    const result = f.reconcile();
    assert.equal(result.released, true, JSON.stringify(result));
    assert.equal(result.proof, "pid-gone");
  }
  const events = listConductorClaims(f.root);
  assert.equal(events.length, 2, "exactly one release event appended");
  const release = events[1];
  assert.equal(release.type, "release");
  assert.equal(release.version, 1);
  assert.equal(release.instance, f.instance);
  assert.equal(release.workspaceId, f.workspaceId);
  assert.equal(release.gitCommonDir, f.gitCommonDir);
  assert.equal(release.sessionId, f.holder.sessionId);
  assert.equal(release.receiver, "operator:fixture");
  assert.ok(release.switchId && release.decisionId, "chained decision ids present");
  // The journal still validates (hash chain intact) and the claim is gone.
  assert.equal(f.elect().claimedBy, null);
  assert.equal(f.elect().standing.length, 0);
});

test("a recycled pid (start time changed) is proven dead", t => {
  const f = fixture(t);
  // Same live pid, but the recorded startTime is not the kernel's: the holder
  // that wrote the claim is not the process now holding that pid.
  f.seedClaim(proof(process.pid, 1));
  const result = f.reconcile();
  assert.equal(result.released, true, JSON.stringify(result));
  assert.equal(result.proof, "start-time-changed");
  assert.equal(listConductorClaims(f.root).length, 2);
});

test("a holder from a previous boot is proven dead", t => {
  const f = fixture(t);
  const otherBoot = BOOT === "0f0e0d0c-0b0a-4908-8706-050403020100"
    ? "1f0e0d0c-0b0a-4908-8706-050403020100" : "0f0e0d0c-0b0a-4908-8706-050403020100";
  f.seedClaim(proof(process.pid, observeProcess(process.pid).startTime, { bootId: otherBoot }));
  const result = f.reconcile();
  assert.equal(result.released, true, JSON.stringify(result));
  assert.equal(result.proof, "stale-boot");
  assert.equal(listConductorClaims(f.root).length, 2);
});

test("unknown liveness fails closed: no proof, no append", t => {
  const f = fixture(t);
  // Legacy pre-#1098 claim: no providerEvidence at all, so death is unprovable.
  mkdirSync(join(f.root, "governance"), { recursive: true, mode: 0o700 });
  writeFileSync(f.file, JSON.stringify({ type: "claim", workspaceId: f.workspaceId, instance: f.instance,
    at: "2026-01-01T00:00:00.000Z", gitCommonDir: f.gitCommonDir }) + "\n");
  const before = readFileSync(f.file, "utf8");
  const result = f.reconcile();
  assert.equal(result.released, false);
  assert.equal(result.error, "conductor-claim-liveness-unknown");
  assert.equal(readFileSync(f.file, "utf8"), before);
  assert.equal(listConductorClaims(f.root).length, 1);
});

test("no standing claim for the instance refuses without writing", t => {
  const f = fixture(t);
  const result = f.reconcile();
  assert.equal(result.released, false);
  assert.equal(result.error, "no-standing-claim");
  assert.equal(listConductorClaims(f.root).length, 0);
});

test("a concurrent revision change fails closed (claim-revision-changed)", t => {
  const f = fixture(t);
  f.seedClaim(proof(process.pid, 1));
  // Mutate the journal between the read and the locked write by appending a
  // second valid row through the public seam, then reconcile must refuse.
  const first = readFileSync(f.file, "utf8");
  const result = f.reconcile({
    // Test seam: a hook that appends a competing event after the initial read.
    beforeAppend: () => {
      const hash = createHash("sha256").update(first).digest("hex");
      const row = { version: 1, decisionId: "22222222-2222-4333-8444-555555555555", revision: hash,
        type: "release", workspaceId: f.workspaceId, gitCommonDir: f.gitCommonDir, instance: f.instance,
        at: "2026-01-01T00:00:01.000Z", sessionId: f.holder.sessionId,
        receiver: "operator:competitor", switchId: "competitor-switch" };
      writeFileSync(f.file, first + JSON.stringify(row) + "\n");
    }
  });
  assert.equal(result.released, false);
  assert.equal(result.error, "claim-revision-changed");
  // The competitor's row is the only append; ours never landed.
  const events = listConductorClaims(f.root);
  assert.equal(events.length, 2);
  assert.equal(events[1].receiver, "operator:competitor");
});

test("workspaceId-only reconcile refuses an ambiguous clone (review m-2)", t => {
  const f = fixture(t);
  f.seedClaim(proof(process.pid, 1));
  // A second clone of the same repo shares the workspaceId but has its own
  // git common dir; a workspaceId-only reconcile cannot prove which clone the
  // claim belongs to and must refuse instead of releasing across clones.
  const clone = join(f.dir, "clone");
  execFileSync("git", ["clone", "-q", "--local", f.path, clone], { cwd: f.dir });
  const otherDir = join(clone, ".git");
  const first = readFileSync(f.file, "utf8");
  const revision = createHash("sha256").update(first).digest("hex");
  const row = { version: 1, decisionId: "55555555-5555-4555-8444-555555555555", revision,
    type: "claim", workspaceId: f.workspaceId, gitCommonDir: otherDir, instance: "claude:pine:dddddddddddd",
    at: "2026-01-01T00:00:02.000Z", sessionId: "sess:other-clone" };
  writeFileSync(f.file, first + JSON.stringify(row) + "\n");
  // No workspacePath: the workspaceId alone spans two git common dirs.
  const result = f.reconcile({ workspacePath: undefined });
  assert.equal(result.released, false);
  assert.equal(result.error, "claim-clone-ambiguous");
  assert.equal(listConductorClaims(f.root).length, 2, "no release appended across clones");
});

test("an uninitialized store reports claim-journal-unavailable (review m-5)", t => {
  const f = fixture(t);
  f.seedClaim(proof(process.pid, 1));
  // Remove the registry dir so the registry lock cannot be created: the store
  // is unavailable, not a torn journal needing reconciliation.
  rmSync(join(f.root, "registry"), { recursive: true, force: true });
  const result = f.reconcile();
  assert.equal(result.released, false);
  assert.equal(result.error, "claim-journal-unavailable");
  assert.equal(listConductorClaims(f.root).length, 1);
});

test("CLI: h2a conductor reconcile --release-dead releases a proven-dead claim", t => {
  const f = fixture(t);
  f.seedClaim(proof(process.pid, 1));
  const denied = f.cli(["--workspace", f.path, "--instance", f.instance]);
  assert.equal(denied.rc, 1, "without --release-dead the verb refuses");
  assert.match(denied.stderr, /--release-dead/);
  assert.equal(listConductorClaims(f.root).length, 1);
  const out = f.cli(["--workspace", f.path, "--instance", f.instance, "--release-dead"]);
  assert.equal(out.rc, 0, out.stderr);
  const result = JSON.parse(out.stdout);
  assert.equal(result.released, true);
  assert.equal(listConductorClaims(f.root).length, 2);
  assert.equal(f.elect().claimedBy, null);
});

test("CLI: a live holder is refused with exit 2 and no append", t => {
  const f = fixture(t);
  const startTime = observeProcess(process.pid).startTime;
  f.seedClaim(proof(process.pid, startTime));
  f.livePresence(process.pid, startTime);
  const out = f.cli(["--workspace", f.path, "--instance", f.instance, "--release-dead"]);
  assert.equal(out.rc, 2, out.stdout + out.stderr);
  const result = JSON.parse(out.stdout);
  assert.equal(result.released, false);
  assert.equal(result.error, "conductor-claim-live");
  assert.equal(listConductorClaims(f.root).length, 1);
});

test("after reconcile, a verified direct-stdio session can claim cleanly", t => {
  const f = fixture(t);
  f.seedClaim(proof(process.pid, 1));
  const released = f.reconcile();
  assert.equal(released.released, true, JSON.stringify(released));
  // The deadlock from handlers.ts:1399 (before.reason aborts any re-claim) is
  // gone: the election no longer reports claim-dormant for the old holder.
  const elect = f.elect();
  assert.equal(elect.reason, undefined, JSON.stringify(elect));
  assert.equal(elect.standing.length, 0);
  // B-1: the reconcile release row carries receiver/switchId (claimJournal
  // requires them on v1 releases), but it is an operator dead-claim release,
  // NOT a handover transfer reservation: a verified direct-stdio session must
  // be able to claim the vacancy cleanly through handleConductorClaim.
  const claimer = "claude:pine:bbbbbbbbbbbb", sessionId = "sess:claimer";
  const startTime = observeProcess(process.pid).startTime;
  f.livePresence(process.pid, startTime, claimer, sessionId);
  const claimed = handleConductorClaim(...f.claimArgs(claimer, sessionId));
  assert.equal(claimed.error, undefined, JSON.stringify(claimed));
  assert.equal(claimed.claimedBy, claimer);
  assert.equal(f.elect().claimedBy, claimer);
});

test("an attended agent-switch release still reserves the vacancy (transfer reservation intact)", t => {
  const f = fixture(t);
  f.seedClaim(proof(process.pid, 1));
  // An attended handover release row exactly as checkConductorClaim writes it
  // for a transfer: receiver is the target instance, switchId is the handover
  // id (a plain UUID, never "reconcile-"-prefixed).
  const first = readFileSync(f.file, "utf8");
  const revision = createHash("sha256").update(first).digest("hex");
  const row = { version: 1, decisionId: "33333333-3333-4333-8444-555555555555", revision,
    type: "release", workspaceId: f.workspaceId, gitCommonDir: f.gitCommonDir, instance: f.instance,
    at: "2026-01-01T00:00:01.000Z", sessionId: f.holder.sessionId,
    receiver: "muse:oak:cccccccccccc", switchId: "44444444-4444-4444-8444-555555555555" };
  writeFileSync(f.file, first + JSON.stringify(row) + "\n");
  const claimer = "claude:pine:bbbbbbbbbbbb", sessionId = "sess:claimer";
  const startTime = observeProcess(process.pid).startTime;
  f.livePresence(process.pid, startTime, claimer, sessionId);
  const claimed = handleConductorClaim(...f.claimArgs(claimer, sessionId));
  assert.match(claimed.error, /claim-transfer-reserved/);
  assert.equal(listConductorClaims(f.root).length, 2, "no claim appended while the transfer is reserved");
});

test("CLI: reconcile refuses delegated child and background session markers (review M-1)", t => {
  const f = fixture(t);
  f.seedClaim(proof(process.pid, 1));
  for (const env of [{ H2A_JOB_ID: "job:1" }, { REMOTE_JOB_ID: "remote:1" },
    { CLAUDE_CODE_CHILD_SESSION: "1" }, { H2A_SUBAGENT: "1" }, { H2A_SESSION_CLASS: "background" }]) {
    const out = f.cli(["--workspace", f.path, "--instance", f.instance, "--release-dead"], env);
    assert.equal(out.rc, 2, JSON.stringify({ env, out }));
    assert.match(out.stderr, /subagent-forbidden/);
    assert.equal(listConductorClaims(f.root).length, 1, `no append under ${JSON.stringify(env)}`);
  }
  // An operator terminal (no markers) still reconciles.
  const out = f.cli(["--workspace", f.path, "--instance", f.instance, "--release-dead"], {});
  assert.equal(out.rc, 0, out.stderr);
  assert.equal(listConductorClaims(f.root).length, 2);
});

test("CLI: --release-dead must be exactly true (review m-1)", t => {
  const f = fixture(t);
  f.seedClaim(proof(process.pid, 1));
  for (const value of ["false", "0", "yes"]) {
    const out = f.cli(["--workspace", f.path, "--instance", f.instance, "--release-dead", value]);
    assert.equal(out.rc, 1, JSON.stringify({ value, out }));
    assert.equal(listConductorClaims(f.root).length, 1, `no append for --release-dead ${value}`);
  }
  const out = f.cli(["--workspace", f.path, "--instance", f.instance, "--release-dead"]);
  assert.equal(out.rc, 0, out.stderr);
  assert.equal(listConductorClaims(f.root).length, 2);
});

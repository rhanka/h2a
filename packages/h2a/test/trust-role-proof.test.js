/**
 * #913 increment 3 — conductor-role proof (§1) and supersession guard.
 *
 * RED coverage for: concurrent fork, clean respawn, recycled PID, foreign
 * bootId, missing startTime, background/child/H2A_INSTANCE hygiene,
 * worktree claim, duplicate presence, MCP sessionId binding, and the
 * handleConductorClaim gate (caller match, main-root presence, gitCommonDir
 * stamp). The review-fix section at the end covers the NO-GO findings on
 * 2a0669ae75: B1-B6 and M1-M3 (two-clone isolation, #936 stop-then-resume,
 * claim-gate bypasses, central-MCP env, incarnation/m2 edge cases).
 * The trailing G1 section, inherited from 3a, pins the kernel /proc
 * discriminator on real process topologies.
 * Fictitious instances/repos only; live pids are short-lived node children
 * spawned by this file and always reaped.
 */
import { fixtureAttachment, fixtureProvider, fixtureCommit, seedClaimHistory, seedVerifiedClaim } from "./helpers/claim-history.js";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createLocalStore, createMcpServer } from "../dist/index.js";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { readBootId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/proc-identity";
import { listConductorClaims } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/claims";
import { conductorFor } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/conductor";
import { hasCloserConductor } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/vibe-delegation";
import { legacyPathWorkspaceId, resolveLocalRepoBinding } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import {
  listPresence,
  readPresence,
  writePresenceSuperseding,
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { handleConductorClaim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";
import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { verifyConductorRoleProofSync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/trust/role-proof";

const MACHINE = "0123456789abcdef0123456789abcdef";
const INSTANCE = "claude:conductor:aaaaaaaaaaaa";
const OTHER = "codex:rival:bbbbbbbbbbbb";
const RESUMED = "codex:resumed:cccccccccccc";
const FOREIGN_BOOT = "11111111-2222-4333-8444-555555555555";
const REAL_BOOT = readBootId();
const NOW = () => new Date().toISOString();

function scrubbedGitEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) out[k] = v;
  out.LC_ALL = "C";
  return out;
}

function git(cwd, ...args) {
  const res = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: scrubbedGitEnv(), timeout: 10_000 });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet");
  fixtureCommit(dir, "fixture");
  writeFileSync(join(dir, "seed.txt"), "fixture\n");
  git(dir, "add", "seed.txt");
  fixtureCommit(dir, "seed");
  return realpathSync(dir);
}

function spawnAlive(t) {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore" });
  const startTime = observeProcess(child.pid).startTime;
  assert.ok(Number.isSafeInteger(startTime), "child startTime observable");
  t.after(() => { try { child.kill("SIGKILL"); } catch { /* already gone */ } });
  return { pid: child.pid, startTime, child };
}

async function deadProcess() {
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"], { stdio: "ignore" });
  const startTime = observeProcess(child.pid).startTime;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  return { pid: child.pid, startTime };
}

function row(overrides = {}) {
  return {
    sessionId: "sess:main",
    instance: INSTANCE,
    startedAt: NOW(),
    heartbeatAt: NOW(),
    state: "live",
    interests: { scopes: [], negotiations: [] },
    subscribedTopics: [],
    ...overrides,
  };
}

function presencePath(root, sessionId) {
  return join(root, "presence", `${sessionId.replace(/[:/\\<>"|?*]+/g, "__")}.json`);
}

function writeRow(root, session) {
  mkdirSync(join(root, "presence"), { recursive: true });
  writeFileSync(presencePath(root, session.sessionId), `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 });
}

/** Fixtures never live under the OS temp dir: the role proof refuses such a
 * store root (#913 §1.2), so a fixture there could only test the refusal. */
const STATE_ROOT = process.env.H2A_TEST_STATE_ROOT?.trim() || join(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", ".."), "tmp");

function fixture(t) {
  const base = join(STATE_ROOT, "trust-role-proof");
  mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, "inc3-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = initRepo(join(dir, "repo"));
  const root = join(repo, ".h2a");
  createLocalStore({ root });
  const binding = resolveLocalRepoBinding(repo, MACHINE);
  assert.ok(binding && !binding.isLinkedWorktree, "main-root binding");
  return { dir, repo, root, binding };
}

function liveMainRow(fx, alive, overrides = {}) {
  const inst = overrides.instance ?? INSTANCE;
  const attachment = Object.hasOwn(overrides, "providerTransport") || Object.hasOwn(overrides, "providerEvidence")
    ? {}
    : fixtureAttachment(inst);
  return row({
    ...attachment,
    pid: alive.pid,
    startTime: alive.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "claude", label: "main" },
    ...overrides,
  });
}

function seedClaim(fx, instance = INSTANCE, sessionId = "sess:main") {
  seedVerifiedClaim(fx.root, {
    type: "claim",
    workspaceId: fx.binding.workspaceId,
    instance,
    sessionId,
    at: new Date().toISOString(),
    gitCommonDir: fx.binding.gitCommonDir,
  });
}

/** The handler falls back to the ambient env; this suite may itself run inside a
 * background h2a session, so pin an empty env unless a case supplies one. */
function claim(root, args, options = {}) {
  return handleConductorClaim(root, args, { provider: fixtureProvider, env: { H2A_SESSION_CLASS: "human" }, identity: { state: "identity_ready", instance: args.instance, sessionId: "sess:main" }, ...options });
}

function mcpInput(fx, overrides = {}) {
  return {
    root: fx.root,
    instance: INSTANCE,
    channel: "mcp",
    sessionId: "sess:main",
    env: {},
    machineId: MACHINE,
    ...overrides,
  };
}

function cliInput(fx, overrides = {}) {
  return {
    root: fx.root,
    instance: INSTANCE,
    channel: "cli",
    env: { PATH: process.env.PATH, H2A_SESSION_CLASS: "human", H2A_INSTANCE: INSTANCE },
    machineId: MACHINE,
    ownsSession: (s) => s.sessionId === "sess:main",
    proveLocalKey: () => true,
    ...overrides,
  };
}

test("verifier MCP happy path: live main-root claimed presence proves the conductor role", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  const result = verifyConductorRoleProofSync(mcpInput(fx));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.incarnation, {
    instance: INSTANCE,
    sessionId: "sess:main",
    bootId: REAL_BOOT,
    pid: alive.pid,
    startTime: alive.startTime,
    nativePtySession: undefined,
    cliPid: undefined,
  });
  assert.equal(result.binding.gitCommonDir, fx.binding.gitCommonDir);
  assert.equal(result.binding.isLinkedWorktree, false);
});

test("verifier CLI happy path: inside-session env, owner match and key proof", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  const result = verifyConductorRoleProofSync(cliInput(fx));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.incarnation.sessionId, "sess:main");
});

test("verifier rejects a subagent (~) instance before any presence read", (t) => {
  const fx = fixture(t);
  const result = verifyConductorRoleProofSync(mcpInput(fx, { instance: `${INSTANCE}~sub` }));
  assert.deepEqual([result.ok, result.code], [false, "trust-caller-subagent-forbidden"]);
});

test("verifier rejects background and child-session CLI callers", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  const background = verifyConductorRoleProofSync(cliInput(fx, {
    env: { PATH: process.env.PATH, H2A_SESSION_CLASS: "background", H2A_INSTANCE: INSTANCE },
  }));
  assert.deepEqual([background.ok, background.code], [false, "trust-caller-subagent-forbidden"]);
  for (const marker of ["H2A_JOB_ID", "REMOTE_JOB_ID", "CLAUDE_CODE_CHILD_SESSION", "H2A_SUBAGENT"]) {
    const env = { PATH: process.env.PATH, H2A_SESSION_CLASS: "human", H2A_INSTANCE: INSTANCE, [marker]: "1" };
    const result = verifyConductorRoleProofSync(cliInput(fx, { env }));
    assert.deepEqual([result.ok, result.code], [false, "trust-caller-subagent-forbidden"], marker);
  }
});

test("verifier CLI requires inside-session env, matching H2A_INSTANCE and key proof", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  const outside = verifyConductorRoleProofSync(cliInput(fx, { env: { PATH: process.env.PATH, H2A_INSTANCE: INSTANCE } }));
  assert.deepEqual([outside.ok, outside.code], [false, "trust-caller-unverified"]);
  const wrongInstance = verifyConductorRoleProofSync(cliInput(fx, {
    env: { PATH: process.env.PATH, H2A_SESSION_CLASS: "human", H2A_INSTANCE: OTHER },
  }));
  assert.deepEqual([wrongInstance.ok, wrongInstance.code], [false, "trust-caller-unverified"]);
  const noKey = verifyConductorRoleProofSync(cliInput(fx, { proveLocalKey: undefined }));
  assert.deepEqual([noKey.ok, noKey.code], [false, "trust-caller-unverified"]);
  const badKey = verifyConductorRoleProofSync(cliInput(fx, { proveLocalKey: () => false }));
  assert.deepEqual([badKey.ok, badKey.code], [false, "trust-caller-unverified"]);
  const notOwned = verifyConductorRoleProofSync(cliInput(fx, { ownsSession: () => false }));
  assert.deepEqual([notOwned.ok, notOwned.code], [false, "trust-caller-unverified"]);
});

test("verifier MCP requires the caller's sessionId to be the live presence session", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  const missing = verifyConductorRoleProofSync(mcpInput(fx, { sessionId: undefined }));
  assert.deepEqual([missing.ok, missing.code], [false, "trust-caller-unverified"]);
  const wrong = verifyConductorRoleProofSync(mcpInput(fx, { sessionId: "sess:other" }));
  assert.deepEqual([wrong.ok, wrong.code], [false, "trust-caller-unverified"]);
});

test("verifier requires exactly one live presence for the instance", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:second" }));
  const dup = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([dup.ok, dup.code], [false, "trust-presence-not-live"]);
});

test("verifier rejects recycled pid, foreign bootId and dead pid rows as not-live", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  seedClaim(fx);
  writeRow(fx.root, liveMainRow(fx, alive, { startTime: alive.startTime + 999_999 }));
  const recycled = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([recycled.ok, recycled.code], [false, "trust-presence-not-live"]);
  rmSync(presencePath(fx.root, "sess:main"));
  writeRow(fx.root, liveMainRow(fx, alive, { bootId: FOREIGN_BOOT }));
  const foreign = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([foreign.ok, foreign.code], [false, "trust-presence-not-live"]);
});

test("verifier fails closed on missing pid/startTime/bootId on Linux", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  seedClaim(fx);
  for (const drop of ["startTime", "bootId", "pid"]) {
    const session = liveMainRow(fx, alive);
    delete session[drop];
    writeRow(fx.root, session);
    const result = verifyConductorRoleProofSync(mcpInput(fx));
    assert.deepEqual([result.ok, result.code], [false, "trust-presence-unproven"], drop);
    rmSync(presencePath(fx.root, "sess:main"));
  }
});

test("TRUST_NOT_MAIN_ROOT_NAMES_TOPLEVEL_AND_CORE_WORKTREE_SOURCE", (t) => {
  const fx = fixture(t);
  writeRow(fx.root, liveMainRow(fx, spawnAlive(t)));
  const redirected = join(fx.dir, "other checkout");
  mkdirSync(redirected);
  // Relative to .git, so the configured value differs from the resolved toplevel.
  const value = "../../other checkout";
  git(fx.repo, "config", "--local", "core.worktree", value);
  assert.equal(git(fx.repo, "rev-parse", "--show-toplevel"), redirected);
  const proof = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([proof.ok, proof.code], [false, "trust-not-main-root"]);
  const refused = claim(fx.root, { instance: INSTANCE, workspacePath: fx.repo, workspaceId: fx.binding.workspaceId });
  assert.match(refused.error, /trust-not-main-root/);
  assert.deepEqual(listConductorClaims(fx.root), []);
  for (const message of [proof.message, refused.error]) {
    for (const detail of [
      `repoMainRoot=${redirected}`, `presencePath=${fx.repo}`, `cwd=${process.cwd()}`,
      "isLinkedWorktree=false", `toplevel=${redirected}`, `core.worktree=${value}`,
      `source=${join(fx.repo, ".git", "config")}`,
    ]) assert.ok(message.includes(detail), `missing ${detail} in ${message}`);
  }
  assert.ok(refused.error.includes(`claimPath=${fx.repo}`));
});

test("a deleted core.worktree still names the setting when Git cannot resolve the root", (t) => {
  const fx = fixture(t);
  writeRow(fx.root, liveMainRow(fx, spawnAlive(t)));
  const missing = join(fx.dir, "deleted");
  git(fx.repo, "config", "--local", "core.worktree", missing);
  const proof = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([proof.ok, proof.code], [false, "trust-not-main-root"]);
  assert.ok(proof.message.includes(`core.worktree=${missing}`));
  assert.ok(proof.message.includes(`source=${join(fx.repo, ".git", "config")}`));
});

test("main-root diagnostics name the included config that supplied core.worktree", (t) => {
  const fx = fixture(t);
  // Git can report an included value without using it during repository discovery.
  // A subdirectory presence ensures refusal independently of that behavior.
  const subdir = join(fx.repo, "subdir");
  mkdirSync(subdir);
  writeRow(fx.root, liveMainRow(fx, spawnAlive(t), {
    workspace: { id: fx.binding.workspaceId, path: subdir, host: "claude", label: "subdir" },
  }));
  const source = join(fx.dir, "checkout settings");
  const target = join(fx.dir, "redirected");
  mkdirSync(target);
  git(fx.repo, "config", "--file", source, "core.worktree", target);
  git(fx.repo, "config", "--local", "include.path", source);
  const proof = verifyConductorRoleProofSync(mcpInput(fx));
  assert.equal(proof.code, "trust-not-main-root");
  assert.ok(proof.message.includes(`source=${source}`));
  assert.ok(proof.message.includes(`core.worktree=${target}`));
});

test("main-root diagnostics keep path ends on one line and omit unrelated config and environment", (t) => {
  const fx = fixture(t);
  writeRow(fx.root, liveMainRow(fx, spawnAlive(t)));
  const missing = join("..", "start\n", "x".repeat(200), "y".repeat(200), "end");
  git(fx.repo, "config", "--local", "fixture.unrelated", "config-sentinel");
  git(fx.repo, "config", "--local", "core.worktree", missing);
  const proof = verifyConductorRoleProofSync(mcpInput(fx, { env: { UNRELATED: "env-sentinel" } }));
  assert.equal(proof.code, "trust-not-main-root");
  assert.ok(proof.message.includes("core.worktree=../start?"));
  assert.match(proof.message, /….*end/);
  assert.doesNotMatch(proof.message, /[\r\n]|sentinel|x{200}/);
  assert.ok(proof.message.length <= 2048);
});

test("a main-root presence still claims and proves its role without refusal diagnostics", (t) => {
  const fx = fixture(t);
  writeRow(fx.root, liveMainRow(fx, spawnAlive(t), fixtureAttachment(INSTANCE)));
  const accepted = claim(fx.root, { instance: INSTANCE, workspacePath: fx.repo });
  assert.equal(accepted.claimedBy, INSTANCE);
  const proof = verifyConductorRoleProofSync(mcpInput(fx));
  assert.equal(proof.ok, true);
  assert.deepEqual(proof.binding, fx.binding);
});

test("verifier rejects a worktree presence as not main-root", (t) => {
  const fx = fixture(t);
  const wt = join(fx.repo, "tmp-wt");
  git(fx.repo, "worktree", "add", "--quiet", wt, "HEAD");
  const wtBinding = resolveLocalRepoBinding(wt, MACHINE);
  assert.ok(wtBinding?.isLinkedWorktree, "linked worktree binding");
  const alive = spawnAlive(t);
  writeRow(fx.root, row({
    pid: alive.pid,
    startTime: alive.startTime,
    bootId: REAL_BOOT,
    workspace: { id: wtBinding.workspaceId, path: wt, host: "claude", label: "wt" },
  }));
  seedClaimHistory(fx.root, {
    type: "claim", workspaceId: wtBinding.workspaceId, instance: INSTANCE,
    at: new Date().toISOString(), gitCommonDir: wtBinding.gitCommonDir,
  });
  const result = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([result.ok, result.code], [false, "trust-not-main-root"]);
  assert.ok(result.message.includes(`repoMainRoot=${fx.repo}`));
  assert.ok(result.message.includes(`toplevel=${wt}`));
  assert.match(result.message, /isLinkedWorktree=true/);
  assert.doesNotMatch(result.message, /core\.worktree/);
});

test("verifier rejects unclaimed and rival-claimed conductors, and duplicate names", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  const unclaimed = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([unclaimed.ok, unclaimed.code], [false, "trust-not-conductor"]);
  seedClaim(fx, OTHER);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:rival", instance: OTHER }));
  const rival = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([rival.ok, rival.code], [false, "trust-not-conductor"]);
  rmSync(presencePath(fx.root, "sess:rival"));
  rmSync(presencePath(fx.root, "sess:main"));
  rmSync(join(fx.root, "governance", "conductor-claims.jsonl"));
  seedClaim(fx, INSTANCE, "sess:named");
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:named", instance: INSTANCE, name: "boss" }));
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:named2", instance: OTHER, name: "boss" }));
  const dupName = verifyConductorRoleProofSync(mcpInput(fx, { sessionId: "sess:named" }));
  assert.deepEqual([dupName.ok, dupName.code], [false, "trust-presence-duplicate"]);
});

test("verifier blocks another instance elected at the same main root under a legacy id", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  const legacyId = legacyPathWorkspaceId(fx.repo);
  writeRow(fx.root, liveMainRow(fx, alive, {
    sessionId: "sess:legacy",
    instance: OTHER,
    workspace: { id: legacyId, path: fx.repo, host: "codex", label: "main" },
  }));
  seedClaimHistory(fx.root, {
    type: "claim", workspaceId: legacyId, instance: OTHER, at: new Date().toISOString(),
  });
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  const result = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([result.ok, result.code], [false, "trust-not-conductor"]);
});

function successorRow(fx, overrides = {}) {
  return row({
    ...fixtureAttachment(overrides.instance ?? INSTANCE),
    sessionId: "sess:new",
    pid: process.pid,
    startTime: observeProcess(process.pid).startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "claude", label: "main" },
    ...overrides,
  });
}

test("publishLocked: live foreign owner blocks supersession (concurrent fork)", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:old" }));
  const result = writePresenceSuperseding(fx.root, successorRow(fx));
  assert.equal(result.liveConflict, "sess:old");
  assert.deepEqual(result.superseded, []);
  assert.ok(readPresence(fx.root, "sess:old"), "original row kept");
  assert.equal(readPresence(fx.root, "sess:new"), undefined, "fork row never published");
});

test("publishLocked: live foreign pid without startTime also conflicts (fail closed)", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  const legacy = liveMainRow(fx, alive, { sessionId: "sess:old" });
  delete legacy.startTime;
  delete legacy.bootId;
  writeRow(fx.root, legacy);
  const result = writePresenceSuperseding(fx.root, successorRow(fx));
  assert.equal(result.liveConflict, "sess:old");
  assert.deepEqual(result.superseded, []);
  assert.ok(readPresence(fx.root, "sess:old"));
});

test("publishLocked: clean respawn supersedes a dead owner and keeps its claim", async (t) => {
  const fx = fixture(t);
  const dead = await deadProcess();
  writeRow(fx.root, liveMainRow(fx, dead, { sessionId: "sess:old" }));
  seedClaim(fx, INSTANCE, "sess:new");
  const result = writePresenceSuperseding(fx.root, successorRow(fx));
  assert.equal(result.liveConflict, undefined);
  assert.deepEqual(result.superseded, ["sess:old"]);
  assert.equal(readPresence(fx.root, "sess:old"), undefined);
  assert.ok(readPresence(fx.root, "sess:new"));
  const elected = conductorFor({ root: fx.root, workspaceId: fx.binding.workspaceId, gitCommonDir: fx.binding.gitCommonDir });
  assert.equal(elected.claimedBy, INSTANCE);
  assert.equal(elected.conductor, INSTANCE);
});

test("publishLocked: recycled pid and foreign bootId rows are dead incarnations", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:old", startTime: alive.startTime + 999_999 }));
  const recycled = writePresenceSuperseding(fx.root, successorRow(fx));
  assert.equal(recycled.liveConflict, undefined);
  assert.deepEqual(recycled.superseded, ["sess:old"]);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:old2", bootId: FOREIGN_BOOT }));
  const foreign = writePresenceSuperseding(fx.root, successorRow(fx, { sessionId: "sess:new2" }));
  assert.equal(foreign.liveConflict, undefined);
  // Foreign-boot rows are already invisible to listPresence: never a conflict;
  // the earlier successor (same process) is the only superseded row.
  assert.deepEqual(foreign.superseded, ["sess:new"]);
  assert.ok(readPresence(fx.root, "sess:new2"));
});

test("publishLocked: same-process reconnect still supersedes its own row", (t) => {
  const fx = fixture(t);
  writeRow(fx.root, successorRow(fx, { sessionId: "sess:old" }));
  const result = writePresenceSuperseding(fx.root, successorRow(fx));
  assert.equal(result.liveConflict, undefined);
  assert.deepEqual(result.superseded, ["sess:old"]);
  assert.ok(readPresence(fx.root, "sess:new"));
});

test("SessionRegistry.open fails with session_concurrent_instance_conflict on a live fork", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:old" }));
  const registry = new SessionRegistry(fx.root, { autoHeartbeat: false });
  t.after(() => registry.closeAll());
  assert.throws(
    () => registry.open({
      instance: INSTANCE,
      pid: process.pid,
      startTime: observeProcess(process.pid).startTime,
      workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "claude", label: "main" },
    }),
    /session_concurrent_instance_conflict/,
  );
  assert.ok(readPresence(fx.root, "sess:old"), "original row kept after refused open");
});

test("handleConductorClaim: main-root claim stamps gitCommonDir and elects the caller", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, fixtureAttachment(INSTANCE)));
  const result = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(result.conductor, INSTANCE);
  assert.equal(result.claimedBy, INSTANCE);
  const claims = listConductorClaims(fx.root).filter((c) => c.type === "claim");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].gitCommonDir, fx.binding.gitCommonDir);
});

test("handleConductorClaim gate: ~, background, caller mismatch, missing presence, worktree", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  const tilde = claim(fx.root, { instance: `${INSTANCE}~sub`, workspaceId: fx.binding.workspaceId });
  assert.match(tilde.error, /trust-caller-subagent-forbidden/);
  const background = claim(
    fx.root,
    { instance: INSTANCE, workspaceId: fx.binding.workspaceId },
    { env: { H2A_SESSION_CLASS: "background" } },
  );
  assert.match(background.error, /trust-caller-subagent-forbidden/);
  const mismatch = claim(
    fx.root,
    { instance: INSTANCE, workspaceId: fx.binding.workspaceId },
    { identity: { instance: OTHER } },
  );
  assert.match(mismatch.error, /trust-caller-unverified/);
  const wt = join(fx.repo, "tmp-wt");
  git(fx.repo, "worktree", "add", "--quiet", wt, "HEAD");
  const wtClaim = claim(fx.root, { instance: INSTANCE, workspacePath: wt });
  assert.match(wtClaim.error, /trust-not-main-root/);
  assert.ok(wtClaim.error.includes(`presencePath=${fx.repo}`));
  assert.ok(wtClaim.error.includes(`claimPath=${wt}`));
  const explicit = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId, workspacePath: wt });
  assert.match(explicit.error, /trust-not-main-root/);
  assert.ok(explicit.error.includes(`presencePath=${fx.repo}`));
  assert.ok(explicit.error.includes(`claimPath=${wt}`));
  assert.match(explicit.error, /isLinkedWorktree=true/);
  const fx2 = fixture(t);
  const ghost = claim(fx2.root, { instance: INSTANCE, workspacePath: fx2.repo });
  assert.match(ghost.error, /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended on refusal");
  assert.deepEqual(listConductorClaims(fx2.root), [], "no claim appended without presence");
});

test("hasCloserConductor is exported and detects an elected conductor between ancestor and main", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:inner", instance: OTHER }));
  seedClaim(fx, OTHER, "sess:inner");
  const live = listPresence(fx.root, { sweep: false });
  const ancestor = join(fx.dir, "repo").replace(/\/repo$/, "");
  assert.equal(ancestor, fx.dir);
  assert.equal(hasCloserConductor(fx.root, live, fx.dir, fx.repo, INSTANCE), true);
  assert.equal(hasCloserConductor(fx.root, live, fx.dir, fx.repo, OTHER), false);
});

// ---------------------------------------------------------------------------
// Review of 2a0669ae75 (NO-GO): B1-B6 and M1-M3 regressions.
// ---------------------------------------------------------------------------

/** Clone A (`fx.repo`) plus a second local clone of it: same root commit, so the
 * same durable workspace id, but a distinct git common dir (#911 isolation). */
function clonePair(t) {
  const fx = fixture(t);
  git(fx.dir, "clone", "--quiet", fx.repo, join(fx.dir, "repo-b"));
  const repoB = realpathSync(join(fx.dir, "repo-b"));
  const bindingB = resolveLocalRepoBinding(repoB, MACHINE);
  assert.ok(bindingB && !bindingB.isLinkedWorktree, "clone B binding");
  assert.equal(bindingB.workspaceId, fx.binding.workspaceId, "clones share a workspace id");
  assert.notEqual(bindingB.gitCommonDir, fx.binding.gitCommonDir, "clones keep distinct common dirs");
  return { ...fx, repoB, bindingB };
}

function registryRequest(fx, overrides = {}) {
  return {
    sessionId: "sess:main",
    instance: INSTANCE,
    pid: process.pid,
    startTime: observeProcess(process.pid).startTime,
    workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "claude", label: "main" },
    ...overrides,
  };
}

test("B1: reassertPresence reports no repair and retires when a live sibling owns the row", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  const registry = new SessionRegistry(fx.root, { autoHeartbeat: false });
  t.after(() => registry.closeAll());
  registry.open(registryRequest(fx));
  rmSync(presencePath(fx.root, "sess:main"));
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:rival" }));
  const result = registry.reassertPresence("sess:main");
  assert.equal(result.repaired, false, "a refused write is not a repair");
  assert.equal(readPresence(fx.root, "sess:main"), undefined, "nothing written");
  assert.equal(readPresence(fx.root, "sess:rival")?.sessionId, "sess:rival", "live sibling kept");
  assert.equal(registry.touch("sess:main"), undefined, "the beaten writer is retired");
});

test("B1: reassertPresenceAsync reports no repair when a live sibling owns the row", async (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  const registry = new SessionRegistry(fx.root, { autoHeartbeat: false });
  t.after(() => registry.closeAll());
  await registry.openAsync(registryRequest(fx));
  rmSync(presencePath(fx.root, "sess:main"));
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:rival" }));
  const result = await registry.reassertPresenceAsync("sess:main");
  assert.equal(result.repaired, false);
  assert.equal(readPresence(fx.root, "sess:main"), undefined);
  assert.equal(readPresence(fx.root, "sess:rival")?.sessionId, "sess:rival");
});

test("B2: refresh keeps the held entry unmodified when a live sibling conflicts", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  const registry = new SessionRegistry(fx.root, { autoHeartbeat: false });
  t.after(() => registry.closeAll());
  registry.open(registryRequest(fx));
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:rival" }));
  assert.throws(() => registry.open(registryRequest(fx, { name: "intruder" })), /session_concurrent_instance_conflict/);
  rmSync(presencePath(fx.root, "sess:rival"));
  const reopened = registry.open(registryRequest(fx));
  assert.equal(reopened.name, undefined, "the refused name never reaches the held entry");
  assert.equal(readPresence(fx.root, "sess:main")?.name, undefined);
});

test("B2: refreshAsync keeps the held entry unmodified when a live sibling conflicts", async (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  const registry = new SessionRegistry(fx.root, { autoHeartbeat: false });
  t.after(() => registry.closeAll());
  await registry.openAsync(registryRequest(fx));
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:rival" }));
  await assert.rejects(registry.openAsync(registryRequest(fx, { name: "intruder" })), /session_concurrent_instance_conflict/);
  rmSync(presencePath(fx.root, "sess:rival"));
  const reopened = await registry.openAsync(registryRequest(fx));
  assert.equal(reopened.name, undefined, "the refused name never reaches the held entry");
  assert.equal(readPresence(fx.root, "sess:main")?.name, undefined);
});

test("B3: a second local clone that claimed earlier cannot refuse this clone's conductor", (t) => {
  const fx = clonePair(t);
  const aliveB = spawnAlive(t);
  writeRow(fx.root, row({
    sessionId: "sess:clone-b",
    instance: OTHER,
    pid: aliveB.pid,
    startTime: aliveB.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.bindingB.workspaceId, path: fx.repoB, host: "codex", label: "clone-b" },
  }));
  seedVerifiedClaim(fx.root, {
    type: "claim", workspaceId: fx.binding.workspaceId, instance: OTHER,
    sessionId: "sess:clone-b",
    at: "2026-01-01T00:00:00.000Z", gitCommonDir: fx.bindingB.gitCommonDir,
  });
  const aliveA = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, aliveA));
  seedVerifiedClaim(fx.root, {
    type: "claim", workspaceId: fx.binding.workspaceId, instance: INSTANCE,
    sessionId: "sess:main",
    at: "2026-01-01T00:01:00.000Z", gitCommonDir: fx.binding.gitCommonDir,
  });
  const result = verifyConductorRoleProofSync(mcpInput(fx));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.binding.gitCommonDir, fx.binding.gitCommonDir);
});

test("B3: a non-canonical input.instance is not mistaken for a rival conductor", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  const result = verifyConductorRoleProofSync(mcpInput(fx, { instance: INSTANCE.toUpperCase() }));
  assert.equal(result.ok, true, JSON.stringify(result));
});

test("B4: a durable ws:<64-hex> call without a live presence is refused, not skipped", (t) => {
  const fx = fixture(t);
  const result = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
  assert.match(String(result.error), /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended");
});

test("B4: a presence from the other clone cannot authorize this clone's workspacePath", (t) => {
  const fx = clonePair(t);
  const aliveB = spawnAlive(t);
  writeRow(fx.root, row({
    sessionId: "sess:clone-b",
    instance: INSTANCE,
    pid: aliveB.pid,
    startTime: aliveB.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.bindingB.workspaceId, path: fx.repoB, host: "claude", label: "clone-b" },
  }));
  const result = claim(fx.root, { instance: INSTANCE, workspacePath: fx.repo });
  assert.match(String(result.error), /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended");
});

test("B4: a presence whose owner pid is dead cannot claim (#936)", async (t) => {
  const fx = fixture(t);
  const dead = await deadProcess();
  writeRow(fx.root, liveMainRow(fx, dead));
  const result = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
  assert.match(String(result.error), /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended");
});

test("B5: the MCP server hands the attachment env to the claim gate", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  const saved = process.env.H2A_SESSION_CLASS;
  delete process.env.H2A_SESSION_CLASS;
  try {
    const attached = createMcpServer({ root: fx.root, focusEnv: { H2A_SESSION_CLASS: "background" } });
    const refused = attached.callTool("h2a_conductor_claim", { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
    assert.match(String(refused.error), /trust-caller-subagent-forbidden/);
    process.env.H2A_SESSION_CLASS = "background";
    const human = createMcpServer({ root: fx.root, focusEnv: { H2A_SESSION_CLASS: "human" },
      identity: { status: () => ({ state: "identity_ready", instance: INSTANCE, sessionId: "sess:main" }) } });
    const unverified = human.callTool("h2a_conductor_claim", { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
    assert.equal(unverified.error, "attachment-provider-unverified");
  } finally {
    if (saved === undefined) delete process.env.H2A_SESSION_CLASS;
    else process.env.H2A_SESSION_CLASS = saved;
  }
});

test("B6: field case #936 stop then resume — the stopped CLI blocks neither the row nor the election", async (t) => {
  const fx = fixture(t);
  const wrapper = spawnAlive(t);
  const cli = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, wrapper, {
    sessionId: "sess:main",
    launchContext: { cwd: fx.repo, command: "h2a run fixture", nativePty: { session: "h2a-fixture", cliPid: cli.pid } },
  }));
  seedVerifiedClaim(fx.root, {
    type: "claim", workspaceId: fx.binding.workspaceId, instance: INSTANCE,
    sessionId: "sess:main",
    at: "2026-01-01T00:00:00.000Z", gitCommonDir: fx.binding.gitCommonDir,
  });
  assert.equal(verifyConductorRoleProofSync(mcpInput(fx)).ok, true, "the live conductor proves its role");

  const exited = new Promise((resolve) => cli.child.once("exit", resolve));
  cli.child.kill("SIGKILL");
  await exited;
  assert.equal(
    conductorFor({ root: fx.root, workspaceId: fx.binding.workspaceId, gitCommonDir: fx.binding.gitCommonDir }).conductor,
    null,
    "a stopped conductor is no longer elected",
  );

  const resumed = spawnAlive(t);
  const written = writePresenceSuperseding(fx.root, row({
    ...fixtureAttachment(INSTANCE),
    sessionId: "sess:resumed",
    instance: INSTANCE,
    pid: resumed.pid,
    startTime: resumed.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "claude", label: "main" },
  }));
  assert.equal(written.liveConflict, undefined, "the lingering wrapper no longer refuses the resume");
  assert.deepEqual(written.superseded, ["sess:main"]);
  const claimed = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
  assert.match(claimed.error, /trust-caller-unverified|conflict/);
  assert.equal(listConductorClaims(fx.root).length, 1);
  // A v1 claim is bound to its original sessionId ("sess:main"), so a new
  // sessionId ("sess:resumed") cannot inherit the verified seat without re-claiming.
  const resumedProof = verifyConductorRoleProofSync(mcpInput(fx, { sessionId: "sess:resumed" }));
  assert.deepEqual([resumedProof.ok, resumedProof.code], [false, "trust-not-conductor"]);
});

test("B6: a lingering dead presence never outranks the live replacement", async (t) => {
  const fx = fixture(t);
  const dead = await deadProcess();
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, dead, { sessionId: "sess:stopped" }));
  seedVerifiedClaim(fx.root, {
    type: "claim", workspaceId: fx.binding.workspaceId, instance: INSTANCE,
    sessionId: "sess:main",
    at: "2026-01-01T00:00:00.000Z", gitCommonDir: fx.binding.gitCommonDir,
  });
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:live", instance: RESUMED }));
  seedClaimHistory(fx.root, {
    type: "claim", workspaceId: fx.binding.workspaceId, instance: RESUMED,
    at: "2026-01-01T00:01:00.000Z", gitCommonDir: fx.binding.gitCommonDir,
  });
  const elected = conductorFor({ root: fx.root, workspaceId: fx.binding.workspaceId, gitCommonDir: fx.binding.gitCommonDir });
  assert.equal(elected.conductor, null, "two claims require reconciliation even after a stop");
  assert.equal(elected.claimedBy, null);
  const proof = verifyConductorRoleProofSync(mcpInput(fx, { instance: RESUMED, sessionId: "sess:live" }));
  assert.equal(proof.code, "trust-not-conductor");
});

test("M1: a same-pid row with another startTime is still a live foreign owner", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:old" }));
  const result = writePresenceSuperseding(fx.root, successorRow(fx, { pid: alive.pid, startTime: alive.startTime + 1 }));
  assert.equal(result.liveConflict, "sess:old", "a mismatched incarnation cannot take the row");
  assert.deepEqual(result.superseded, []);
  assert.ok(readPresence(fx.root, "sess:old"), "original row kept");
});

test("M2: a duplicate name is scoped to the clone, and still caught in its worktrees", (t) => {
  const fx = clonePair(t);
  const aliveA = spawnAlive(t);
  const aliveB = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, aliveA, { name: "boss" }));
  seedClaim(fx);
  writeRow(fx.root, row({
    sessionId: "sess:clone-b",
    instance: OTHER,
    name: "boss",
    pid: aliveB.pid,
    startTime: aliveB.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.bindingB.workspaceId, path: fx.repoB, host: "codex", label: "clone-b" },
  }));
  const otherClone = verifyConductorRoleProofSync(mcpInput(fx));
  assert.equal(otherClone.ok, true, `another clone's name is not a duplicate: ${JSON.stringify(otherClone)}`);

  const wt = join(fx.repo, "tmp-wt");
  git(fx.repo, "worktree", "add", "--quiet", wt, "HEAD");
  const wtBinding = resolveLocalRepoBinding(wt, MACHINE);
  assert.ok(wtBinding?.isLinkedWorktree, "linked worktree binding");
  const aliveWt = spawnAlive(t);
  writeRow(fx.root, row({
    sessionId: "sess:wt",
    instance: OTHER,
    name: "boss",
    pid: aliveWt.pid,
    startTime: aliveWt.startTime,
    bootId: REAL_BOOT,
    workspace: { id: wtBinding.workspaceId, path: wt, host: "codex", label: "wt" },
  }));
  const siblingWorktree = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([siblingWorktree.ok, siblingWorktree.code], [false, "trust-presence-duplicate"]);
});

test("M3: canonical H2A_INSTANCE, no future heartbeat, no negative startTime", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { heartbeatAt: new Date(Date.now() + 3_600_000).toISOString() }));
  seedClaim(fx);
  const future = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([future.ok, future.code], [false, "trust-presence-not-live"]);
  writeRow(fx.root, liveMainRow(fx, alive, { startTime: -1 }));
  const negative = verifyConductorRoleProofSync(mcpInput(fx));
  assert.deepEqual([negative.ok, negative.code], [false, "trust-presence-unproven"]);
  writeRow(fx.root, liveMainRow(fx, alive));
  const ambient = verifyConductorRoleProofSync(cliInput(fx, {
    env: { PATH: process.env.PATH, H2A_SESSION_CLASS: "human", H2A_INSTANCE: INSTANCE.toUpperCase() },
  }));
  assert.equal(ambient.ok, true, JSON.stringify(ambient));
});

/**
 * G1 — the two CI regressions of this guard (#913, run 49285973171) are
 * concurrent SIBLING attachments of one live agent, not forks, and the identity
 * layer cannot tell them apart (two live CLIs resuming one conversation both
 * reclaim). The discriminator is therefore the kernel: these tests build real
 * process topologies and let `liveForeignOwner` read them through /proc, so a
 * two-terminal fork is RED and one agent's two attachments are GREEN.
 */
const linuxTopology = process.platform === "linux" ? {} : { skip: "kernel proofs need Linux /proc" };
const SLEEPER = "setTimeout(()=>{},60000)";
const BRIDGE_SHIM = "h2a-bridge-shim.mjs";
const TREE_NODE_SRC = `
import { spawn } from "node:child_process";
const kid = spawn(process.execPath, ["-e", process.env.H2A_TREE_SLEEPER], { stdio: "ignore" });
process.stdout.write(JSON.stringify({ node: process.pid, ppid: process.ppid, kid: kid.pid }) + "\\n");
setTimeout(() => {}, 60_000);
`;
const TREE_ROOT_SRC = `
import { spawn } from "node:child_process";
const kids = (process.env.H2A_TREE_SPEC || "leaf").split(",").map((role) => role === "leaf"
  ? spawn(process.execPath, ["-e", process.env.H2A_TREE_SLEEPER], { stdio: "ignore" })
  : spawn(process.execPath, ["--input-type=module", "-e", process.env.H2A_TREE_NODE,
      ...(role === "shim" ? [process.env.H2A_TREE_MARKER] : [])], { stdio: "inherit" }));
process.stdout.write(JSON.stringify({ root: process.pid, ppid: process.ppid, kids: kids.map((kid) => kid.pid) }) + "\\n");
setTimeout(() => {}, 60_000);
`;

/** Collect the `{root|node, kids|kid}` lines a tree writes on its stdout. */
function readTreeRecords(child, expected) {
  return new Promise((resolve, reject) => {
    const records = [];
    let buffered = "";
    const timer = setTimeout(() => {
      child.stdout.off("data", onData);
      reject(new Error(`process tree reported ${records.length}/${expected} records`));
    }, 15_000);
    function onData(chunk) {
      buffered += chunk;
      for (let cut = buffered.indexOf("\n"); cut >= 0; cut = buffered.indexOf("\n")) {
        const line = buffered.slice(0, cut).trim();
        buffered = buffered.slice(cut + 1);
        if (line) records.push(JSON.parse(line));
        if (records.length < expected) continue;
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve(records);
        return;
      }
    }
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", onData);
  });
}

/**
 * Spawn real process trees and hand their records to `body`. `spec` is one role
 * per child of the tree root: `leaf` (the MCP stand-in), `cli` (a node that
 * spawns one, as an agent CLI does) or `shim` (the same, with the central
 * bridge shim's argv). Every process is killed in the `finally`.
 */
async function withTrees(specs, body) {
  const pids = [];
  const trees = [];
  try {
    for (const { spec, records = 1 } of specs) {
      const child = spawn(process.execPath, ["--input-type=module", "-e", TREE_ROOT_SRC], {
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env, H2A_TREE_SPEC: spec, H2A_TREE_NODE: TREE_NODE_SRC,
          H2A_TREE_SLEEPER: SLEEPER, H2A_TREE_MARKER: BRIDGE_SHIM
        },
      });
      if (typeof child.pid === "number") pids.push(child.pid);
      trees.push(await readTreeRecords(child, records));
    }
    for (const record of trees.flat()) {
      for (const pid of [record.root, record.node, record.kid, ...(record.kids ?? [])]) {
        if (typeof pid === "number") pids.push(pid);
      }
    }
    return await body(trees);
  } finally {
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
}

/** A live handle for an already-running pid, as `liveMainRow` wants it. */
function pinned(pid) {
  const startTime = observeProcess(pid).startTime;
  assert.ok(Number.isSafeInteger(startTime), `pid ${pid} has an observable startTime`);
  return { pid, startTime };
}

test("G1 (RED): two host CLIs of one conversation are a fork, not siblings", linuxTopology, async (t) => {
  const fx = fixture(t);
  await withTrees([{ spec: "leaf" }, { spec: "leaf" }], async ([[first], [second]]) => {
    writeRow(fx.root, liveMainRow(fx, pinned(first.kids[0]), { sessionId: "sess:mcp-one" }));
    const registry = new SessionRegistry(fx.root, { autoHeartbeat: false });
    try {
      assert.throws(
        () => registry.open(registryRequest(fx, { sessionId: "sess:mcp-two", ...pinned(second.kids[0]) })),
        /session_concurrent_instance_conflict/,
        "a different terminal cannot take the instance",
      );
    } finally {
      registry.closeAll();
    }
    assert.ok(readPresence(fx.root, "sess:mcp-one"), "the first terminal keeps the row");
    assert.equal(readPresence(fx.root, "sess:mcp-two"), undefined, "the fork is never published");
  });
});

test("G1 (RED): a process spoofing another terminal's H2A_NATIVE_* pair is still refused", linuxTopology, async (t) => {
  const fx = fixture(t);
  await withTrees([{ spec: "leaf,leaf" }, { spec: "leaf" }], async ([[wrapper], [spoofer]]) => {
    const [reader, cli] = wrapper.kids;
    const launchContext = {
      cwd: fx.repo, command: "h2a mcp-serve --host codex",
      nativePty: { session: "h2a-orchard", cliPid: cli },
    };
    writeRow(fx.root, liveMainRow(fx, pinned(reader), {
      sessionId: "sess:reader", instance: RESUMED, host: "codex", name: "resumed", launchContext,
    }));
    const spoof = writePresenceSuperseding(fx.root, row({
      sessionId: "sess:spoof", instance: RESUMED, host: "codex", name: "resumed",
      ...pinned(spoofer.kids[0]), bootId: REAL_BOOT,
      workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "codex", label: "resumed" },
      launchContext: { ...launchContext, nativePty: { session: "h2a-orchard", cliPid: cli } },
    }));
    assert.equal(spoof.liveConflict, "sess:reader", "a claimed terminal coordinate proves nothing");
    assert.deepEqual(spoof.superseded, []);
    assert.ok(readPresence(fx.root, "sess:reader"), "the live reader keeps the row");
  });
});

test("G1 (GREEN a): two attachments under one host CLI supersede as one agent", linuxTopology, async (t) => {
  const fx = fixture(t);
  await withTrees([{ spec: "leaf,leaf" }], async ([[host]]) => {
    const [bridgeOne, bridgeTwo] = host.kids;
    writeRow(fx.root, liveMainRow(fx, pinned(bridgeOne), { sessionId: "sess:bridge-one", name: "inc3" }));
    const written = writePresenceSuperseding(fx.root, liveMainRow(fx, pinned(bridgeTwo), { sessionId: "sess:bridge-two", name: "inc3" }));
    assert.equal(written.liveConflict, undefined, "one host CLI, two bridges, one agent");
    assert.deepEqual(written.superseded, ["sess:bridge-one"]);
    assert.equal(readPresence(fx.root, "sess:bridge-two")?.instance, INSTANCE);
  });
});

test("G1 (GREEN a): two bridges under one host through the central shim supersede", linuxTopology, async (t) => {
  const fx = fixture(t);
  await withTrees([{ spec: "shim,shim", records: 3 }], async ([[host, shimOne, shimTwo]]) => {
    writeRow(fx.root, liveMainRow(fx, pinned(shimOne.kid), { sessionId: "sess:shim-one" }));
    const written = writePresenceSuperseding(fx.root, liveMainRow(fx, pinned(shimTwo.kid), { sessionId: "sess:shim-two" }));
    assert.equal(written.liveConflict, undefined, "the shim relay is hopped over, not compared");
    assert.deepEqual(written.superseded, ["sess:shim-one"]);
    assert.equal(readPresence(fx.root, "sess:shim-two")?.instance, INSTANCE);
  });
});

test("G1 (GREEN b): a resumed CLI supersedes the stale MCP reader of its own wrapper", linuxTopology, async (t) => {
  const fx = fixture(t);
  await withTrees([{ spec: "leaf,cli", records: 2 }], async ([[wrapper, cli]]) => {
    const [reader, agentCli] = wrapper.kids;
    const nativePty = { session: "h2a-orchard-resumed", cliPid: agentCli };
    const launchContext = { cwd: fx.repo, command: "h2a mcp-serve --host codex", nativePty };
    const workspace = { id: fx.binding.workspaceId, path: fx.repo, host: "codex", label: "resumed" };
    writeRow(fx.root, liveMainRow(fx, pinned(reader), {
      sessionId: "sess:reader", instance: RESUMED, host: "codex", name: "resumed", launchContext,
    }));
    const resumed = writePresenceSuperseding(fx.root, row({
      sessionId: "sess:resumed-cli", instance: RESUMED, host: "codex", name: "resumed",
      ...pinned(cli.kid), bootId: REAL_BOOT, workspace, launchContext,
    }));
    assert.equal(resumed.liveConflict, undefined, "the CLI's own MCP supersedes the wrapper's reader");
    assert.deepEqual(resumed.superseded, ["sess:reader"]);
    assert.equal(readPresence(fx.root, "sess:resumed-cli")?.instance, RESUMED);
  });
});

test("G1 (GREEN b): the reader supersedes the CLI-side row, with and without its launchContext", linuxTopology, async (t) => {
  const fx = fixture(t);
  await withTrees([{ spec: "leaf,cli", records: 2 }], async ([[wrapper, cli]]) => {
    const [reader, agentCli] = wrapper.kids;
    const workspace = { id: fx.binding.workspaceId, path: fx.repo, host: "codex", label: "resumed" };
    const launchContext = {
      cwd: fx.repo, command: "h2a mcp-serve --host codex",
      nativePty: { session: "h2a-orchard-resumed", cliPid: agentCli },
    };
    const readerRow = (sessionId) => row({
      sessionId, instance: RESUMED, host: "codex", name: "resumed",
      ...pinned(reader), bootId: REAL_BOOT, workspace, launchContext,
    });
    writeRow(fx.root, liveMainRow(fx, pinned(cli.kid), {
      sessionId: "sess:central-mcp", instance: RESUMED, host: "codex", name: "resumed",
    }));
    const bare = writePresenceSuperseding(fx.root, readerRow("sess:reader"));
    assert.equal(bare.liveConflict, undefined, "the CLI pid anchors both sides without a launchContext");
    assert.deepEqual(bare.superseded, ["sess:central-mcp"]);
    writeRow(fx.root, liveMainRow(fx, pinned(cli.kid), {
      sessionId: "sess:central-mcp-two", instance: RESUMED, host: "codex", name: "resumed", launchContext,
    }));
    const anchored = writePresenceSuperseding(fx.root, readerRow("sess:reader-two"));
    assert.equal(anchored.liveConflict, undefined, "the reader is the CLI's sibling, not its fork");
    assert.deepEqual([...anchored.superseded].sort(), ["sess:central-mcp-two", "sess:reader"]);
    assert.equal(readPresence(fx.root, "sess:reader-two")?.instance, RESUMED);
  });
});

// ---------------------------------------------------------------------------
// Review of PR #948 (increment 3b): B1-B3 and M1-M3.
// Every ambiguous, unreadable or recycled state refuses the claim, and a valid
// main-root workspacePath claim is still accepted next to a sibling clone.
// ---------------------------------------------------------------------------

test("R1 (B1): the role proof refuses a store root under an OS temporary directory", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  assert.equal(verifyConductorRoleProofSync(mcpInput(fx)).ok, true, "the fixture store still proves the role");
  const forged = verifyConductorRoleProofSync(mcpInput(fx, { root: "/tmp/h2a-forged-store" }));
  assert.deepEqual([forged.ok, forged.code], [false, "trust-presence-unproven"]);
  const escape = join(fx.dir, "tmp-escape");
  symlinkSync("/tmp", escape);
  const throughLink = verifyConductorRoleProofSync(mcpInput(fx, { root: join(escape, "h2a-forged-store") }));
  assert.deepEqual([throughLink.ok, throughLink.code], [false, "trust-presence-unproven"], "a symlink into the OS temp dir is refused");
});

test("R2 (B2): a workspaceId-only claim is refused when two live clones share that id", (t) => {
  const fx = clonePair(t);
  const aliveA = spawnAlive(t);
  const aliveB = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, aliveA, { sessionId: "sess:a" }));
  writeRow(fx.root, row({
    sessionId: "sess:b",
    instance: INSTANCE,
    pid: aliveB.pid,
    startTime: aliveB.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.bindingB.workspaceId, path: fx.repoB, host: "claude", label: "clone-b" },
  }));
  const result = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
  assert.match(String(result.error), /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended on an ambiguous workspaceId");
});

test("R3 (B2): a valid main-root workspacePath claim is accepted next to a sibling clone", (t) => {
  const fx = clonePair(t);
  const aliveA = spawnAlive(t);
  const aliveB = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, aliveA, { ...fixtureAttachment(INSTANCE), sessionId: "sess:a" }));
  writeRow(fx.root, row({
    sessionId: "sess:b",
    instance: INSTANCE,
    pid: aliveB.pid,
    startTime: aliveB.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.bindingB.workspaceId, path: fx.repoB, host: "claude", label: "clone-b" },
  }));
  const result = claim(fx.root, { instance: INSTANCE, workspacePath: fx.repo },
    { identity: { state: "identity_ready", instance: INSTANCE, sessionId: "sess:a" } });
  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(result.conductor, INSTANCE);
  const claims = listConductorClaims(fx.root).filter((c) => c.type === "claim");
  assert.equal(claims.length, 1);
  assert.equal(claims[0].gitCommonDir, fx.binding.gitCommonDir, "the stamp names clone A, never the sibling");
});

test("R4 (B2): duplicate live presences of one instance at the main root refuse the claim", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:one" }));
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:two" }));
  const byPath = claim(fx.root, { instance: INSTANCE, workspacePath: fx.repo });
  assert.match(String(byPath.error), /trust-presence-not-live/);
  const byId = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
  assert.match(String(byId.error), /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended for a duplicate presence");
});

test("R5 (B2): a presence whose pid was recycled cannot claim", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { startTime: alive.startTime + 999_999 }));
  const byId = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
  assert.match(String(byId.error), /trust-presence-not-live/);
  const byPath = claim(fx.root, { instance: INSTANCE, workspacePath: fx.repo });
  assert.match(String(byPath.error), /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended for a recycled pid");
});

test("R6 (B2): a presence with a future heartbeat cannot claim", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, { heartbeatAt: new Date(Date.now() + 3_600_000).toISOString() }));
  const result = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId });
  assert.match(String(result.error), /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended for a future heartbeat");
});

test("R7 (B3): a legacy workspaceId over a git path cannot claim when the binding is unavailable", (t) => {
  const fx = fixture(t);
  const legacyId = legacyPathWorkspaceId(fx.repo);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, {
    workspace: { id: legacyId, path: fx.repo, host: "claude", label: "main" },
  }));
  // An env without git stands in for an unreadable machine id: the binding
  // cannot resolve, and the git path must still fail closed.
  const result = claim(
    fx.root,
    { instance: INSTANCE, workspaceId: legacyId, workspacePath: fx.repo },
    { env: { PATH: "/nonexistent-git" } },
  );
  assert.match(String(result.error), /trust-presence-not-live/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended without a binding");
});

test("R8 (M1): child markers, a failed identity and a foreign identity session cannot claim", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive, fixtureAttachment(INSTANCE)));
  const args = { instance: INSTANCE, workspaceId: fx.binding.workspaceId };
  for (const marker of ["H2A_JOB_ID", "REMOTE_JOB_ID", "CLAUDE_CODE_CHILD_SESSION", "H2A_SUBAGENT"]) {
    const refused = claim(fx.root, args, { env: { [marker]: "1" } });
    assert.match(String(refused.error), /trust-caller-subagent-forbidden/, marker);
  }
  const failed = claim(fx.root, args, { identity: { state: "identity_failed" } });
  assert.match(String(failed.error), /trust-caller-unverified/);
  const foreign = claim(fx.root, args, { identity: { state: "identity_ready", instance: INSTANCE, sessionId: "sess:other" } });
  assert.match(String(foreign.error), /trust-caller-unverified/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended on an identity refusal");
  const ready = claim(fx.root, args, { identity: { state: "identity_ready", instance: INSTANCE, sessionId: "sess:main" } });
  assert.ok(!("error" in ready), JSON.stringify(ready));
});

test("R9 (M2): an unreadable presence store answers an error instead of throwing", (t) => {
  const fx = fixture(t);
  rmSync(join(fx.root, "presence"), { recursive: true, force: true });
  writeFileSync(join(fx.root, "presence"), "not a directory\n");
  const result = claim(fx.root, { instance: INSTANCE, workspacePath: fx.repo });
  assert.match(String(result?.error), /ENOTDIR|h2a_conductor_claim/);
  assert.deepEqual(listConductorClaims(fx.root).filter((c) => c.type === "claim"), [], "no claim appended on an unreadable store");
});

test("R10 (M3): an MCP caller carrying a child marker cannot prove the conductor role", (t) => {
  const fx = fixture(t);
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, alive));
  seedClaim(fx);
  assert.equal(verifyConductorRoleProofSync(mcpInput(fx)).ok, true, "the plain MCP caller still proves the role");
  for (const marker of ["H2A_JOB_ID", "REMOTE_JOB_ID", "CLAUDE_CODE_CHILD_SESSION", "H2A_SUBAGENT"]) {
    const result = verifyConductorRoleProofSync(mcpInput(fx, { env: { [marker]: "1" } }));
    assert.deepEqual([result.ok, result.code], [false, "trust-caller-subagent-forbidden"], marker);
  }
});

test("subagent_forbidden_message_names_attach_remedy (#1135)", (t) => {
  const fx = fixture(t);
  const env = { PATH: process.env.PATH, H2A_SESSION_CLASS: "background", H2A_INSTANCE: INSTANCE };
  const proof = verifyConductorRoleProofSync(cliInput(fx, { env }));
  assert.deepEqual([proof.ok, proof.code], [false, "trust-caller-subagent-forbidden"]);
  assert.match(proof.message, /h2a resume <name> --attach/);
  assert.match(proof.message, /--claude <conv>/);
  const refused = claim(fx.root, { instance: INSTANCE, workspaceId: fx.binding.workspaceId }, { env: { H2A_SESSION_CLASS: "background" } });
  assert.match(refused.error, /^h2a_conductor_claim: trust-caller-subagent-forbidden: /);
  assert.match(refused.error, /h2a resume <name> --attach/);
  const tilde = verifyConductorRoleProofSync(mcpInput(fx, { instance: `${INSTANCE}~sub` }));
  assert.doesNotMatch(tilde.message, /--attach/);
});

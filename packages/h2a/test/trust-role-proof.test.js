/**
 * #913 increment 3a — presence ownership and session supersession guard.
 *
 * The presence/session half of increment 3: publishLocked probes a competing
 * row before superseding it, SessionRegistry refuses a fork instead of silently
 * forking, and conductorFor stops electing a stopped owner (#936). The
 * review-fix section at the end covers the NO-GO findings on this surface:
 * B1 (republish/republishAsync on liveConflict), B2 (refresh state leak),
 * B6 (#936 stop-then-resume) and M1 (same-PID shortcut incarnation check).
 * The conductor-role proof and its claim gate land in the next branch (3b);
 * their cases live there, on the full suite.
 * Fictitious instances/repos only; live pids are short-lived node children
 * spawned by this file and always reaped.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createLocalStore } from "../dist/index.js";
import { observeProcess } from "../dist/runtime/handover/admission.js";
import { readBootId } from "../dist/runtime/handover/proc-identity.js";
import { appendConductorClaim } from "../dist/runtime/governance/claims.js";
import { conductorFor } from "../dist/runtime/governance/conductor.js";
import { resolveLocalRepoBinding } from "../dist/runtime/identity/workspace-id.js";
import {
  readPresence,
  writePresenceSuperseding,
} from "../dist/runtime/local-files/presence.js";
import { SessionRegistry } from "../dist/runtime/mcp/sessions.js";

const MACHINE = "0123456789abcdef0123456789abcdef";
const INSTANCE = "claude:conductor:aaaaaaaaaaaa";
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
  git(dir, "-c", "user.name=Fixture Author", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  writeFileSync(join(dir, "seed.txt"), "fixture\n");
  git(dir, "add", "seed.txt");
  git(dir, "-c", "user.name=Fixture Author", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "seed");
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

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "h2a-inc3-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = initRepo(join(dir, "repo"));
  const root = join(repo, ".h2a");
  createLocalStore({ root });
  const binding = resolveLocalRepoBinding(repo, MACHINE);
  assert.ok(binding && !binding.isLinkedWorktree, "main-root binding");
  return { dir, repo, root, binding };
}

function liveMainRow(fx, alive, overrides = {}) {
  return row({
    pid: alive.pid,
    startTime: alive.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "claude", label: "main" },
    ...overrides,
  });
}

function seedClaim(fx, instance = INSTANCE) {
  appendConductorClaim(fx.root, {
    type: "claim",
    workspaceId: fx.binding.workspaceId,
    instance,
    at: new Date().toISOString(),
    gitCommonDir: fx.binding.gitCommonDir,
  });
}

function successorRow(fx, overrides = {}) {
  return row({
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
  seedClaim(fx);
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

test("B6: field case #936 stop then resume — the stopped CLI blocks neither the row nor the election", async (t) => {
  const fx = fixture(t);
  const wrapper = spawnAlive(t);
  const cli = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, wrapper, {
    sessionId: "sess:main",
    launchContext: { cwd: fx.repo, command: "h2a run fixture", nativePty: { session: "h2a-fixture", cliPid: cli.pid } },
  }));
  appendConductorClaim(fx.root, {
    type: "claim", workspaceId: fx.binding.workspaceId, instance: INSTANCE,
    at: "2026-01-01T00:00:00.000Z", gitCommonDir: fx.binding.gitCommonDir,
  });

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
    sessionId: "sess:resumed",
    instance: INSTANCE,
    pid: resumed.pid,
    startTime: resumed.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "claude", label: "main" },
  }));
  assert.equal(written.liveConflict, undefined, "the lingering wrapper no longer refuses the resume");
  assert.deepEqual(written.superseded, ["sess:main"]);
  const elected = conductorFor({ root: fx.root, workspaceId: fx.binding.workspaceId, gitCommonDir: fx.binding.gitCommonDir });
  assert.equal(elected.conductor, INSTANCE, "the resumed session is elected the conductor");
  assert.equal(elected.claimedBy, INSTANCE);
});

test("B6: a lingering dead presence never outranks the live replacement", async (t) => {
  const fx = fixture(t);
  const dead = await deadProcess();
  const alive = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, dead, { sessionId: "sess:stopped" }));
  appendConductorClaim(fx.root, {
    type: "claim", workspaceId: fx.binding.workspaceId, instance: INSTANCE,
    at: "2026-01-01T00:00:00.000Z", gitCommonDir: fx.binding.gitCommonDir,
  });
  writeRow(fx.root, liveMainRow(fx, alive, { sessionId: "sess:live", instance: RESUMED }));
  appendConductorClaim(fx.root, {
    type: "claim", workspaceId: fx.binding.workspaceId, instance: RESUMED,
    at: "2026-01-01T00:01:00.000Z", gitCommonDir: fx.binding.gitCommonDir,
  });
  const elected = conductorFor({ root: fx.root, workspaceId: fx.binding.workspaceId, gitCommonDir: fx.binding.gitCommonDir });
  assert.equal(elected.conductor, RESUMED, "the stopped session must not keep the role");
  assert.equal(elected.claimedBy, RESUMED);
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

/**
 * G1 — the two CI regressions of this guard (#913, run 49285973171). A second
 * live process for the SAME instance is not a fork when the identity layer
 * resolved that instance from the caller's OWN conversation binding (or minted
 * it): it is a sibling attachment — a concurrent `mcp-serve` bridge, or the
 * resumed CLI of one conversation whose previous MCP row is still fresh. It
 * supersedes as on main. The proof is the discriminator: an unproven writer
 * (an operator `--instance` label, or a raw presence caller) stays refused.
 */
test("G1: a sibling bridge of the same instance supersedes a live one (concurrent cohort)", (t) => {
  const fx = fixture(t);
  const first = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, first, { sessionId: "sess:bridge-one", host: "claude", name: "inc3" }));
  const second = spawnAlive(t);
  const registry = new SessionRegistry(fx.root, { autoHeartbeat: false });
  t.after(() => registry.closeAll());
  const opened = registry.open(registryRequest(fx, {
    sessionId: "sess:bridge-two",
    host: "claude",
    name: "inc3",
    pid: second.pid,
    startTime: second.startTime,
    ownsInstance: true,
  }));
  assert.equal(opened.instance, INSTANCE, "the sibling resolves the one identity of the conversation");
  assert.equal(readPresence(fx.root, "sess:bridge-one"), undefined, "the sibling row is superseded");
  assert.equal(readPresence(fx.root, "sess:bridge-two")?.instance, INSTANCE);
});

test("G1: a resumed CLI of the same conversation supersedes its still-fresh previous MCP row", (t) => {
  const fx = fixture(t);
  const previous = spawnAlive(t);
  writeRow(fx.root, liveMainRow(fx, previous, {
    sessionId: "sess:previous-mcp",
    instance: RESUMED,
    host: "codex",
    name: "resumed",
    launchContext: {
      cwd: fx.repo,
      command: "h2a mcp-serve --host codex",
      nativePty: { session: "h2a-orchard-resumed" }
    }
  }));
  const resumed = spawnAlive(t);
  const resumedRow = row({
    sessionId: "sess:resumed-cli",
    instance: RESUMED,
    host: "codex",
    name: "resumed",
    pid: resumed.pid,
    startTime: resumed.startTime,
    bootId: REAL_BOOT,
    workspace: { id: fx.binding.workspaceId, path: fx.repo, host: "codex", label: "resumed" }
  });
  const unproven = writePresenceSuperseding(fx.root, { ...resumedRow, sessionId: "sess:unproven" });
  assert.equal(unproven.liveConflict, "sess:previous-mcp", "without the proof the fresh row still owns the instance");
  assert.deepEqual(unproven.superseded, []);
  const written = writePresenceSuperseding(fx.root, resumedRow, { instanceOwnedByCaller: true });
  assert.equal(written.liveConflict, undefined, "the resumed CLI is a sibling, not a foreign owner");
  assert.deepEqual(written.superseded, ["sess:previous-mcp"]);
  assert.equal(readPresence(fx.root, "sess:resumed-cli")?.instance, RESUMED);
});

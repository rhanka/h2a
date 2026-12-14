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

import { fixtureAttachment, fixtureCheckout, fixtureCommit, seedClaimHistory, seedVerifiedClaim } from "./helpers/claim-history.js";
import { captureLegacyClaimCutoff } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/index";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, parse } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { authorizeCliVibeDelegation, authorizeMcpVibeDelegation } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/vibe-delegation";
import { createLocalStore } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/store";
import { deletePresence, listPresence, writePresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { readCentralMcpMarker } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-discovery";
import { buildH2aRunInvocation, createH2aRunLauncher, handleH2aRun, validateH2aRunRequest, vibeRunLimits } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/agent-launch";
import { createMcpRunExecutor } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server";
import { callRpc, spawnMcp, stopChildren, waitForIdentity } from "./helpers/mcp-fix-lab.js";
import { qualificationRoot, qualifiedEnvironment } from "./helpers/qual-env.js";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "vibe-mcp-fixture-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "lane");
  const main = join(root, "checkout");
  const bus = join(root, "bus");
  mkdirSync(workspace);
  mkdirSync(main);
  return { root, workspace, main, bus };
}

const delegation = { origin: "mcp:h2a_run", delegatorInstance: "codex:fixture:aaaaaaaaaaaa", delegatorTmuxSession: "h2a-fixture" };
const workspaceId = "ws:aaaaaaaa-aaaa-5aaa-8aaa-aaaaaaaaaaaa";

test("unverified stdio cannot claim, CONTROL delegates to the nested worktree from tmux", {
  skip: process.platform !== "linux",
}, () => assertMcpDelegation(false));

test("central refuses the shim claim and launches Vibe for CONTROL", {
  skip: process.platform !== "linux",
}, () => assertMcpDelegation(true));

async function assertMcpDelegation(useCentral) {
  mkdirSync(qualificationRoot, { recursive: true });
  const fixtureRoot = realpathSync(mkdtempSync(join(qualificationRoot, "vibe-delegation-")));
  let server;
  try {
    const checkout = join(fixtureRoot, "project");
    const workspacePath = join(checkout, ".tmp", "builder");
    const root = join(fixtureRoot, "bus", ".h2a");
    const bin = join(fixtureRoot, "bin");
    for (const dir of [checkout, root, bin]) mkdirSync(dir, { recursive: true });
    const env = qualifiedEnvironment(fixtureRoot);
    const git = (...args) => execFileSync("git", args, { cwd: checkout, env, stdio: "pipe" });
    git("init", "-q");
    fixtureCommit(checkout);
    git("worktree", "add", "-qb", "builder", workspacePath);
    writeFileSync(join(bin, "tmux"),
      "#!/bin/sh\ncase \"$1:$4:$5\" in display-message:%42:'#{session_name}') echo h2a-fixture;; set-option:*) exit 0;; *) exit 1;; esac\n",
      { mode: 0o700 });
    writeFileSync(join(bin, "vibe"), "#!/bin/sh\necho 'Fictitious build complete'\necho 'DONE'\n", { mode: 0o700 });
    const vibeEnvFile = join(fixtureRoot, "vibe.env");
    writeFileSync(vibeEnvFile, "MISTRAL_API_KEY=fictitious-delegated-key\n", { mode: 0o600 });
    const shim = join(fixtureRoot, "central-shim.mjs");
    if (useCentral) {
      // Exercise the real shim after the native client qualification gate.
      const entry = new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/mcp-central-shim.js", import.meta.url);
      writeFileSync(shim, `import ${JSON.stringify(new URL("../dist/cm-injections.js", import.meta.url).href)};
import { runCentralShim } from ${JSON.stringify(entry.href)};
process.exitCode = await runCentralShim({ host: "claude", "auto-open": "true" }, process.env.H2A_ROOT);
`);
    }
    server = spawnMcp({
      root, cwd: checkout, useCentral, args: ["--auto-open", "--host", "claude"],
      ...(useCentral ? { bin: shim } : {}),
      env: {
        ...env, H2A_SESSION_CLASS: "human", PATH: [bin, env.PATH].join(delimiter),
        // Headless resolution now refuses a launch with no key anywhere; this
        // fixture owns a fictitious one instead of inheriting the workstation's.
        // The central daemon keeps only the .env pointer, never the key itself.
        MISTRAL_API_KEY: "fictitious-delegated-key", H2A_VIBE_ENV_FILE: vibeEnvFile,
        TMUX: `${fixtureRoot}/fixture.sock,123,0`, TMUX_PANE: "%42",
        CLAUDE_CODE_SESSION_ID: "fixture-conversation", VIBE_HOME: join(fixtureRoot, "vibe-home"),
      },
    });
    let id = 0;
    const call = async (name, args = {}) => {
      const { message } = await callRpc(server, {
        jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args },
      });
      return JSON.parse(message.result.content[0].text);
    };
    await callRpc(server, { jsonrpc: "2.0", id: ++id, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "1" },
    } });
    const identity = await waitForIdentity(server, status => status.state !== "identity_pending");
    assert.equal(identity?.state, "identity_ready", JSON.stringify(identity));
    const { instance } = identity;
    assert.match(instance, /^claude:project:[a-f0-9]{12}$/);
    const presence = listPresence(root, { sweep: false }).find(session => session.instance === instance);
    assert.equal(presence.workspace.path, checkout);
    const { id: workspaceId } = presence.workspace;
    assert.match(workspaceId, /^ws:[a-f0-9]{64}$/);
    if (useCentral) {
      const daemon = readCentralMcpMarker({ runtimeBase: server.centralRuntimeBase });
      assert.ok(daemon, server.stderr);
      // The presence names the agent-side shim pid, never the central daemon's
      // (bridge-agent-pid contract): the daemon serves the attachment, but the
      // row belongs to the attachment's owner.
      assert.equal(presence.pid, server.pid, "the presence names the conductor's shim");
      assert.notEqual(daemon.pid, server.pid, "the daemon is distinct from the conductor's shim");
    }

    const claimByPath = await call("h2a_conductor_claim", { instance, workspacePath: checkout });
    const readByPath = await call("h2a_conductor", { workspacePath: checkout });
    const readById = await call("h2a_conductor", { workspaceId });
    assert.equal(claimByPath.error, "attachment-provider-unverified");
    if (useCentral) assert.equal(claimByPath.transport, "central");
    createLocalStore({ root }).grantOrgMembership({ instance, role: "CONTROL", scope: workspaceId });
    const run = { profile: "vibe", name: "fixture-build", workspace: workspacePath,
      prompt: "Fictitious brief", background: true, role: "build", model: "deepseek-4.1-flash" };
    const started = await call("h2a_run", run);
    let result = started;
    for (let attempt = 0; attempt < 100 && ["launching", "started"].includes(result.state); attempt++) {
      await delay(25);
      result = await call("h2a_run", run);
    }
    assert.deepEqual({
      live: readByPath.live,
      readByPath: readByPath.conductor, readById: readById.conductor, terminal: presence.launchContext.tmux.session,
      state: result.state, error: result.error, exitCode: result.exitCode,
    }, {
      live: true, readByPath: null, readById: null, terminal: "h2a-fixture",
      state: "done", error: undefined, exitCode: 0,
    });
    const plainDirectory = join(checkout, ".tmp", "not-a-worktree");
    mkdirSync(plainDirectory);
    const invalid = await call("h2a_run", { ...run, name: "fixture-invalid", workspace: plainDirectory });
    assert.match(invalid.error, /dedicated linked Git worktree/);
    const released = await call("h2a_conductor_release", { instance, workspacePath: checkout });
    assert.match(released.error, /unverified-release/);
    assert.equal((await call("h2a_conductor", { workspacePath: checkout })).claimedBy, null);
    deletePresence(root, presence.sessionId);
    const unclaimed = await call("h2a_run", { ...run, name: "fixture-unclaimed" });
    assert.match(unclaimed.error, /live conductor or swarm/);
  } finally {
    if (server) await stopChildren(server);
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

test("headless Vibe needs an explicit build role and keeps the interactive default", t => {
  const { root, workspace } = fixture(t);
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, model: "GLM" };
  // No role: a plain detached session stays interactive, so a resume remains possible.
  const plain = validateH2aRunRequest(args, root);
  assert.equal(plain.headless, false);
  assert.equal(plain.h2aSidecar, true);
  assert.ok(buildH2aRunInvocation(plain, "/fictional/h2a").args.includes("--interactive"));
  assert.equal(validateH2aRunRequest({ ...args, role: "review" }, root).headless, false);
  const request = validateH2aRunRequest({ ...args, role: "build" }, root);
  assert.equal(request.headless, true);
  assert.equal(request.h2aSidecar, false);
  assert.equal(request.model, "GLM");
  assert.equal(validateH2aRunRequest({ ...args, role: "build", headless: false }, root).headless, false);
  assert.throws(() => validateH2aRunRequest({ ...args, role: "build", h2aSidecar: true }, root), /sidecar/);
  assert.throws(() => validateH2aRunRequest({ ...args, role: "challenge", headless: true }, root), /delegated builds and reviews/);
  assert.equal(validateH2aRunRequest({ ...args, role: "review", headless: true }, root).headless, true);
  assert.throws(() => validateH2aRunRequest({ ...args, role: "build", idleTimeoutMs: 1 }, root), /idleTimeoutMs/);
  assert.match(handleH2aRun({ ...args, role: "build" }, root, () => assert.fail("must not launch without delegation")).error, /authenticated conductor or swarm/);
  const interactive = validateH2aRunRequest({ ...args, headless: false }, root);
  assert.equal(interactive.h2aSidecar, true);
  assert.ok(buildH2aRunInvocation(interactive, "/fictional/h2a").args.includes("--interactive"));
});

test("a headless Vibe build budgets 60 minutes by default and honours an explicit total", t => {
  const { root, workspace } = fixture(t);
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, model: "GLM", role: "build" };
  // Omitted: the MCP request carries the effective default, so a later poll can
  // report the real budget instead of an absent field. The stamp is applied by
  // handleH2aRun, so assert it on the request the executor actually receives.
  assert.equal(validateH2aRunRequest(args, root).maxDurationMs, undefined);
  const seen = [];
  handleH2aRun(args, root, request => { seen.push(buildH2aRunInvocation(request, "/fictional/h2a").args.slice(-2));
    return { state: "started" }; }, delegation);
  assert.deepEqual(seen[0], ["--max-duration-ms", "3600000"]);
  const explicit = validateH2aRunRequest({ ...args, maxDurationMs: 90 * 60_000 }, root);
  assert.equal(explicit.maxDurationMs, 90 * 60_000);
  assert.deepEqual(buildH2aRunInvocation(explicit, "/fictional/h2a").args.slice(-2), ["--max-duration-ms", "5400000"]);
  // The stall watchdog is untouched by the total budget.
  assert.equal(validateH2aRunRequest({ ...args, maxDurationMs: 90 * 60_000, idleTimeoutMs: 120_000 }, root).idleTimeoutMs, 120_000);
});

test("the ceiling and invalid total durations are refused", t => {
  const { root, workspace } = fixture(t);
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, role: "build" };
  // The ceiling itself is allowed; one millisecond more is not.
  assert.equal(validateH2aRunRequest({ ...args, maxDurationMs: 10800000 }, root).maxDurationMs, 10800000);
  assert.throws(() => validateH2aRunRequest({ ...args, maxDurationMs: 10800001 }, root), /exceeds the 10800000 ms \(180 minute\) ceiling/);
  for (const maxDurationMs of [0, -1]) {
    assert.throws(() => validateH2aRunRequest({ ...args, maxDurationMs }, root), /positive integer/);
  }
  assert.throws(() => validateH2aRunRequest({ ...args, maxDurationMs: 1.5 }, root), /positive integer/);
  assert.throws(() => validateH2aRunRequest({ ...args, maxDurationMs: "3600000" }, root), /positive integer/);
  // A total budget only means something for a headless Vibe run.
  assert.throws(() => validateH2aRunRequest({ ...args, headless: false, maxDurationMs: 60_000 }, root), /maxDurationMs/);
  assert.throws(() => validateH2aRunRequest({ ...args, profile: "claude", maxDurationMs: 60_000 }, root), /maxDurationMs/);
});

for (const role of ["claim", "CONTROL"]) {
  test(`Vibe delegation resolves a live ${role} only in the authorized workspace`, t => {
    const { root, workspace, main, bus } = fixture(t);
    fixtureCheckout(main, workspace);
    const store = createLocalStore({ root: bus });
    const instance = delegation.delegatorInstance;
    const at = new Date().toISOString();
    writePresence(bus, {
      sessionId: "sess:fixture", instance, startedAt: at, heartbeatAt: at, state: "live",
      workspace: { id: workspaceId, path: main, host: "codex", label: "fixture" },
      launchContext: { cwd: main, command: "fixture", nativePty: { session: delegation.delegatorTmuxSession } },
      interests: { scopes: ["scope:default"], negotiations: [] }, subscribedTopics: [],
    });
    assert.throws(() => authorizeMcpVibeDelegation(bus, workspace, main, delegation), /authorized/);
    if (role === "claim") {
      seedClaimHistory(bus, { type: "claim", workspaceId, instance, at });
      captureLegacyClaimCutoff(bus);
    }
    else store.registerInstance({ id: instance, instance, roles: [role], scopes: ["scope:default"], capabilities: [],
      endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: at });
    assert.doesNotThrow(() => authorizeMcpVibeDelegation(bus, workspace, main, delegation));
    assert.throws(() => authorizeMcpVibeDelegation(bus, workspace, root, delegation), /authorized/);
    assert.throws(() => authorizeMcpVibeDelegation(bus, workspace, main,
      { ...delegation, delegatorTmuxSession: "h2a-other-fixture" }), /authorized/);
  });
}

function withEnv(overrides, fn) {
  const saved = new Map();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try { return fn(); }
  finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function writeFixturePresence(bus, { sessionId, instance, workspaceId: wsId, path, tmuxSession, cliPid }) {
  const at = new Date().toISOString();
  writePresence(bus, {
    sessionId, instance, startedAt: at, heartbeatAt: at, state: "live",
    workspace: { id: wsId, path, host: "claude", label: "fixture" },
    launchContext: {
      cwd: path, command: "fixture",
      nativePty: { session: tmuxSession, ...(cliPid !== undefined ? { cliPid } : {}) },
    },
    interests: { scopes: ["scope:default"], negotiations: [] }, subscribedTopics: [],
  });
  return at;
}

for (const role of ["claim", "CONTROL"]) {
  test(`a ${role} on a plain parent directory delegates Vibe into nested git repos (MCP and CLI)`, t => {
    const { root, bus } = fixture(t);
    const fakeHome = join(root, "fake-home");
    const parent = join(fakeHome, "src", "umbrella");
    const nestedMain = join(parent, "nested-repo");
    const nestedLane = join(nestedMain, ".worktrees", "lane-1");
    for (const dir of [dirname(nestedLane), bus]) mkdirSync(dir, { recursive: true });
    fixtureCheckout(nestedMain, nestedLane);
    const store = createLocalStore({ root: bus });
    const parentWsId = "ws:11111111-1111-5111-8111-111111111111";
    const instance = delegation.delegatorInstance;
    const at = writeFixturePresence(bus, {
      sessionId: "sess:parent", instance, workspaceId: parentWsId, path: parent,
      tmuxSession: delegation.delegatorTmuxSession, cliPid: process.ppid,
    });
    withEnv({ HOME: fakeHome, USERPROFILE: fakeHome, H2A_ROOT: bus }, () => {
      assert.throws(() => authorizeMcpVibeDelegation(bus, nestedLane, nestedMain, delegation), /authorized/);
      if (role === "claim") {
        seedClaimHistory(bus, { type: "claim", workspaceId: parentWsId, instance, at });
        captureLegacyClaimCutoff(bus);
      }
      else store.registerInstance({ id: instance, instance, roles: [role], scopes: ["scope:default"], capabilities: [],
        endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: at });
      assert.doesNotThrow(() => authorizeMcpVibeDelegation(bus, nestedLane, nestedMain, delegation));
      if (process.platform === "linux") {
        assert.doesNotThrow(() => authorizeCliVibeDelegation(nestedLane, nestedMain));
      }
    });
  });
}

test("ancestor delegation refuses $HOME, ancestors of $HOME, and /", t => {
  const { root, bus } = fixture(t);
  const fakeHome = join(root, "fake-home");
  const nestedMain = join(fakeHome, "src", "nested-repo");
  const nestedLane = join(nestedMain, ".worktrees", "lane-1");
  mkdirSync(dirname(nestedLane), { recursive: true });
  fixtureCheckout(nestedMain, nestedLane);
  createLocalStore({ root: bus });
  const instance = delegation.delegatorInstance;

  for (const [label, forbiddenPath, wsId] of [
    ["home", fakeHome, "ws:22222222-2222-5222-8222-222222222222"],
    ["home-ancestor", root, "ws:33333333-3333-5333-8333-333333333333"],
    ["fs-root", parse(root).root, "ws:44444444-4444-5444-8444-444444444444"],
  ]) {
    const subBus = join(bus, label);
    mkdirSync(subBus, { recursive: true });
    createLocalStore({ root: subBus });
    const at = writeFixturePresence(subBus, {
      sessionId: `sess:${label}`, instance, workspaceId: wsId, path: forbiddenPath,
      tmuxSession: delegation.delegatorTmuxSession,
    });
    seedClaimHistory(subBus, { type: "claim", workspaceId: wsId, instance, at });
    captureLegacyClaimCutoff(subBus);
    withEnv({ HOME: fakeHome, USERPROFILE: fakeHome }, () => {
      assert.throws(() => authorizeMcpVibeDelegation(subBus, nestedLane, nestedMain, delegation), /authorized/);
    });
  }
});

test("nearest conductor wins: an occupied target or enclosing Git root blocks the ancestor", t => {
  const { root, bus } = fixture(t);
  const fakeHome = join(root, "fake-home");
  const parent = join(fakeHome, "src", "umbrella");
  const mid = join(parent, "group");
  const nestedMain = join(mid, "nested-repo");
  const nestedLane = join(nestedMain, ".worktrees", "lane-1");
  const sibling = join(parent, "unrelated-sibling");
  for (const dir of [dirname(nestedLane), sibling, bus]) mkdirSync(dir, { recursive: true });
  fixtureCheckout(nestedMain, nestedLane);
  createLocalStore({ root: bus });
  const parentWsId = "ws:55555555-5555-5555-8555-555555555555";
  const siblingWsId = "ws:77777777-7777-5777-8777-777777777777";
  const mainWsId = durableWorkspaceId(nestedMain);
  const parentInstance = delegation.delegatorInstance;
  const closerInstance = "claude:closer:bbbbbbbbbbbb";
  const siblingInstance = "claude:sibling:cccccccccccc";

  const at = writeFixturePresence(bus, {
    sessionId: "sess:parent", instance: parentInstance, workspaceId: parentWsId, path: parent,
    tmuxSession: delegation.delegatorTmuxSession,
  });
  seedClaimHistory(bus, { type: "claim", workspaceId: parentWsId, instance: parentInstance, at });

  // A non-conductor presence on main and an elected conductor on a sibling do not block the ancestor.
  writePresence(bus, {
    sessionId: "sess:main-worker", instance: closerInstance, startedAt: at, heartbeatAt: at, state: "live",
    workspace: { id: mainWsId, path: nestedMain, host: "claude", label: "fixture" },
    launchContext: { cwd: nestedMain, command: "fixture", nativePty: { session: "h2a-closer" } },
    interests: { scopes: ["scope:default"], negotiations: [] }, subscribedTopics: [],
    ...fixtureAttachment(closerInstance),
  });
  writeFixturePresence(bus, {
    sessionId: "sess:sibling", instance: siblingInstance, workspaceId: siblingWsId, path: sibling,
    tmuxSession: "h2a-sibling",
  });
  seedClaimHistory(bus, { type: "claim", workspaceId: siblingWsId, instance: siblingInstance, at });
  captureLegacyClaimCutoff(bus);

  withEnv({ HOME: fakeHome }, () => {
    assert.doesNotThrow(() => authorizeMcpVibeDelegation(bus, nestedLane, nestedMain, delegation));
    // Once the closer instance is elected conductor on main (verified v1 post-cutoff claim), the ancestor is refused.
    seedVerifiedClaim(bus, {
      type: "claim", workspaceId: mainWsId, gitCommonDir: join(nestedMain, ".git"),
      instance: closerInstance, sessionId: "sess:main-worker", at,
    });
    assert.throws(() => authorizeMcpVibeDelegation(bus, nestedLane, nestedMain, delegation), /authorized/);
  });

  // A plain intermediate directory has no repository seat over the target.
  const midBus = join(root, "bus-mid");
  mkdirSync(midBus, { recursive: true });
  createLocalStore({ root: midBus });
  const atMid = writeFixturePresence(midBus, {
    sessionId: "sess:parent", instance: parentInstance, workspaceId: parentWsId, path: parent,
    tmuxSession: delegation.delegatorTmuxSession,
  });
  seedClaimHistory(midBus, { type: "claim", workspaceId: parentWsId, instance: parentInstance, at: atMid });
  const midLegacyId = "ws:88888888-8888-5888-8888-888888888888";
  writeFixturePresence(midBus, {
    sessionId: "sess:mid", instance: closerInstance, workspaceId: midLegacyId, path: mid,
    tmuxSession: "h2a-mid",
  });
  seedClaimHistory(midBus, { type: "claim", workspaceId: midLegacyId, instance: closerInstance, at: atMid });
  captureLegacyClaimCutoff(midBus);
  withEnv({ HOME: fakeHome }, () => {
    assert.doesNotThrow(() => authorizeMcpVibeDelegation(midBus, nestedLane, nestedMain, delegation));
    fixtureCheckout(mid);
    assert.throws(() => authorizeMcpVibeDelegation(midBus, nestedLane, nestedMain, delegation), /authorized/);
  });
});

test("ancestor delegation refuses an unrelated sibling directory and prefix-similar names", t => {
  const { root, bus } = fixture(t);
  const fakeHome = join(root, "fake-home");
  const sibling = join(fakeHome, "src", "other");
  const prefixTrap = join(fakeHome, "src", "umbrella");
  const nestedMain = join(fakeHome, "src", "umbrella-repo");
  const nestedLane = join(nestedMain, ".worktrees", "lane-1");
  for (const dir of [sibling, prefixTrap, dirname(nestedLane), bus]) mkdirSync(dir, { recursive: true });
  fixtureCheckout(nestedMain, nestedLane);
  const instance = delegation.delegatorInstance;

  for (const [label, wsPath, wsId] of [
    ["sibling", sibling, "ws:99999999-9999-5999-8999-999999999999"],
    ["prefix-trap", prefixTrap, "ws:abababab-abab-5aba-8aba-abababababab"],
  ]) {
    const subBus = join(bus, label);
    mkdirSync(subBus, { recursive: true });
    createLocalStore({ root: subBus });
    const at = writeFixturePresence(subBus, {
      sessionId: `sess:${label}`, instance, workspaceId: wsId, path: wsPath,
      tmuxSession: delegation.delegatorTmuxSession,
    });
    seedClaimHistory(subBus, { type: "claim", workspaceId: wsId, instance, at });
    captureLegacyClaimCutoff(subBus);
    withEnv({ HOME: fakeHome, USERPROFILE: fakeHome }, () => {
      assert.throws(() => authorizeMcpVibeDelegation(subBus, nestedLane, nestedMain, delegation), /authorized/);
    });
  }
});

test("the same MCP request returns the Vibe stalled receipt with output paths", t => {
  const { root, workspace } = fixture(t);
  const runDir = join(workspace, ".h2a", "runs", "fixture-vibe");
  mkdirSync(runDir, { recursive: true });
  const logs = { path: join(runDir, "output.log") };
  const result = { path: join(runDir, "result.json") };
  let starts = 0;
  const launch = createH2aRunLauncher(() => { starts++; return { state: "started", logs, result }; });
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, role: "build" };
  assert.equal(handleH2aRun(args, root, launch, delegation).state, "started");
  writeFileSync(result.path, JSON.stringify({ kind: "h2a.run.failure", version: 1, state: "stalled", code: "vibe-stalled" }));
  assert.deepEqual(handleH2aRun(args, root, launch, delegation), {
    kind: "h2a.run.failure", version: 1, state: "stalled", code: "vibe-stalled", launchId: "fixture-vibe", logs, result,
  });
  assert.equal(starts, 1);
});

test("the same MCP request returns the Vibe incomplete receipt as non-success", t => {
  const { root, workspace } = fixture(t);
  const runDir = join(workspace, ".h2a", "runs", "fixture-vibe-incomplete");
  mkdirSync(runDir, { recursive: true });
  const logs = { path: join(runDir, "output.log") };
  const result = { path: join(runDir, "result.json") };
  let starts = 0;
  const launch = createH2aRunLauncher(() => { starts++; return { state: "started", logs, result }; });
  const args = {
    profile: "vibe", name: "fixture-vibe-incomplete", workspace, prompt: "Fictitious brief",
    background: true, role: "build", completionMarker: "ALL_DONE", maxResumes: 2,
  };
  const parsed = validateH2aRunRequest(args, root);
  assert.equal(parsed.completionMarker, "ALL_DONE");
  assert.equal(parsed.maxResumes, 2);
  assert.deepEqual(buildH2aRunInvocation(parsed, "/fictional/h2a").args.slice(-4), [
    "--completion-marker", "ALL_DONE", "--max-resumes", "2",
  ]);
  assert.throws(() => validateH2aRunRequest({ ...args, maxResumes: -1 }, root), /maxResumes/);
  assert.throws(() => validateH2aRunRequest({ ...args, maxResumes: 11 }, root), /maxResumes/);
  assert.throws(() => validateH2aRunRequest({ ...args, completionMarker: "a\nb" }, root), /completionMarker/);
  assert.throws(() => validateH2aRunRequest({ ...args, profile: "codex", headless: true, role: undefined }, root), /completionMarker/);
  assert.equal(handleH2aRun(args, root, launch, delegation).state, "started");
  writeFileSync(result.path, JSON.stringify({
    kind: "h2a.run.failure", version: 1, state: "incomplete", code: "vibe-incomplete", exitCode: 0, resumes: 2,
  }));
  assert.deepEqual(handleH2aRun(args, root, launch, delegation), {
    kind: "h2a.run.failure", version: 1, state: "incomplete", code: "vibe-incomplete",
    exitCode: 0, resumes: 2, launchId: "fixture-vibe-incomplete", logs, result,
  });
  assert.equal(starts, 1);
});

test("a repeated h2a_run status reports the effective total duration limit", t => {
  const { root, workspace } = fixture(t);
  const runDir = join(workspace, ".h2a", "runs", "fixture-vibe");
  mkdirSync(runDir, { recursive: true });
  const logs = { path: join(runDir, "output.log") };
  const result = { path: join(runDir, "result.json") };
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, role: "build" };
  // The executor records the budget it was actually handed, so the assertion
  // pins the MCP-request contract rather than the runtime's own default.
  const seen = [];
  const launch = createH2aRunLauncher(request => {
    seen.push(request.maxDurationMs);
    return { state: "started", logs, result, limits: { maxDurationMs: request.maxDurationMs,
      effectiveMaxDurationMs: request.maxDurationMs, idleTimeoutMs: request.idleTimeoutMs ?? 120_000 } };
  });
  const started = handleH2aRun(args, root, launch, delegation);
  assert.equal(started.state, "started");
  // Omitted by the caller, yet the request carries the 60-minute build default.
  assert.equal(seen[0], 3600000);
  // Still running: the repeated call returns the same status, limits included.
  const polled = handleH2aRun(args, root, launch, delegation);
  assert.equal(polled.limits.maxDurationMs, 3600000);
  // Completed: the final receipt keeps carrying the effective limit.
  writeFileSync(result.path, JSON.stringify({ kind: "h2a.run.completion", version: 1, state: "done", exitCode: 0 }));
  const completed = handleH2aRun(args, root, launch, delegation);
  assert.equal(completed.state, "done");
  assert.equal(completed.limits.maxDurationMs, 3600000);
  assert.equal(seen.length, 1);
  // An explicit budget is what the poll reports, never the default.
  const other = { ...args, name: "fixture-vibe-explicit", maxDurationMs: 45 * 60_000 };
  assert.equal(handleH2aRun(other, root, launch, delegation).limits.maxDurationMs, 2700000);
  assert.equal(seen[1], 2700000);
});

test("the idle watchdog keeps its common 899999 ms ceiling and refuses more", t => {
  const { root, workspace } = fixture(t);
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, role: "build" };
  // Same ceiling as the CLI runtime validator: the two must never drift apart.
  assert.equal(validateH2aRunRequest({ ...args, idleTimeoutMs: 899_999 }, root).idleTimeoutMs, 899_999);
  for (const idleTimeoutMs of [900_000, 1_800_000, 3_600_000]) {
    assert.throws(() => validateH2aRunRequest({ ...args, idleTimeoutMs }, root), /idleTimeoutMs' requires headless Vibe and an integer between 1000 and 899999/);
  }
  // The watchdog ceiling is independent of the total budget: 2h stays launchable.
  assert.equal(validateH2aRunRequest({ ...args, idleTimeoutMs: 899_999, maxDurationMs: 7_200_000 }, root).maxDurationMs, 7_200_000);
});

test("a status polled while the run is still launching already carries its limits", t => {
  const { root, workspace } = fixture(t);
  // A slow executor keeps the launch in flight while the caller polls again.
  const launch = createH2aRunLauncher(() => new Promise(() => {}));
  const args = { profile: "vibe", name: "fixture-vibe", workspace, prompt: "Fictitious brief", background: true, role: "build" };
  assert.equal(handleH2aRun(args, root, launch, delegation) instanceof Promise, true);
  // Second call during startup: only state, id and retrySafe were reported before.
  assert.deepEqual(handleH2aRun(args, root, launch, delegation), {
    state: "launching", launchId: "fixture-vibe", retrySafe: false,
    limits: { maxDurationMs: 3600000, effectiveMaxDurationMs: 3600000, idleTimeoutMs: 120000 },
  });
  // An explicit budget and watchdog are the ones reported, never the defaults.
  const explicit = { ...args, name: "fixture-vibe-explicit", maxDurationMs: 45 * 60_000, idleTimeoutMs: 600_000 };
  handleH2aRun(explicit, root, launch, delegation);
  assert.deepEqual(handleH2aRun(explicit, root, launch, delegation).limits,
    { maxDurationMs: 2700000, effectiveMaxDurationMs: 2700000, idleTimeoutMs: 600_000 });
});

test("headless_vibe_review_allowed", t => {
  const { root, workspace } = fixture(t);
  const args = {
    profile: "vibe",
    name: "fixture-vibe-review",
    workspace,
    prompt: "Fictitious review brief",
    background: true,
    model: "mistral-5-flash",
    role: "review",
    headless: true,
  };
  const request = validateH2aRunRequest(args, root);
  assert.equal(request.profile, "vibe");
  assert.equal(request.role, "review");
  assert.equal(request.headless, true);
  assert.equal(request.h2aSidecar, false);
  assert.equal(request.model, "mistral-5-flash");
  // Limits, sidecar guard, delegation guard, and interactive default stay intact.
  const bounded = validateH2aRunRequest({ ...args, idleTimeoutMs: 60_000, maxDurationMs: 30 * 60_000 }, root);
  assert.equal(bounded.idleTimeoutMs, 60_000);
  assert.equal(bounded.maxDurationMs, 30 * 60_000);
  assert.throws(() => validateH2aRunRequest({ ...args, h2aSidecar: true }, root), /sidecar/);
  assert.match(
    handleH2aRun(args, root, () => assert.fail("must not launch without delegation")).error,
    /authenticated conductor or swarm/,
  );
  // Interactive default for role=review without headless:true stays unchanged.
  assert.equal(validateH2aRunRequest({ ...args, headless: undefined }, root).headless, false);
  assert.equal(validateH2aRunRequest({ ...args, headless: false }, root).headless, false);
});

test("headless_vibe_review_uses_build_launch_path", async t => {
  const { root, workspace } = fixture(t);
  const base = {
    profile: "vibe",
    workspace,
    prompt: "Fictitious brief",
    background: true,
    model: "mistral-5-flash",
    headless: true,
  };
  const buildArgs = { ...base, name: "fixture-build", role: "build" };
  const reviewArgs = { ...base, name: "fixture-review", role: "review" };
  const captured = {};
  for (const [label, args] of [["build", buildArgs], ["review", reviewArgs]]) {
    const res = handleH2aRun(args, root, req => {
      captured[label] = {
        req,
        limits: vibeRunLimits(req),
        invocation: buildH2aRunInvocation(req, "/fictional/h2a"),
      };
      return { state: "started" };
    }, delegation);
    assert.equal(res.state, "started", JSON.stringify(res));
  }
  // Exact same headless request posture, duration budget, limits, and CLI flags
  // (differing only in launch name and --role value).
  assert.deepEqual(captured.review.limits, captured.build.limits);
  assert.equal(captured.review.req.headless, captured.build.req.headless);
  assert.equal(captured.review.req.h2aSidecar, captured.build.req.h2aSidecar);
  assert.equal(captured.review.req.maxDurationMs, captured.build.req.maxDurationMs);
  assert.equal(captured.review.req.gateway, captured.build.req.gateway);
  assert.equal(captured.review.req.model, captured.build.req.model);
  const normalize = (args, name, role) => args.map(a => (a === name ? "<name>" : a === role ? "<role>" : a));
  assert.deepEqual(
    normalize(captured.review.invocation.args, "fixture-review", "review"),
    normalize(captured.build.invocation.args, "fixture-build", "build"),
  );
  assert.ok(captured.review.invocation.args.includes("--headless"));
  assert.ok(!captured.review.invocation.args.includes("--interactive"));

  if (process.platform !== "linux") return;
  // Also prove both roles execute through the exact same launchVibeHeadless path:
  // same env file resolution, same worktree-local temp dir, same vibe CLI flags.
  mkdirSync(qualificationRoot, { recursive: true });
  const fixtureRoot = realpathSync(mkdtempSync(join(qualificationRoot, "vibe-review-path-")));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  const checkout = join(fixtureRoot, "project");
  const laneBuild = join(checkout, ".tmp", "lane-build");
  const laneReview = join(checkout, ".tmp", "lane-review");
  const bus = join(fixtureRoot, "bus", ".h2a");
  const bin = join(fixtureRoot, "bin");
  for (const dir of [checkout, bus, bin]) mkdirSync(dir, { recursive: true });
  const env = qualifiedEnvironment(fixtureRoot);
  const git = (...args) => execFileSync("git", args, { cwd: checkout, env, stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.name=Test Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
  git("worktree", "add", "-qb", "lane-build", laneBuild);
  git("worktree", "add", "-qb", "lane-review", laneReview);
  const vibeEnvFile = join(fixtureRoot, "vibe.env");
  writeFileSync(vibeEnvFile, "MISTRAL_API_KEY=fictitious-review-key\n", { mode: 0o600 });
  const vibeHome = join(fixtureRoot, "vibe-home");
  mkdirSync(vibeHome, { recursive: true });
  writeFileSync(join(vibeHome, "config.toml"), '[[mcp_servers]]\nname = "h2a"\ntransport = "stdio"\n');
  writeFileSync(join(bin, "vibe"), [
    "#!/bin/sh",
    "printf 'ARGS:%s\\n' \"$*\" > \"$H2A_TEST_CAPTURE\"",
    "printf 'KEY:%s\\n' \"$MISTRAL_API_KEY\" >> \"$H2A_TEST_CAPTURE\"",
    "printf 'TMP:%s\\n' \"$TMPDIR\" >> \"$H2A_TEST_CAPTURE\"",
    "printf 'MCP:%s:%s\\n' \"$VIBE_ENABLE_MCP\" \"$VIBE_MCP_SERVERS\" >> \"$H2A_TEST_CAPTURE\"",
    "echo 'Fictitious vibe complete'",
    "echo 'DONE'",
  ].join("\n") + "\n", { mode: 0o700 });

  createLocalStore({ root: bus });
  const wsId = "ws:12121212-1212-5212-8212-121212121212";
  const at = writeFixturePresence(bus, {
    sessionId: "sess:review-conductor",
    instance: delegation.delegatorInstance,
    workspaceId: wsId,
    path: checkout,
    tmuxSession: delegation.delegatorTmuxSession,
  });
  seedClaimHistory(bus, { type: "claim", workspaceId: wsId, instance: delegation.delegatorInstance, at });
  captureLegacyClaimCutoff(bus);

  const runInLane = async (name, role, lane) => {
    const captureFile = join(fixtureRoot, `${name}.capture`);
    const laneEnv = {
      ...env,
      PATH: [bin, env.PATH].join(delimiter),
      H2A_VIBE_ENV_FILE: vibeEnvFile,
      VIBE_HOME: vibeHome,
      H2A_TEST_CAPTURE: captureFile,
      VIBE_ENABLE_MCP: "true",
      VIBE_MCP_SERVERS: '[{"name":"h2a"}]',
    };
    const saved = new Map();
    for (const [k, v] of Object.entries({
      ...env,
      PATH: laneEnv.PATH,
      VIBE_HOME: vibeHome,
      H2A_TEST_CAPTURE: captureFile,
      VIBE_ENABLE_MCP: "true",
      VIBE_MCP_SERVERS: '[{"name":"h2a"}]',
      MISTRAL_API_KEY: undefined,
      H2A_VIBE_ENV_FILE: undefined,
    })) {
      saved.set(k, process.env[k]);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      const executor = createMcpRunExecutor(bus, laneEnv);
      const launch = createH2aRunLauncher(executor);
      const runArgs = {
        profile: "vibe",
        name,
        workspace: lane,
        prompt: "Fictitious review brief",
        background: true,
        model: "mistral-5-flash",
        role,
        headless: true,
      };
      let result = await handleH2aRun(runArgs, checkout, launch, delegation);
      for (let attempt = 0; attempt < 200 && ["launching", "started"].includes(result.state); attempt++) {
        await delay(25);
        result = await handleH2aRun(runArgs, checkout, launch, delegation);
      }
      assert.equal(result.state, "done", JSON.stringify(result));
      assert.equal(result.exitCode, 0, JSON.stringify(result));
      return readFileSync(captureFile, "utf8")
        .replaceAll(lane, "<lane>")
        .replaceAll(name, "<name>");
    } finally {
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  const buildTrace = await runInLane("vibe-build-lane", "build", laneBuild);
  const reviewTrace = await runInLane("vibe-review-lane", "review", laneReview);
  const redactSessionId = text => text.replace(/--session-id [0-9a-f-]{36}/i, "--session-id <uuid>");
  assert.equal(redactSessionId(reviewTrace), redactSessionId(buildTrace));
  assert.match(redactSessionId(reviewTrace), /^ARGS:--prompt-file <lane>\/\.h2a\/runs\/<name>\/prompt --model mistral-5-flash --workdir <lane> --auto-approve --output streaming --time-limit 3600 --session-id <uuid>$/m);
  assert.match(reviewTrace, /^KEY:fictitious-review-key$/m);
  assert.match(reviewTrace, /^TMP:<lane>\/\.tmp$/m);
  assert.match(reviewTrace, /^MCP:true:\[{"name":"h2a"}\]$/m);
});

test("headless_vibe_unknown_role_still_refused", t => {
  const { root, workspace } = fixture(t);
  const args = {
    profile: "vibe",
    name: "fixture-vibe-bad-role",
    workspace,
    prompt: "Fictitious brief",
    background: true,
    model: "mistral-5-flash",
    headless: true,
  };
  for (const role of ["unknown", "deploy", "challenge", 123]) {
    assert.throws(
      () => validateH2aRunRequest({ ...args, role }, root),
      /delegated builds and reviews|invalid agy run role/,
      `expected headless Vibe to refuse role=${String(role)}`,
    );
  }
  // Interactive Vibe and other profiles still reject unknown roles via the existing guard.
  assert.throws(
    () => validateH2aRunRequest({ ...args, headless: false, role: "unknown" }, root),
    /invalid agy run role/,
  );
  assert.throws(
    () => validateH2aRunRequest({ ...args, profile: "codex", role: "unknown" }, root),
    /invalid agy run role/,
  );
  // AGY Claude build guard remains unchanged.
  assert.throws(
    () => validateH2aRunRequest({ ...args, profile: "agy", model: "claude-opus-5-5-high", role: "build" }, root),
    /allow-claude-build|reserved for reviews/,
  );
});

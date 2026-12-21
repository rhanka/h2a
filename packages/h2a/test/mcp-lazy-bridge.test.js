// Increment A1 — an ephemeral `agy` MCP bridge registers LAZILY: initialize,
// tools/list and every read-only tool answer without opening a session or
// touching the writer/presence locks, and the first identity-requiring call
// activates identity + presence in-band. Interactive sessions keep opening at
// boot (regression guard for 49f1986013 « start identity at boot again »).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runCli as runTrackCli } from "@sentropic/track";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { bridgeCentralMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client";
import { captureCentralAttachment, isEphemeralAutoOpen } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { createIdentityController } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/index";
import { createMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server";
import { qualificationRoot, qualifiedEnvironment } from "./helpers/qual-env.js";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
/** The parent argv that tells a bridge it belongs to a one-shot print run. */
const printArgv = ["node", "/opt/agy/dist/cli.js", "-p", "finish the lane brief"];

function fixture() {
  // h2a_run refuses OS-temporary workspaces: own a mkdtemp under the repo
  // qualification root, like the other central attachment fixtures.
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, "a1-lazy-"));
  mkdirSync(join(dir, "repo"), { mode: 0o700 });
  const root = join(dir, "state");
  const qualified = qualifiedEnvironment(dir);
  const env = { ...qualified, H2A_ROOT: root, H2A_MCP_CENTRAL: "1" };
  const runtimeBase = qualified.XDG_RUNTIME_DIR;
  const repo = join(dir, "repo");
  const io = { cwd: repo, out() {}, err() {} };
  assert.equal(runTrackCli(["init"], io), 0);
  writeFileSync(join(repo, "BRANCH.md"), "# Feature: lazy bridge — lazy only\n\n## Plan / Todo (lot-based)\n- [ ] **Lot 1 — lazy only**\n");
  assert.equal(runTrackCli(["branch", "import", "BRANCH.md", "--commit", "fixture"], io), 0);
  return { dir, root, runtimeBase, env, repo, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}

async function endpoint() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return `http://127.0.0.1:${port}/mcp`;
}

function rpcChannel(input, output) {
  const pending = new Map();
  let nextId = 0;
  const reader = createInterface({ input: output });
  reader.on("line", line => {
    const frame = JSON.parse(line);
    const handler = pending.get(frame.id);
    if (handler) { pending.delete(frame.id); handler(frame); }
  });
  return { call(method, params, timeout = 15_000) {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} timed out`)); }, timeout);
      pending.set(id, frame => { clearTimeout(timer); resolve(frame); });
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
    });
  }, close() { reader.close(); input.end(); } };
}

function connect(f, url, env, flags = { host: "agy", "auto-open": "true" }) {
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  const channel = rpcChannel(input, output);
  const running = bridgeCentralMcpStdio({
    endpoint: url, runtimeBase: f.runtimeBase, stdin: input, stdout: output, signal: controller.signal,
    workspaceRoot: f.repo, attachment: captureCentralAttachment(f.root, f.repo, flags, { ...f.env, ...env })
  });
  return { ...channel, async close() { controller.abort(); channel.close(); await running; output.end(); } };
}

const initialize = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agy-lazy-fixture", version: "1" } };

/**
 * Run `body` while another process holds the global writer lock. Any lock
 * acquisition made by this tree would have to spawn `flock --exclusive` and
 * would stall against the holder: the assertion is that nothing in the tree
 * ever waits for it.
 */
async function underWriterLock(f, body) {
  const lockPath = join(f.root, ".h2a-writer-control", ".mutation.lock");
  mkdirSync(join(lockPath, ".."), { recursive: true, mode: 0o700 });
  const fd = (await import("node:fs")).openSync(lockPath, "a", 0o600);
  (await import("node:fs")).closeSync(fd);
  const holder = spawn("/usr/bin/flock", ["--exclusive", "--no-fork", lockPath, process.execPath, "-e",
    "process.stdout.write('locked'); process.stdin.resume();"], { stdio: ["pipe", "pipe", "ignore"] });
  const released = () => { try { holder.stdin.end(); } catch { /* gone */ } };
  try {
    await Promise.race([once(holder.stdout, "data"), once(holder, "exit").then(() => assert.fail("the writer-lock holder never acquired"))]);
    return await body();
  } finally { released(); await once(holder, "exit").catch(() => {}); }
}

function presenceFiles(root) {
  try { return readdirSync(join(root, "presence")).filter(name => name.endsWith(".json")); } catch { return []; }
}

test("A1/1: a non-interactive agy bridge doing initialize + tools/list + a read-only call takes ZERO writer-lock acquisitions", { timeout: 60_000 }, async () => {
  const f = fixture();
  let server, channel;
  try {
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: await endpoint() } });
    // The fixture bridge is in-process, so no print-mode ancestor or batch
    // cgroup signals "ephemeral" here: opt in explicitly, as a print run does.
    channel = connect(f, server.endpoint, { H2A_MCP_LAZY: "1" });
    await underWriterLock(f, async () => {
      assert.ok((await channel.call("initialize", initialize)).result, "initialize answers locally");
      const list = await channel.call("tools/list");
      assert.ok(list.result.tools.some(tool => tool.name === "track_status"), "the embedded catalogue answers tools/list");
      const status = await channel.call("tools/call", { name: "track_status", arguments: { level: "task", baselineCommit: "HEAD" } });
      assert.equal(status.error, undefined, JSON.stringify(status.error));
      assert.match(JSON.stringify(status.result), /lazy only/);
    });
    // Zero registration: no presence, no ownership, no instance was minted.
    assert.deepEqual(presenceFiles(f.root), [], "a lazy bridge opens no presence session");
    assert.equal(readdirSync(join(f.runtimeBase, "h2a-mcp-central")).includes("marker.json"), true, "the central itself stays up");
  } finally {
    await channel?.close();
    await server?.stop();
    f.cleanup();
  }
});

test("A1/2: the first identity-requiring call registers exactly once, then reuses that registration", { timeout: 60_000 }, async () => {
  const f = fixture();
  let server, channel;
  try {
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: await endpoint() },
      runExecutor: request => ({ workspace: request.workspace }) });
    channel = connect(f, server.endpoint, { H2A_MCP_LAZY: "1" });
    assert.ok((await channel.call("initialize", initialize)).result);
    assert.deepEqual(presenceFiles(f.root), [], "still unregistered after initialize");
    // `h2a_send` signs and attributes a session, so it is exactly the kind of
    // call a lazy bridge must register for before it runs. (`h2a_conductor`
    // cannot probe this: the server classifies it identity-independent.)
    // Its own refusal (no live recipient) is expected and irrelevant here.
    const first = await channel.call("tools/call", { name: "h2a_send", arguments: { to: "nobody", message: "hi" } }, 40_000);
    assert.equal(first.error, undefined, JSON.stringify(first.error));
    const opened = presenceFiles(f.root);
    assert.equal(opened.length, 1, "the first identity-requiring call opens exactly one presence session");
    const status = JSON.parse((await channel.call("tools/call", { name: "h2a_identity_status", arguments: {} })).result.content[0].text);
    assert.equal(status.state, "identity_ready");
    const second = await channel.call("tools/call", { name: "h2a_send", arguments: { to: "nobody", message: "again" } }, 40_000);
    assert.equal(second.error, undefined);
    assert.deepEqual(presenceFiles(f.root), opened, "a second call reuses the registration");
  } finally {
    await channel?.close();
    await server?.stop();
    f.cleanup();
  }
});

test("A1/3: an interactive agy session (native PTY presence) still opens its presence at boot", { timeout: 60_000 }, async () => {
  const f = fixture();
  let server, channel;
  const session = { H2A_NATIVE_PRESENCE_NAME: "agy interactive", H2A_NATIVE_PRESENCE_BINDING: "agy:resume:pty-conversation",
    H2A_NATIVE_PTY_SESSION: "h2a-pty-fixture" };
  try {
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: await endpoint() } });
    channel = connect(f, server.endpoint, session);
    assert.ok((await channel.call("initialize", initialize)).result);
    const deadline = Date.now() + 20_000;
    while (presenceFiles(f.root).length === 0 && Date.now() < deadline) await delay(100);
    assert.equal(presenceFiles(f.root).length, 1, "an interactive session must not wait for a tool call (49f1986013)");
  } finally {
    await channel?.close();
    await server?.stop();
    f.cleanup();
  }
});

test("A1/4: a lazy bridge that exits without any call leaves no presence behind", { timeout: 60_000 }, async () => {
  const f = fixture();
  let server, channel;
  try {
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: await endpoint() } });
    channel = connect(f, server.endpoint, { H2A_MCP_LAZY: "1" });
    assert.ok((await channel.call("initialize", initialize)).result);
    assert.ok((await channel.call("tools/list")).result);
    await channel.close();
    channel = undefined;
    assert.deepEqual(presenceFiles(f.root), [], "an unregistered bridge leaves nothing to reap");
  } finally {
    await channel?.close();
    await server?.stop();
    f.cleanup();
  }
});

test("A1/predicate: only a one-shot print run over a lazy-capable host is ephemeral", () => {
  const agy = { host: "agy", "auto-open": "true" };
  assert.equal(isEphemeralAutoOpen(agy, {}, printArgv), true, "agy -p is ephemeral");
  assert.equal(isEphemeralAutoOpen(agy, {}, ["node", "/opt/agy/dist/cli.js", "--input-format", "stream-json"]), true);
  assert.equal(isEphemeralAutoOpen(agy, {}, ["node", "/opt/agy/dist/cli.js"]), false, "an interactive agy has no print flag");
  assert.equal(isEphemeralAutoOpen({ host: "claude", "auto-open": "true" }, { CLAUDE_CODE_SESSION_ID: "c" }, printArgv), false,
    "hosts whose conversation id scopes presence stay eager");
  assert.equal(isEphemeralAutoOpen(agy, { H2A_MCP_READY_FILE: "/run/ack.json", H2A_MCP_READY_NONCE: "n" }, printArgv), false,
    "a structured sidecar launch keeps its readiness contract");
  assert.equal(isEphemeralAutoOpen(agy, { H2A_NATIVE_PTY_SESSION: "h2a-pty" }, printArgv), false, "a PTY wrapper stays eager");
  assert.equal(isEphemeralAutoOpen(agy, {}, printArgv, { lazyAutoOpen: "0" }), false, "H2A_MCP_LAZY=0 forces eager");
  assert.equal(isEphemeralAutoOpen(agy, {}, ["node", "/opt/agy/dist/cli.js"], { lazyAutoOpen: "1" }), true, "H2A_MCP_LAZY=1 opts in");
  assert.equal(isEphemeralAutoOpen({}, {}, printArgv), false, "no --auto-open means no registration to defer");
});

test("A1/ensureReady: a deferred controller starts its worker on demand and resolves once", async () => {
  const worker = { resolve: undefined };
  let started = 0;
  const controller = createIdentityController({
    request: { root: "/nonexistent/a1-lazy", host: "agy", cwd: "/nonexistent/a1-lazy" },
    spawnWorker: () => ({ onResolved: cb => { worker.resolve = cb; }, onError: () => {}, onExitWithoutResult: () => {}, cancel: () => {} }),
    activate: () => { started += 1; return { ok: true, sessionId: "sess:a1" }; }
  });
  assert.equal(controller.status().state, "identity_disabled");
  const pending = controller.ensureReady();
  assert.equal(controller.status().state, "identity_pending", "ensureReady starts the worker on demand");
  worker.resolve({ instance: "agy:lazy", host: "agy", action: "mint", privateKeyPath: "", publicKeyPath: "" });
  const status = await pending;
  assert.equal(status.state, "identity_ready");
  assert.equal(started, 1, "activation runs exactly once");
  assert.equal((await controller.ensureReady()).state, "identity_ready", "a settled controller resolves immediately");
});

// A retry (`retry()` after a transient identity_timeout) begins a SECOND
// attempt. A signed call arriving during that attempt must wait for it: the
// waiting promise is armed per attempt, so a re-attempt that resolved the
// FIRST one can never leave the second unwaitable.
test("A1/ensureReady-retry: a call arriving during a re-attempt waits for that attempt, then goes ready", { timeout: 20_000 }, async () => {
  const attempts = [];
  const controller = createIdentityController({
    request: { root: "/nonexistent/a1-lazy", host: "agy", cwd: "/nonexistent/a1-lazy" },
    retryMinIntervalMs: 0,
    env: {},
    spawnWorker: () => {
      const attempt = { resolve: undefined, failed: undefined };
      attempts.push(attempt);
      return {
        onResolved: cb => { attempt.resolve = cb; },
        onError: cb => { attempt.failed = cb; },
        onExitWithoutResult: () => {},
        cancel: () => {}
      };
    },
    activate: () => ({ ok: true, sessionId: "sess:a1" })
  });
  const first = controller.ensureReady();
  attempts[0].failed("session_open_failed", "mutation_lock_unavailable: the store lock is held");
  assert.equal((await first).state, "identity_failed", "a contended lock fails the first attempt");
  assert.equal(controller.status().retryable, true, "that failure is transient");
  assert.equal(controller.retry(), true, "a transient failure re-attempts");
  assert.equal(controller.status().state, "identity_pending");
  let settledWith;
  const second = controller.ensureReady().then(status => { settledWith = status; });
  await delay(20);
  assert.equal(settledWith, undefined, "ensureReady must still be waiting on the retried attempt");
  assert.equal(controller.status().state, "identity_pending", "a re-attempt is still in flight");
  attempts[1].resolve({ instance: "agy:lazy", host: "agy", action: "mint", privateKeyPath: "", publicKeyPath: "" });
  await second;
  assert.equal(settledWith.state, "identity_ready", "the retried attempt settles the waiter");
});

/**
 * A `tools/call` naming a tool this server does not serve (a typo, another
 * server's tool) has no business registering an ephemeral bridge: the whole
 * point of A1 is that a request with no business effect never pays for an
 * identity worker, a session open and the writer lock just to answer
 * "unknown tool". Names the server DOES serve — the `ui://` render tools that
 * only the composed render module can answer — keep activating.
 */
test("A1/unknown-tool: a name this server does not serve never activates a lazy bridge", { timeout: 20_000 }, async () => {
  mkdirSync(qualificationRoot, { recursive: true });
  const root = mkdtempSync(join(qualificationRoot, "a1-unknown-"));
  let activations = 0;
  let ready = false;
  const identity = {
    status: () => ready
      ? { state: "identity_ready", attemptId: "a1", instance: "agy:lazy", sessionId: "sess:a1", signingAvailable: false }
      : { state: "identity_pending", attemptId: "a1", elapsedMs: 0, timeoutMs: 20_000 },
    start: () => {},
    retry: () => false,
    cancel: () => {},
    signer: () => undefined,
    ensureReady: () => { activations += 1; ready = true; return Promise.resolve(identity.status()); }
  };
  const uiRender = {
    tools: {
      listTools: () => [{ name: "ui_render", description: "render a ui:// resource", inputSchema: { type: "object" } }],
      callTool: name => name === "ui_render" ? { content: [{ type: "text", text: "rendered" }] } : undefined
    },
    resources: { listResources: () => ({ resources: [] }), readResource: () => { throw new Error("no resources"); } }
  };
  const server = createMcpServer({ root, workspaceRoot: root, identity, lazyAutoOpen: true, uiRender, storeInitialize: false });
  /** Probe one name from the pending state a fresh lazy bridge starts in. */
  const probe = async (name, args = {}) => {
    ready = false; activations = 0;
    const result = await server.callTool(name, args);
    return { activationCount: activations, result };
  };
  try {
    const unknown = await probe("definitely_not_an_h2a_tool", {});
    assert.equal(unknown.activationCount, 0, "an unknown name must never register the bridge");
    assert.match(JSON.stringify(unknown.result), /unknown tool/, "and it still answers the unknown-tool error");
    assert.deepEqual(presenceFiles(root), [], "nothing was registered");
    const render = await probe("ui_render", {});
    assert.equal(render.activationCount, 1, "a render tool this server advertises still activates");
    assert.match(JSON.stringify(render.result), /rendered/);
    assert.equal(server.needsActivation("h2a_send", { to: "nobody", message: "hi" }), true, "a signed tool still activates");
    assert.equal(server.needsActivation("track_status", { level: "task" }), false, "a catalogue read never activates");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

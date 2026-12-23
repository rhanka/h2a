import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import childProcess, { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runMcpStdio } from "../dist/index.js";
import { createCentralProtocolServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { CentralCallDrain } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/central-call-drain";
import { AttachmentParticipant } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/participants";

import { createMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/server";
import { handleH2aRun, createH2aRunLauncher, ensureH2aRunEnvPath, executeH2aRunWithAsyncSpawn, executeH2aRunWithSpawn } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/agent-launch";

const request = { name: "worker", profile: "codex", workspace: process.cwd(), prompt: "one brief", background: true, gateway: "off", headless: false, h2aSidecar: true };

// Exercise the default spawn and real adapter. Only kernel reads and subprocesses are fixtures.
function scopeFixture(t, central) {
  const read = fs.readFileSync;
  const child = Object.assign(new EventEmitter(), {
    pid: 4242, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
  let cgroup;
  const files = { "memory.high": "1073741824", "memory.max": "2147483648",
    "pids.max": "64", "memory.swap.max": "0", "cgroup.events": "populated 1" };
  t.mock.method(fs, "readFileSync", (path, ...args) => {
    if (path === "/proc/self/cgroup") return `0::${central}\n`;
    if (path === "/proc/4242/cgroup") return `0::${cgroup}\n`;
    if (String(path).startsWith("/sys/fs/cgroup/")) return files[path.split("/").at(-1)];
    return read(path, ...args);
  });
  const start = t.mock.method(childProcess, "spawn", (command, args) => {
    assert.equal(command, "systemd-run", "unexpected direct launch");
    cgroup = "/user.slice/h2a-runs.slice/" + args.find(arg => arg.startsWith("--unit=")).slice(7);
    return child;
  });
  t.mock.method(childProcess, "spawnSync", command => {
    assert.equal(command, "systemctl");
    return { status: 0, stdout: `ActiveState=active\nControlGroup=${cgroup}\nInvocationID=fixture\nRuntimeMaxUSec=60s` };
  });
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  syncBuiltinESMExports();
  return { child, start };
}

test("lane-scope-placement.red: off cannot bypass the scoped child or caller limits", { skip: process.platform !== "linux" }, async t => {
  const { child, start } = scopeFixture(t, "/user.slice/central.scope");
  const result = { kind: "h2a.run.result", version: 1, apiVersion: "h2a.run/v1", runtimeVersion: "1.0.0", ok: true, state: "started",
    session: { id: request.name, tmuxSession: "fixture", host: "native", profile: request.profile, workspace: request.workspace,
      mode: "interactive", background: true, gateway: "direct", h2aSidecar: true, pid: 4243 }, attach: { command: "h2a", args: ["attach", request.name] } };
  let input = "";
  child.stdin.on("data", chunk => { input += chunk; });
  child.stdin.on("finish", () => {
    child.stdout.end(JSON.stringify(result));
    child.emit("close", 0);
  });
  const env = { H2A_RUN_LANE_SCOPE: "off", H2A_RUN_SCOPE_TASKS_MAX: "64", H2A_RUN_SCOPE_RUNTIME_MAX_MS: "60000" };
  assert.deepEqual(await executeH2aRunWithAsyncSpawn(request, undefined, 1000, env), result);
  assert.equal(start.mock.callCount(), 1);
  const [, args] = start.mock.calls[0].arguments;
  assert.ok(args.includes("TasksMax=64") && args.includes("RuntimeMaxSec=60s"));
  assert.equal(input, "GO\n" + request.prompt);
});

test("lane-scope-placement.red: root central refuses without spawning and reports a non-retryable reason", { skip: process.platform !== "linux" }, async t => {
  const { start } = scopeFixture(t, "/");
  await assert.rejects(executeH2aRunWithAsyncSpawn(request), {
    code: "lane-isolation-unavailable", message: /central.*root cgroup/i,
  });
  const failure = await handleH2aRun(request, request.workspace);
  assert.equal(failure.code, "lane-isolation-unavailable");
  assert.equal(failure.retrySafe, false);
  assert.match(failure.error, /central.*root cgroup/i);
  assert.equal(start.mock.callCount(), 0);
});

const capabilityFailure = {
  kind: "h2a.run.failure", version: 1, state: "not-started", code: "native-host-capability-mismatch", launchId: request.name,
  phase: "host-selection", creationAttempted: false, retrySafe: true, missingCapabilities: ["launchFence"],
  host: { socketPath: "/tmp/qualification/legacy.sock", generation: "legacy", hostPid: 123 },
  recovery: { action: "select-compatible-generation", automaticRetry: false },
};

test("should propagate a proven pre-create failure through the asynchronous launcher and remember the same name", async () => {
  let launches = 0;
  const launch = createH2aRunLauncher(req => {
    launches++;
    return executeH2aRunWithAsyncSpawn(req, () => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      setImmediate(() => {
        child.stdout.end(JSON.stringify(capabilityFailure));
        child.stderr.end("Launch refused before creation");
        child.emit("close", 1);
      });
      return child;
    });
  });
  assert.deepEqual(await launch(request), capabilityFailure);
  const conflict = await launch({ ...request, prompt: "a different brief must never launch" });
  assert.equal(conflict.code, "launch_arguments_conflict");
  assert.match(conflict.error, /launch worker/);
  assert.deepEqual(await launch(request), capabilityFailure);
  assert.equal(launches, 1);
});

test("should accept the typed pre-create refusal through the synchronous CLI bridge", () => {
  assert.deepEqual(executeH2aRunWithSpawn(request, () => ({
    status: 1, stdout: JSON.stringify(capabilityFailure), stderr: "Launch refused before creation",
  })), capabilityFailure);
});

test("should recover a started lane from its owned receipt when the runtime reports failure", async t => {
  const workspace = mkdtempSync(join(tmpdir(), "mcp-run-receipt-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const directory = join(workspace, ".h2a", "runs", request.name);
  mkdirSync(directory, { recursive: true });
  let executions = 0;
  const launch = createH2aRunLauncher(req => executeH2aRunWithAsyncSpawn(req, (_command, _args, options) => {
    executions++;
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    setImmediate(() => {
      writeFileSync(join(directory, "launch.json"), JSON.stringify({ state: "started", token: options.env.H2A_RUN_LAUNCH_TOKEN }));
      child.stderr.end("mutation_lock_unavailable");
      child.emit("close", 1);
    });
    return child;
  }));
  const args = { ...request, workspace };
  const first = await launch(args);
  assert.equal(first.state, "started");
  assert.equal(first.launchId, request.name);
  assert.equal(first.workspace, workspace);
  assert.equal(first.error, undefined);
  assert.deepEqual(await launch(args), first);
  assert.equal(executions, 1);
});

test("should preserve a pane sidecar failure and the rollback outcome after spawning the launcher", async () => {
  for (const stopped of [true, false]) {
    const failure = { kind: "h2a.run.failure", version: 1, launchId: request.name,
      code: "launch-sidecar-unready", state: stopped ? "stopped" : "unknown", stopped,
      error: "required h2a sidecar did not become ready", retrySafe: false, prompt: { delivered: false } };
    let spawned;
    const result = await executeH2aRunWithAsyncSpawn({ ...request, profile: "muse",
      launchAuthority: { token: "fixture-token", onSpawn: identity => { spawned = identity; } },
    }, () => {
      const child = Object.assign(new EventEmitter(), { pid: process.pid,
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      setImmediate(() => {
        child.stdout.end(JSON.stringify(failure));
        child.stderr.end("fixture central timed out; required sidecar did not become ready");
        child.emit("close", 1);
      });
      return child;
    });
    assert.equal(spawned?.pid, process.pid);
    assert.deepEqual(result, failure);
  }
});

test("should carry a spontaneous agent death and an unverified pid as their own codes", async () => {
  for (const [code, delivered, extra] of [
    ["launch-agent-exited", false, { step: "agent-exited" }],
    ["launch-pid-unverified", false, {}],
    ["launch-pid-unverified", true, {}],
  ]) {
    for (const stopped of [true, false]) {
      const failure = { kind: "h2a.run.failure", version: 1, launchId: request.name, code,
        state: stopped ? "stopped" : "unknown", stopped, ...extra,
        error: "fixture rollback", retrySafe: false, prompt: { delivered } };
      let spawned;
      const result = await executeH2aRunWithAsyncSpawn({ ...request, profile: "muse",
        launchAuthority: { token: "fixture-token", onSpawn: identity => { spawned = identity; } },
      }, () => {
        const child = Object.assign(new EventEmitter(), { pid: process.pid,
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        setImmediate(() => {
          child.stdout.end(JSON.stringify(failure));
          child.stderr.end("fixture rollback");
          child.emit("close", 1);
        });
        return child;
      });
      // The MCP caller sees the agent's death as its own typed outcome, never as
      // a generic bookkeeping warning over a killed agent.
      assert.equal(spawned?.pid, process.pid);
      assert.deepEqual(result, failure);
    }
  }
});

test("should preserve the distinction between an agent exit and a failed started receipt", () => {
  for (const failure of [
    { state: "exited", prompt: { delivered: false }, exit: { captured: false, output: "" } },
    { state: "stopped", code: "launch-receipt-failed", prompt: { delivered: true } },
  ]) {
    const payload = { kind: "h2a.run.failure", version: 1, launchId: request.name,
      stopped: true, error: "fixture failure", retrySafe: false, ...failure };
    assert.deepEqual(executeH2aRunWithSpawn(request, () => ({ status: 1, stdout: JSON.stringify(payload) })), payload);
    assert.throws(() => executeH2aRunWithSpawn(request, () => ({ status: 1,
      stdout: JSON.stringify({ ...payload, launchId: "different-launch" }) })), /h2a run failed/);
  }
});

test("should preserve certified fleet admission refusals and reject any post-create certificate", () => {
  for (const diagnostic of [
    { code: "native-name-collision", id: "h2a-worker.h2a", socketPath: "/private/native-terminal.sock" },
    { code: "native-inventory-unknown", hosts: [{ socketPath: "/private/native-terminal.sock", reason: "ECONNREFUSED" }] },
  ]) {
    const failure = { kind: "h2a.run.failure", version: 1, launchId: request.name, state: "not-started",
      phase: "admission", creationAttempted: false, retrySafe: true, ...diagnostic };
    const execute = stderr => executeH2aRunWithSpawn(request, () => ({ status: 1, stdout: JSON.stringify(failure), stderr }));
    assert.deepEqual(execute("Launch refused before creation"), failure);
    const launch = createH2aRunLauncher(() => execute('[h2a] h2a.run.phase/v1 {"launchId":"worker","phase":"creation-attempted"}\n'));
    const uncertain = launch(request);
    assert.equal(uncertain.state, "unknown");
    assert.equal(uncertain.retrySafe, false);
  }
});

test("should not reclassify a timed-out runtime from an unfinished failure payload", () => {
  const result = executeH2aRunWithSpawn(request, () => ({
    status: null, stdout: JSON.stringify(capabilityFailure),
    stderr: '[h2a] h2a.run.phase/v1 {"launchId":"worker","phase":"creation-attempted"}\n',
    error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
  }));
  assert.equal(result.state, "unknown");
  assert.equal(result.retrySafe, false);
});

test("should retain unknown for unproved, malformed, cross-name or post-create capability failures", async () => {
  const variants = [
    { ...capabilityFailure, version: 2 },
    { ...capabilityFailure, state: "unknown" },
    { ...capabilityFailure, launchId: "other" },
    { ...capabilityFailure, code: "other" },
    { ...capabilityFailure, phase: "creation" },
    { ...capabilityFailure, creationAttempted: true },
    { ...capabilityFailure, retrySafe: false },
    { ...capabilityFailure, missingCapabilities: [] },
    { ...capabilityFailure, host: undefined },
    { ...capabilityFailure, host: { ...capabilityFailure.host, hostPid: 0 } },
    { ...capabilityFailure, host: { ...capabilityFailure.host, generation: "" } },
    { ...capabilityFailure, host: { ...capabilityFailure.host, socketPath: "relative" } },
    { ...capabilityFailure, recovery: { ...capabilityFailure.recovery, automaticRetry: true } },
    { ...capabilityFailure, prompt: { delivered: true } },
  ];
  for (const failure of variants) {
    const launch = createH2aRunLauncher(req => executeH2aRunWithSpawn(req, () => ({
      status: 1, stdout: JSON.stringify(failure), stderr: "unproved refusal",
    })));
    const result = await launch(request);
    assert.equal(result.state, "unknown", JSON.stringify(failure));
    assert.equal(result.retrySafe, false);
  }
  for (const stdout of ["", "not JSON", JSON.stringify(capabilityFailure)]) {
    const launch = createH2aRunLauncher(req => executeH2aRunWithSpawn(req, () => ({
      status: 1, stdout, stderr: '[h2a] h2a.run.phase/v1 {"launchId":"worker","phase":"creation-attempted"}\n' +
        "native host cannot reserve launch ownership; restart the host before launching",
    })));
    const result = await launch(request);
    assert.equal(result.state, "unknown");
    assert.equal(result.retrySafe, false);
  }
});

test("should expose the typed refusal unchanged through MCP tools/call", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mcp-launch-refusal-"));
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let output = "", launches = 0;
  stdout.on("data", chunk => { output += chunk; });
  try {
    const done = runMcpStdio({ root: directory, workspaceRoot: request.workspace, stdin, stdout, stderr,
      runExecutor: req => {
        launches++;
        return executeH2aRunWithSpawn(req, () => ({ status: 1, stdout: JSON.stringify(capabilityFailure), stderr: "Launch refused before creation" }));
      } });
    for (const id of [1, 2]) stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
      params: { name: "h2a_run", arguments: request } }) + "\n");
    stdin.end();
    await done;
    const responses = output.trim().split("\n").map(line => JSON.parse(line));
    assert.equal(responses.length, 2);
    for (const response of responses) assert.deepEqual(JSON.parse(response.result.content[0].text), capabilityFailure);
    assert.equal(launches, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("should report unconfirmed host and provider rollback as unknown on both MCP transports", async t => {
  const root = mkdtempSync(join(tmpdir(), "mcp-launch-rollback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runExecutor = req => {
    const hostModal = req.name.startsWith("host-modal");
    const failure = { kind: "h2a.run.failure", version: 1, launchId: req.name,
      code: hostModal ? "cli-auth-required" : "quota", state: hostModal ? "host-modal" : "provider-blocked",
      stopped: req.name.endsWith("-stopped"), error: "fixture rollback", retrySafe: false,
      prompt: { delivered: !hostModal } };
    return executeH2aRunWithSpawn(req, () => ({ status: 1, stdout: JSON.stringify(failure), stderr: "" }));
  };
  const options = { root, workspaceRoot: root, runExecutor };
  const protocol = createCentralProtocolServer(createMcpServer(options), { call: fn => fn() });
  const client = new Client({ name: "run-rollback-test", version: "1" });
  t.after(async () => { await client.close(); await protocol.close(); });
  const [central, peer] = InMemoryTransport.createLinkedPair();
  await Promise.all([protocol.connect(central), client.connect(peer)]);

  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let output = "";
  stdout.on("data", chunk => { output += chunk; });
  const done = runMcpStdio({ ...options, stdin, stdout, stderr });
  const calls = ["host-modal", "provider-blocked"].flatMap(state => [false, true].map(stopped => ({
    state, stopped, params: { name: "h2a_run", arguments: { ...request, workspace: root,
      name: `${state}-${stopped ? "stopped" : "unconfirmed"}` } },
  })));
  for (const [id, { params }] of calls.entries()) {
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params }) + "\n");
  }
  stdin.end();
  await done;
  const responses = output.trim().split("\n").map(line => JSON.parse(line));
  for (const [id, { params, state, stopped }] of calls.entries()) {
    for (const response of [responses.find(reply => reply.id === id).result, await client.callTool(params)]) {
      assert.equal(response.isError, stopped);
      const result = JSON.parse(response.content[0].text);
      assert.equal(result.state, stopped ? state : "unknown");
      assert.equal(result.launchId, params.arguments.name);
      assert.equal(result.stopped, stopped);
      assert.equal(result.retrySafe, false);
      assert.equal(result.error, "fixture rollback");
      if (!stopped) {
        assert.equal(result.launchName, params.arguments.name);
        assert.equal(result.workspace, root);
      }
    }
  }
});

test("should keep the event loop responsive while the runtime runs", async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  let ticked = false;
  const pending = executeH2aRunWithAsyncSpawn(request, () => child);
  await new Promise(resolve => setTimeout(() => { ticked = true; resolve(); }, 10));
  assert.equal(ticked, true);
  child.stderr.end("runtime refused FAKE-SECRET-TOKEN-873 FAKE-BRIEF-TEXT-873\n");
  child.emit("close", 1);
  // A nonzero interactive exit before any receipt takes the common terminal
  // receipt: structured facts only, raw launcher stderr never reaches callers.
  const outcome = await pending;
  assert.equal(outcome.state, "failed");
  assert.equal(outcome.error, "h2a_run: interactive launch failed");
  assert.deepEqual(outcome.reason, { process: "launcher", code: "runtime-exit" });
  assert.deepEqual(outcome.launcherExit, { exitCode: 1 });
  assert.equal(outcome.retrySafe, false);
  assert.ok(!JSON.stringify(outcome).includes("FAKE-SECRET-TOKEN-873"));
  assert.ok(!JSON.stringify(outcome).includes("FAKE-BRIEF-TEXT-873"));
});

test("MCP name-only polls report the stopped interactive launch and omitted options give a named conflict", async t => {
  const root = mkdtempSync(join(tmpdir(), "mcp-run-poll-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reason = { process: "launcher", code: "launcher-disconnected" };
  const secret = "FAKE-SECRET-TOKEN-873", brief = "FAKE-BRIEF-TEXT-873";
  let launches = 0;
  const protocol = createCentralProtocolServer(createMcpServer({ root, workspaceRoot: root, runExecutor: req => {
    launches++;
    return executeH2aRunWithAsyncSpawn(req, (_command, _args, options) => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
      const directory = join(root, ".h2a", "runs", req.name);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "launch.json"), JSON.stringify({ state: "stopped", retrySafe: false,
        token: options.env.H2A_RUN_LAUNCH_TOKEN, reason: { ...reason, detail: secret, output: brief },
        nativeExits: [{ process: "worker", exitCode: 17, output: `${secret} ${brief}` }] }));
      setImmediate(() => {
        child.stderr.end(`worker never produced a process ${secret} ${brief}\n`);
        child.emit("close", null, "SIGTERM");
      });
      return child;
    });
  }}), { call: fn => fn() });
  const client = new Client({ name: "run-poll-test", version: "1" });
  t.after(async () => { await client.close(); await protocol.close(); });
  const [central, peer] = InMemoryTransport.createLinkedPair();
  await Promise.all([protocol.connect(central), client.connect(peer)]);
  const call = async args => JSON.parse((await client.callTool({ name: "h2a_run", arguments: args })).content[0].text);
  const args = { ...request, workspace: root };
  const launched = await call({ ...args, model: "gpt-6.2-sol", effort: "xhigh" });
  const conflict = await call({ ...args, prompt: "status placeholder" });
  assert.equal(conflict.code, "launch_arguments_conflict", JSON.stringify(conflict));
  assert.match(conflict.error, /changed: effort, model, prompt/);
  assert.equal(launched.state, "stopped");
  assert.deepEqual(launched.reason, reason);
  assert.deepEqual(launched.launcherExit, { signal: "SIGTERM" });
  assert.deepEqual(launched.nativeExits, [{ process: "worker", exitCode: 17 }]);
  // No raw capture crosses to the MCP caller or a later status poll.
  assert.ok(!JSON.stringify(launched).includes(secret));
  assert.ok(!JSON.stringify(launched).includes(brief));
  assert.deepEqual(await call({ name: args.name }), launched);
  assert.equal(launches, 1);
});

test("an interactive launcher that never closes has a bounded failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const workspace = mkdtempSync(join(tmpdir(), "mcp-run-timeout-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const signals = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: signal => signals.push(signal) });
  let outcome;
  void executeH2aRunWithAsyncSpawn({ ...request, workspace }, () => child, 10).then(result => { outcome = result; });
  for (const ms of [10, 5_000, 1_000]) t.mock.timers.tick(ms);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(outcome?.state, "failed");
  assert.equal(outcome.error, "h2a_run: runtime timed out during launch");
  assert.deepEqual(outcome.reason, { process: "launcher", code: "runtime-timeout" });
  assert.equal(outcome.retrySafe, false);
});

test("an interactive same-name status leaves launching when bookkeeping never resolves", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const launch = createH2aRunLauncher(() => ({ state: "started" }), 1, () => new Promise(() => {}));
  const pending = launch(request);
  t.mock.timers.tick(1);
  assert.equal((await pending).state, "launching");
  t.mock.timers.tick(310_000);
  // The executor proved the start; only its bookkeeping stalled, so the
  // deadline answers "started" with a warning, never a false failure.
  const atDeadline = launch(request);
  assert.equal(atDeadline.state, "started");
  assert.equal(atDeadline.bookkeepingWarning.code, "launch_bookkeeping_stalled");
  assert.equal(launch(request).state, "started");
});

test("a timed-out interactive launcher can still prove a start with its receipt", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const workspace = mkdtempSync(join(tmpdir(), "mcp-run-started-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const directory = join(workspace, ".h2a", "runs", request.name);
  mkdirSync(directory, { recursive: true });
  const pending = executeH2aRunWithAsyncSpawn({ ...request, workspace }, (_command, _args, options) => {
    writeFileSync(join(directory, "launch.json"), JSON.stringify({ state: "started", token: options.env.H2A_RUN_LAUNCH_TOKEN }));
    return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {} });
  }, 10);
  for (const ms of [10, 5_000, 1_000]) t.mock.timers.tick(ms);
  assert.equal((await pending).state, "started");
});

test("a late interactive success after the deadline replaces the unproven outcome", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let finish;
  const launch = createH2aRunLauncher(() => new Promise(resolve => { finish = () => resolve({ state: "started" }); }), 1);
  const pending = launch(request);
  t.mock.timers.tick(1);
  assert.equal((await pending).state, "launching");
  t.mock.timers.tick(310_000);
  const unproven = launch(request);
  assert.equal(unproven.state, "unknown");
  assert.equal(unproven.reason.code, "launch-deadline-unproven");
  assert.equal(unproven.retrySafe, false);
  assert.match(unproven.check, /h2a_workspace_lanes/);
  finish();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(launch(request).state, "started");
});

test("a permanently stalled interactive launch stays unproven, never a proven failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const launch = createH2aRunLauncher(() => new Promise(() => {}), 1);
  const pending = launch(request);
  t.mock.timers.tick(1);
  assert.equal((await pending).state, "launching");
  t.mock.timers.tick(310_000);
  const unproven = launch(request);
  assert.equal(unproven.state, "unknown");
  assert.equal(unproven.reason.code, "launch-deadline-unproven");
  assert.equal(launch(request).state, "unknown");
});

test("a receipt-proven start at the deadline is fenced against a late failure", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const workspace = mkdtempSync(join(tmpdir(), "mcp-run-fence-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  let finish;
  const authority = { token: "tok-873", launchId: request.name, onSpawn() {} };
  const launch = createH2aRunLauncher(() => new Promise(resolve => { finish = () => resolve({ state: "failed", error: "late failure" }); }), 1);
  const pending = launch({ ...request, workspace, launchAuthority: authority });
  const directory = join(workspace, ".h2a", "runs", request.name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "launch.json"), JSON.stringify({ state: "started", token: "tok-873" }));
  t.mock.timers.tick(1);
  assert.equal((await pending).state, "launching");
  t.mock.timers.tick(310_000);
  const atDeadline = launch({ ...request, workspace, launchAuthority: authority });
  assert.equal(atDeadline.state, "started");
  assert.equal(atDeadline.bookkeepingWarning.code, "launch_bookkeeping_stalled");
  finish();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(launch({ ...request, workspace, launchAuthority: authority }).state, "started");
});

test("healthy slow interactive launches just under each profile deadline start once, unharmed", async t => {
  const budgets = { claude: 180_000, codex: 270_000, muse: 270_000, agy: 240_000, vibe: 180_000 };
  for (const [profile, budget] of Object.entries(budgets)) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    let creates = 0, finish;
    const slow = { ...request, profile, name: `slow-${profile}` };
    const launch = createH2aRunLauncher(() => { creates++; return new Promise(resolve => { finish = () => resolve({ state: "started" }); }); }, 1);
    const pending = launch(slow);
    t.mock.timers.tick(1);
    assert.equal((await pending).state, "launching", profile);
    t.mock.timers.tick(budget + 39_000);
    finish();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal(launch(slow).state, "started", profile);
    assert.equal(creates, 1, profile);
    t.mock.timers.reset();
  }
});

test("an interactive runtime closing just under its budget is never terminated", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const workspace = mkdtempSync(join(tmpdir(), "mcp-run-boundary-"));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const signals = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: signal => signals.push(signal) });
  const pending = executeH2aRunWithAsyncSpawn({ ...request, workspace }, () => child, 1_000);
  t.mock.timers.tick(999);
  child.stderr.end("refused at the boundary\n");
  child.emit("close", 1);
  const outcome = await pending;
  assert.deepEqual(signals, []);
  assert.equal(outcome.state, "failed");
  assert.equal(outcome.reason.code, "runtime-exit");
});

test("should return launching within the response budget and deliver once after a caller disconnects", async () => {
  let creates = 0, deliveries = 0, finish;
  const launch = createH2aRunLauncher(() => {
    creates++;
    return new Promise(resolve => { finish = () => { deliveries++; resolve({ ok: true, state: "started" }); }; });
  }, 20);
  const firstCaller = launch(request);
  // The original operation survives disconnect; changed parameters conflict.
  const conflict = await launch({ ...request, prompt: "must never be delivered" });
  assert.equal(conflict.state, "not-started");
  assert.match(conflict.error, /launch_arguments_conflict/);
  const current = await launch(request);
  assert.deepEqual(current, { state: "launching", launchId: "worker", retrySafe: false });
  assert.deepEqual(await firstCaller, current);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await launch(request), { ok: true, state: "started" });
  assert.equal(creates, 1);
  assert.equal(deliveries, 1);
});

test("should cap the production MCP wait at 49 seconds while keeping the launch alive", async context => {
  context.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let finish, response;
  const launch = createH2aRunLauncher(() => new Promise(resolve => { finish = resolve; }));
  const pending = launch(request).then(value => { response = value; return value; });
  context.mock.timers.tick(48_999);
  await Promise.resolve();
  assert.equal(response, undefined);
  context.mock.timers.tick(1);
  assert.deepEqual(await pending, { state: "launching", launchId: "worker", retrySafe: false });
  finish({ state: "started" });
  await Promise.resolve();
  assert.deepEqual(launch(request), { state: "started" });
});

test("should finish one runtime and one brief after MCP client cancellation and transport close", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mcp-launch-disconnect-"));
  const witness = join(directory, "brief.json");
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  let output = "", creates = 0, completion;
  stdout.on("data", chunk => { output += chunk; });
  const result = { kind: "h2a.run.result", version: 1, apiVersion: "h2a.run/v1", runtimeVersion: "0.97.11", ok: true, state: "started",
    session: { id: request.name, tmuxSession: `h2a-${request.name}`, host: "native", profile: request.profile, workspace: request.workspace,
      mode: "interactive", background: true, gateway: "direct", h2aSidecar: true, pid: 4242 }, attach: { command: "h2a", args: ["attach", request.name] } };
  try {
    const done = runMcpStdio({ root: directory, workspaceRoot: request.workspace, stdin, stdout, stderr,
      runExecutor: req => {
        creates++;
        completion = executeH2aRunWithAsyncSpawn(req, () => spawn(process.execPath, ["--input-type=module", "-e",
          `import{writeFileSync}from'node:fs';let brief='';for await(const chunk of process.stdin)brief+=chunk;setTimeout(()=>{writeFileSync(${JSON.stringify(witness)},JSON.stringify([brief]));console.log(${JSON.stringify(JSON.stringify(result))});},150);`
        ], { stdio: ["pipe", "pipe", "pipe"] }));
        return completion;
      } });
    const call = id => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "h2a_run", arguments: request } }) + "\n";
    stdin.write(call(1));
    stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }) + "\n");
    stdin.write(call(2));
    stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize" }) + "\n");
    await new Promise(resolve => setTimeout(resolve, 30));
    const responses = output.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    assert.equal(responses.find(response => response.id === 2).result.content[0].text,
      JSON.stringify({ state: "launching", launchId: "worker", retrySafe: false }));
    assert.ok(responses.some(response => response.id === 3), "MCP stays responsive while launch is pending");
    stdin.end();
    await done;
    stdout.destroy();
    assert.equal((await completion).state, "started");
    assert.equal(creates, 1);
    assert.deepEqual(JSON.parse(readFileSync(witness, "utf8")), [request.prompt]);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("ensureH2aRunEnvPath appends the installed prefix bin dir when PATH lacks h2a and preserves existing h2a on PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-run-path-"));
  try {
    const prefix = join(dir, ".npm-global");
    const binDir = join(prefix, "bin");
    const distDir = join(prefix, "lib", "node_modules", "@sentropic", "h2a", "dist");
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    mkdirSync(distDir, { recursive: true, mode: 0o755 });
    const binJs = join(distDir, "bin.js");
    writeFileSync(binJs, "#!/usr/bin/env node\n", { mode: 0o755 });
    chmodSync(binJs, 0o755);
    symlinkSync(binJs, join(binDir, "h2a"));

    const enriched = ensureH2aRunEnvPath({ PATH: "/usr/bin:/bin" }, binJs);
    const enrichedParts = enriched.PATH.split(delimiter);
    assert.deepEqual(enrichedParts.slice(0, 3), ["/usr/bin", "/bin", binDir]);
    assert.ok(
      enrichedParts.length === 3 ||
        (enrichedParts.length === 4 && enrichedParts[3] === dirname(process.execPath)),
      `unexpected PATH segments: ${JSON.stringify(enrichedParts)}`,
    );

    const overrideDir = join(dir, "custom-bin");
    mkdirSync(overrideDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(overrideDir, "h2a"), "#!/bin/sh\n", { mode: 0o755 });
    const unchanged = ensureH2aRunEnvPath({ PATH: `${overrideDir}:/usr/bin:/bin` }, binJs);
    assert.equal(unchanged.PATH, `${overrideDir}:/usr/bin:/bin`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handover reports a blocked tool and cancels only the wait over its own budget", async t => {
  let now = 0;
  const calls = new CentralCallDrain(() => now);
  const stuckEntered = Promise.withResolvers();
  const firstEntered = Promise.withResolvers();
  const progressingEntered = Promise.withResolvers();
  const firstStep = Promise.withResolvers();
  const secondStep = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const recorded = [];
  const participant = Object.create(AttachmentParticipant.prototype);
  Object.assign(participant, {
    manager: { registry: {} },
    token: { attachmentId: "attachment" },
    beginAsync: async () => ({ kind: "call", attachmentId: "attachment" }),
    finishAsync: async (_op, result, unknown) => recorded.push({ result, unknown })
  });
  const protocol = createCentralProtocolServer({
    sessions: { list: () => [] },
    frameBudget: { maxBytes: 4096 },
    async callTool(name, _args, context) {
      if (name === "stuck") {
        return context.waitFor("io", 100, async signal => {
          stuckEntered.resolve(signal);
          await stopped.promise;
          signal.throwIfAborted();
        });
      }
      await context.waitFor("io", 100, () => { firstEntered.resolve(); return firstStep.promise; });
      return context.waitFor("io", 100, () => { progressingEntered.resolve(); return secondStep.promise; });
    }
  }, participant, undefined, calls);
  const client = new Client({ name: "drain-test", version: "1" });
  t.after(async () => { await client.close(); await protocol.close(); });
  const [central, peer] = InMemoryTransport.createLinkedPair();
  await Promise.all([protocol.connect(central), client.connect(peer)]);

  const stuck = client.callTool({ name: "stuck" });
  const progressing = client.callTool({ name: "progressing" });
  const signal = await stuckEntered.promise;
  await firstEntered.promise;
  now = 90;
  firstStep.resolve();
  await progressingEntered.promise;
  assert.deepEqual(calls.blockers().map(({ tool, attachmentId, wait, startedAt }) =>
    [tool, attachmentId, wait, Number.isFinite(startedAt)]),
  [["stuck", "attachment", "io", true], ["progressing", "attachment", "io", true]]);

  now = 101;
  assert.equal(calls.cancelExpired(), 1);
  assert.equal(signal.aborted, true);
  assert.equal(calls.cancelExpired(), 0);
  assert.deepEqual(calls.blockers().map(({ tool, wait }) => [tool, wait]), [["stuck", "io"], ["progressing", "io"]]);
  assert.deepEqual(recorded, []);
  stopped.resolve();
  const result = await stuck;
  assert.equal(result.isError, true);
  assert.deepEqual(recorded, [{ result: { state: "unknown", reason: "handover_call_cancelled" }, unknown: false }]);
  assert.deepEqual(JSON.parse(result.content[0].text), { error: "handover_call_cancelled", retrySafe: true });
  assert.deepEqual(calls.blockers().map(call => call.tool), ["progressing"]);
  secondStep.resolve({ ok: true });
  assert.equal((await progressing).isError, false);
  assert.deepEqual(calls.blockers(), []);
});

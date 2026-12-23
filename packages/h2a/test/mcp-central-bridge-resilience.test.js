import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../dist/index.js";
import { cmdRegistryBridge } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/cli-registry";
import { defaultPluginBridgeLockPath, provisionBridgeLock } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";
import { registryPackageManifest } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/manifest";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { centralOperator } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator";
import { trackRegistryPackageManifest } from "@sentropic/track/registry/manifest";

const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));
const IDENTITY_WORKER = fileURLToPath(new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/identity/worker.js", import.meta.url));
const SHIM_SCRIPT = fileURLToPath(new URL("../scripts/h2a-bridge-shim.mjs", import.meta.url));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createManualClock(startMs = Date.now()) {
  let currentMs = startMs;
  let nextId = 1;
  const intervals = new Map();
  return {
    now: () => currentMs,
    setInterval(fn, ms) {
      const period = Math.max(1, Number(ms) || 1);
      const id = nextId++;
      intervals.set(id, { fn, period, nextAt: currentMs + period });
      return { id, unref() {} };
    },
    clearInterval(handle) {
      if (handle && typeof handle === "object" && "id" in handle) {
        intervals.delete(handle.id);
      }
    },
    async advance(deltaMs) {
      const target = currentMs + deltaMs;
      while (true) {
        let earliest = null;
        for (const entry of intervals.values()) {
          if (entry.nextAt <= target && (!earliest || entry.nextAt < earliest.nextAt)) {
            earliest = entry;
          }
        }
        if (!earliest) break;
        currentMs = earliest.nextAt;
        earliest.nextAt += earliest.period;
        // A sweep may wait for real lock I/O. Complete it before advancing
        // virtual time so the next tick can observe its work under CPU load.
        await earliest.fn();
        await new Promise((resolve) => setImmediate(resolve));
      }
      currentMs = target;
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
}

async function waitForCentralStatus(
  runtimeBase,
  predicate,
  { timeoutMs = 20_000, pollMs = 50, describe = "central status", assertAlive } = {}
) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    assertAlive?.();
    last = await centralOperator("status", { runtimeBase });
    if (predicate(last)) return last;
    await delay(pollMs);
  }
  assertAlive?.();
  throw new Error(`timeout waiting for ${describe} (last=${JSON.stringify(last)})`);
}

async function advanceClockUntilClosed(
  clock,
  closedPromise,
  runtimeBase,
  { stepMs = 500, maxVirtualMs = 16_000, realTimeoutMs = 15_000 } = {}
) {
  let isClosed = false;
  closedPromise.then(() => { isClosed = true; });
  const deadline = Date.now() + realTimeoutMs;
  let advanced = 0;
  while (!isClosed && advanced < maxVirtualMs && Date.now() < deadline) {
    await clock.advance(stepMs);
    advanced += stepMs;
    if (isClosed) return;
    await Promise.race([closedPromise, delay(25)]);
  }
  if (!isClosed) {
    const remainingMs = Math.min(5_000, Math.max(0, deadline - Date.now()));
    await Promise.race([
      closedPromise,
      delay(remainingMs).then(async () => {
        const status = await centralOperator("status", { runtimeBase });
        throw new Error(`central did not idle-exit after advancing ${advanced}ms virtual time (status=${JSON.stringify(status)})`);
      })
    ]);
  }
}

function streams() {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write(text) { stdout += text; } },
    stderr: { write(text) { stderr += text; } },
    text: () => ({ stdout, stderr })
  };
}

function createIsolatedEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), "h2a-bridge-resilience-"));
  chmodSync(dir, 0o700);
  const home = join(dir, "home");
  const xdgConfig = join(home, ".config");
  const xdgRuntime = join(dir, "runtime");
  const root = join(home, "h2a-workspace", ".h2a");
  const repo = join(dir, "repo");
  const prefix = join(dir, "prefix");
  const binDir = join(home, ".npm-global", "bin");
  for (const d of [home, xdgConfig, xdgRuntime, root, repo, prefix]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  }
  mkdirSync(binDir, { recursive: true, mode: 0o755 });
  chmodSync(binDir, 0o755);
  writeFileSync(
    join(binDir, "h2a"),
    `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`,
    { mode: 0o755 }
  );
  const env = {
    PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_RUNTIME_DIR: xdgRuntime,
    H2A_ROOT: root,
    H2A_MCP_CENTRAL: "1",
    TMPDIR: tmpdir(),
    TMP: tmpdir(),
    TEMP: tmpdir()
  };
  const workers = new Set();
  const waitForIdentityWorkers = () => Promise.all(workers);
  const spawnChild = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, "spawn", function (options) {
    const result = spawnChild.call(this, options);
    if (options.args.includes(IDENTITY_WORKER) && options.envPairs.includes(`H2A_ROOT=${root}`)) {
      const closed = new Promise(resolve => this.once("close", resolve));
      workers.add(closed);
      void closed.then(() => workers.delete(closed));
    }
    return result;
  });
  return {
    dir,
    home,
    xdgConfig,
    xdgRuntime,
    root,
    repo,
    prefix,
    binDir,
    env,
    waitForIdentityWorkers,
    async cleanup() {
      // Transport close requests cooperative cancellation. An identity
      // transaction already under its fence can write until the worker exits.
      await waitForIdentityWorkers();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

async function withProcessEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeClaudePluginCache(home, version) {
  const claudeRoot = join(home, ".claude");
  const pluginDir = join(claudeRoot, "plugins", "cache", "sentropic", "h2a", version);
  mkdirSync(join(pluginDir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(pluginDir, "scripts"), { recursive: true });
  writeFileSync(
    join(pluginDir, "scripts", "h2a-bridge-shim.mjs"),
    readFileSync(SHIM_SCRIPT, "utf8"),
    { mode: 0o755 }
  );
  const args = [
    "${CLAUDE_PLUGIN_ROOT}/scripts/h2a-bridge-shim.mjs",
    "registry-bridge", "serve", "--host", "claude", "--profile", "default",
    "--wake", "auto", "--auto-open", "--auto-upgrade"
  ];
  writeFileSync(join(pluginDir, ".claude-plugin", "plugin.json"), JSON.stringify({
    name: "h2a",
    version,
    mcpServers: "./.claude-plugin/registry.mcp.json"
  }, null, 2));
  writeFileSync(join(pluginDir, ".claude-plugin", "registry.mcp.json"), JSON.stringify({
    mcpServers: { h2a: { command: "node", args } }
  }, null, 2));
  const installedPath = join(claudeRoot, "plugins", "installed_plugins.json");
  mkdirSync(dirname(installedPath), { recursive: true });
  writeFileSync(installedPath, JSON.stringify({
    version: 2,
    plugins: { "h2a@sentropic": [{ scope: "user", installPath: pluginDir, version }] }
  }, null, 2));
  return pluginDir;
}

function writeFakeProtocol2Marker(runtimeBase, root) {
  const parent = join(runtimeBase, "h2a-mcp-central");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  chmodSync(parent, 0o700);
  writeFileSync(join(parent, "marker.json"), JSON.stringify({
    endpoint: "http://127.0.0.1:9/mcp",
    generation: "resilience-fixture-gen",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    token: "resilience-fixture-token",
    protocol: 2,
    root
  }), { mode: 0o600 });
}

function spawnBridge(iso, sessionId, extraEnv = {}, launch) {
  const child = spawn(
    process.execPath,
    launch ?? [
      SHIM_SCRIPT,
      "registry-bridge", "serve", "--host", "claude", "--profile", "default",
      "--wake", "auto", "--auto-open", "--auto-upgrade"
    ],
    {
      cwd: iso.repo,
      env: { ...iso.env, CLAUDE_CODE_SESSION_ID: sessionId, ...extraEnv },
      stdio: launch ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"]
    }
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const frames = [];
  const pending = new Map();
  const rejectPendingOnExit = () => {
    for (const [id, entry] of pending) {
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new Error(`bridge exited (${child.exitCode ?? child.signalCode}) waiting for ${entry.method}: ${stderr}`));
    }
  };
  child.once("exit", rejectPendingOnExit);
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    try {
      const frame = JSON.parse(line);
      frames.push(frame);
      if (frame && frame.id !== undefined && pending.has(frame.id)) {
        const entry = pending.get(frame.id);
        pending.delete(frame.id);
        clearTimeout(entry.timer);
        entry.resolve(frame);
      }
    } catch { /* ignore non-JSON diagnostic */ }
  });
  let nextId = 0;
  return {
    child,
    frames,
    getStderr: () => stderr,
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) })}\n`);
    },
    call(method, params, timeoutMs = 25_000) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return Promise.reject(new Error(`bridge exited (${child.exitCode ?? child.signalCode}) before ${method}: ${stderr}`));
      }
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${method} (id=${id}), exit=${child.exitCode}, stderr=${stderr}`));
        }, timeoutMs);
        timer.unref?.();
        pending.set(id, { method, resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })}\n`);
      });
    },
    async waitIdentityReady(timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      let last;
      while (Date.now() < deadline) {
        const remainingMs = Math.max(1_000, deadline - Date.now());
        const res = await this.call("tools/call", { name: "h2a_identity_status", arguments: {} }, remainingMs);
        if (!res.error) {
          last = JSON.parse(res.result.content[0].text);
          if (last.state === "identity_ready") return last;
          if (last.state === "identity_failed") {
            throw new Error(`identity_failed: ${JSON.stringify(last)}`);
          }
        }
        if (Date.now() >= deadline) break;
        await delay(100);
      }
      throw new Error(`identity never became ready (last=${JSON.stringify(last)}, stderr=${stderr})`);
    },
    async close() {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        // Close stdin first so shim-bridge exits cleanly and sends DELETE to central
        // without racing runCentralShim's 750ms SIGTERM force-exit timer.
        try { child.stdin.end(); } catch { /* ignore */ }
        const graceful = await Promise.race([
          exited.then(() => true),
          delay(5_000).then(() => false)
        ]);
        if (!graceful && child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await exited;
        }
      }
    }
  };
}

test("registry-bridge serve --auto-upgrade refreshes a verified prior-version plugin lock while tampered locks fail closed", async (t) => {
  const iso = createIsolatedEnv(t);
  try {
    const configPath = join(iso.home, ".claude.json");
    writeFileSync(configPath, JSON.stringify({ mcpServers: {} }, null, 2));
    writeClaudePluginCache(iso.home, "0.98.10");
    writeFakeProtocol2Marker(iso.xdgRuntime, iso.root);

    const h2aEntryCurrent = structuredClone(registryPackageManifest.entries[0]);
    const trackEntryCurrent = structuredClone(trackRegistryPackageManifest.entries[0]);
    const h2aEntryPrior = structuredClone(h2aEntryCurrent);
    const trackEntryPrior = structuredClone(trackEntryCurrent);
    h2aEntryPrior.publisher.packageVersion = "0.98.10";
    trackEntryPrior.publisher.packageVersion = "0.98.10";

    await withProcessEnv({
      HOME: iso.home,
      XDG_CONFIG_HOME: iso.xdgConfig,
      XDG_RUNTIME_DIR: iso.xdgRuntime,
      H2A_ROOT: iso.root,
      H2A_MCP_CENTRAL: "1",
      CLAUDE_CODE_SESSION_ID: "upgrade-lock-session",
      CLAUDE_CONFIG_DIR: undefined,
      CLAUDE_PLUGIN_ROOT: undefined
    }, async () => {
      const lockPath = defaultPluginBridgeLockPath("claude", "default");
      provisionBridgeLock({
        lockPath,
        host: "claude",
        profile: "default",
        h2aEntry: h2aEntryPrior,
        trackEntry: trackEntryPrior
      });
      const priorLockBytes = readFileSync(lockPath, "utf8");

      // Without --auto-upgrade: must refuse integrity_mismatch and leave lock untouched
      const noUpgradeIo = streams();
      const noUpgradeCode = await cmdRegistryBridge([
        "serve", "--host", "claude", "--profile", "default",
        "--wake", "auto", "--auto-open", "--runtime-base", iso.xdgRuntime
      ], noUpgradeIo, { delegateServe: async () => 0 });
      assert.equal(noUpgradeCode, 2);
      assert.match(noUpgradeIo.text().stdout, /integrity_mismatch/);
      assert.equal(readFileSync(lockPath, "utf8"), priorLockBytes, "without --auto-upgrade, prior-version lock must not be rewritten");

      // With --auto-upgrade: cryptographically verified 0.98.10 digests refresh to current version
      const upgradeIo = streams();
      let delegated = 0;
      const upgradeCode = await cmdRegistryBridge([
        "serve", "--host", "claude", "--profile", "default",
        "--wake", "auto", "--auto-open", "--auto-upgrade", "--runtime-base", iso.xdgRuntime
      ], upgradeIo, {
        delegateServe: async () => {
          delegated++;
          return 0;
        }
      });
      assert.equal(upgradeCode, 0, `expected upgrade refresh to succeed: ${upgradeIo.text().stderr}`);
      assert.equal(delegated, 1);
      assert.match(upgradeIo.text().stderr, /refreshed plugin lock .* for version upgrade \(0\.98\.10 -> /);
      assert.doesNotMatch(upgradeIo.text().stderr, /drive-consent\.full-verification/, "bridge preflight must not spin up a throwaway LocalStore");
      assert.notEqual(readFileSync(lockPath, "utf8"), priorLockBytes, "default plugin lock updated to current digests");
      assert.equal(existsSync(`${configPath}.h2a-registry.json`), false, "serve --auto-upgrade never writes receipt");

      // Tampered digest must STILL fail closed and never be overwritten
      const tampered = JSON.parse(readFileSync(lockPath, "utf8"));
      tampered.entries["sentropic.h2a"].digest = "0".repeat(64);
      const tamperedBytes = JSON.stringify(tampered, null, 2) + "\n";
      writeFileSync(lockPath, tamperedBytes, { mode: 0o600 });

      const tamperIo = streams();
      let tamperDelegated = 0;
      const tamperCode = await cmdRegistryBridge([
        "serve", "--host", "claude", "--profile", "default",
        "--wake", "auto", "--auto-open", "--auto-upgrade", "--runtime-base", iso.xdgRuntime
      ], tamperIo, {
        delegateServe: async () => {
          tamperDelegated++;
          return 0;
        }
      });
      assert.equal(tamperCode, 2, "tampered digest must fail closed");
      assert.equal(tamperDelegated, 0);
      assert.match(tamperIo.text().stdout, /integrity_mismatch/);
      assert.equal(readFileSync(lockPath, "utf8"), tamperedBytes, "tampered lock bytes must remain untouched");
    });
  } finally {
    await iso.cleanup();
  }
});

test("bridge-survives-central-down-at-startup-and-attaches-when-it-returns", async (t) => {
  const { fixture, json, descriptor } = await import("./helpers/mh-l3-network.js");
  const { bridgeCentralMcpStdio } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client");
  const { captureCentralAttachment } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context");
  for (const scenario of ["missing marker", "auto-start failure", "failed ping"]) {
    await t.test(scenario, async () => {
      const clock = createManualClock();
      const calls = [], attempts = [];
      const auto = scenario !== "missing marker";
      let published, markerPath, exit;
      const delegated = Promise.withResolvers();
      const f = await fixture(async request => {
        if (request.method === "DELETE") return new Response(null, { status: 204 });
        if (request.method === "GET") return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
        if (new URL(request.url).pathname.endsWith("/register")) return json({});
        const m = await request.json();
        if (m.method === "initialize") {
          calls.push(m.method);
          return json({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18" } }, "fixture-session");
        }
        if (m.method === "notifications/initialized") return new Response(null, { status: 202 });
        calls.push(m.params.name);
        return json({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "fixture response" }] } });
      }, () => ({}), {
        centralDown: true,
        async startBridge(options) {
          const { runtimeBase, workspaceRoot: dir } = options;
          const root = join(dir, "store");
          markerPath = join(runtimeBase, "h2a-mcp-central", "marker.json");
          published = readFileSync(markerPath);
          if (scenario !== "failed ping") rmSync(markerPath);
          const lock = join(dir, "fixture.lock.json");
          provisionBridgeLock(lock);
          const io = streams();
          await withProcessEnv({
            HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), XDG_RUNTIME_DIR: runtimeBase,
            H2A_ROOT: root, H2A_MCP_CENTRAL: "1", CLAUDE_CODE_SESSION_ID: "fixture-session",
            CLAUDE_PLUGIN_ROOT: undefined, CLAUDE_CONFIG_DIR: undefined
          }, async () => {
            exit = await cmdRegistryBridge([
              "serve", "--host", "claude", "--lock", lock, "--runtime-base", runtimeBase,
              ...(auto ? ["--auto-open"] : [])
            ], io, {
              ensureCentral: async () => {
                attempts.push(clock.now());
                throw new Error("fixture auto-start failed");
              },
              delegateServe: async (flags, registry) => {
                assert.equal(flags["runtime-base"], runtimeBase);
                const attachment = captureCentralAttachment(root, dir, flags, process.env);
                delegated.resolve();
                await bridgeCentralMcpStdio({ ...options, clock, attachment, startup: registry.startup });
                return 0;
              }
            });
            assert.equal(exit, 0, io.text().stderr);
          });
        }
      });
      try {
        await Promise.race([delegated.promise, f.running]);
        f.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
        assert.equal((await f.wait(m => m.id === 1)).result.capabilities.tools.listChanged, true);
        f.send({ method: "notifications/initialized" });
        const params = { name: "h2a_identity_status", arguments: {} };
        f.send({ id: 2, method: "tools/call", params });
        assert.deepEqual((await f.wait(m => m.id === 2)).error.data, { code: "central_unavailable", retrySafe: true });
        await clock.advance(120_000);
        assert.equal(exit, undefined);
        assert.deepEqual(calls, []);
        if (auto) {
          assert.ok(attempts.length > 4 && attempts.length < 24, JSON.stringify(attempts));
          assert.ok(attempts.every((at, i) => !i || at - attempts[i - 1] >= 1000));
        } else assert.deepEqual(attempts, []);
        await f.heal();
        if (!existsSync(markerPath)) writeFileSync(markerPath, published, { mode: 0o600 });
        // No host requests while supervision discovers and attaches to the new publication.
        for (let i = 0; i < 37 && !calls.length; i++) await clock.advance(1000);
        assert.deepEqual(calls, ["initialize"]);
        f.send({ id: 3, method: "tools/list" });
        assert.deepEqual((await f.wait(m => m.id === 3)).result.tools, descriptor.tools);
        f.send({ id: 4, method: "tools/call", params });
        const reply = await f.wait(m => m.id === 4);
        assert.equal(reply.result?.content[0].text, "fixture response", JSON.stringify(reply));
        assert.deepEqual(calls, ["initialize", params.name]);
        assert.equal(f.frames.filter(m => m.id === 1).length, 1);
      } finally { await f.close(); }
      assert.equal(exit, 0);
    });
  }
});

test("registry-bridge serve --auto-open auto-starts an absent central while still refusing an operator-paused central", async (t) => {
  const iso = createIsolatedEnv(t);
  try {
    await withProcessEnv({
      HOME: iso.home,
      XDG_CONFIG_HOME: iso.xdgConfig,
      XDG_RUNTIME_DIR: iso.xdgRuntime,
      H2A_ROOT: iso.root,
      H2A_MCP_CENTRAL: "1",
      CLAUDE_CODE_SESSION_ID: "autostart-session",
      CLAUDE_CONFIG_DIR: undefined,
      CLAUDE_PLUGIN_ROOT: undefined
    }, async () => {
      const lockPath = defaultPluginBridgeLockPath("claude", "default");
      provisionBridgeLock({ lockPath, host: "claude", profile: "default" });

      // Absent marker + --auto-open: the shim can start the central after local initialization
      let ensured = 0;
      let delegated = 0;
      const io = streams();
      const code = await cmdRegistryBridge([
        "serve", "--host", "claude", "--profile", "default",
        "--wake", "auto", "--auto-open", "--auto-upgrade",
        "--runtime-base", iso.xdgRuntime
      ], io, {
        ensureCentral: async (paths) => {
          ensured++;
          writeFakeProtocol2Marker(paths.runtimeBase ?? iso.xdgRuntime, iso.root);
        },
        delegateServe: async (_, registry) => {
          delegated++;
          await registry.startup();
          return 0;
        }
      });
      assert.equal(code, 0, `expected auto-start admission to succeed: ${io.text().stderr}`);
      assert.equal(ensured, 1, "ensureCentral called once on missing marker");
      assert.equal(delegated, 1, "bridge delegated after central became ready");

      // Operator-paused central: must NOT auto-start and must refuse with central_unavailable
      const pausedBase = join(iso.dir, "paused-runtime");
      mkdirSync(pausedBase, { recursive: true, mode: 0o700 });
      chmodSync(pausedBase, 0o700);
      const stopIo = streams();
      assert.equal(await runCli(["central", "stop", "--runtime-base", pausedBase], stopIo, {}), 0, stopIo.text().stderr);

      let pausedEnsured = 0;
      const pausedIo = streams();
      const pausedCode = await cmdRegistryBridge([
        "serve", "--host", "claude", "--profile", "default",
        "--wake", "auto", "--auto-open", "--auto-upgrade",
        "--runtime-base", pausedBase
      ], pausedIo, {
        ensureCentral: async () => { pausedEnsured++; },
        delegateServe: async () => 0
      });
      assert.equal(pausedCode, 2, "operator-paused central must refuse");
      assert.equal(pausedEnsured, 0, "must never auto-start an operator-paused central");
      assert.match(pausedIo.text().stderr, /operator-stop\.json/);
    });
  } finally {
    await iso.cleanup();
  }
});

// The RPCs and status polls have phase-specific watchdogs. An aggregate
// deadline can cancel the test while a cooperatively cancelled writer is
// still draining, even when the bridge met every protocol assertion.
test("connected registry-bridge keeps central alive past idleTimeoutMs even while host is idle", async (t) => {
  const iso = createIsolatedEnv(t);
  let central;
  let bridge;
  try {
    await withProcessEnv({
      HOME: iso.home,
      XDG_CONFIG_HOME: iso.xdgConfig,
      XDG_RUNTIME_DIR: iso.xdgRuntime
    }, async () => {
      provisionBridgeLock({ lockPath: defaultPluginBridgeLockPath("claude", "default"), host: "claude", profile: "default" });
    });

    const clock = createManualClock();
    central = await startCentralMcpServer({
      root: iso.root,
      runtimeBase: iso.xdgRuntime,
      physicalPrefix: iso.prefix,
      env: iso.env,
      idleTimeoutMs: 2_500,
      sessionLeaseMs: 8_000,
      clock
    });
    assert.equal(central.kind, "started");
    let centralClosed = false;
    central.closed.then(() => { centralClosed = true; });

    bridge = spawnBridge(iso, "keepalive-session");
    const init = await bridge.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "claude-code", version: "2.1.0" }
    });
    assert.ok(init.result, `initialize failed: ${JSON.stringify(init)}`);
    bridge.notify("notifications/initialized");
    const tools = await bridge.call("tools/list", {});
    assert.ok(tools.result.tools.length > 0);

    await waitForCentralStatus(
      iso.xdgRuntime,
      (s) => s.running === true && s.attachments === 1 && s.ledgerMigrationComplete === true,
      {
        timeoutMs: 20_000,
        describe: "initial bridge attachment and central ledger migration",
        assertAlive: () => {
          assert.equal(centralClosed, false, "central closed before bridge attached");
          assert.equal(bridge.child.exitCode, null, `bridge exited unexpectedly: ${bridge.getStderr()}`);
        }
      }
    );

    // Stay completely idle for > idleTimeoutMs (2500ms) with zero tool calls
    await clock.advance(3_800);
    await Promise.race([central.closed, delay(50)]);
    assert.equal(centralClosed, false, "connected bridge must keep central alive past idleTimeoutMs");
    assert.equal(bridge.child.exitCode, null, "bridge stdio must remain open");
    assert.doesNotMatch(bridge.getStderr(), /drive-consent\.full-verification/, "bridge stderr must stay free of throwaway consent-verification spam");

    const status = await waitForCentralStatus(
      iso.xdgRuntime,
      (s) => s.running === true && s.attachments === 1,
      { timeoutMs: 15_000, describe: "central alive after idle window" }
    );
    assert.equal(status.running, true);
    assert.equal(status.attachments, 1);

    // Once the last bridge disconnects, central must idle-exit cleanly
    await bridge.close();
    bridge = undefined;
    // Let cooperative identity writes finish before advancing quiet ticks.
    await iso.waitForIdentityWorkers();
    await advanceClockUntilClosed(clock, central.closed, iso.xdgRuntime);
    assert.equal(centralClosed, true, "central should idle-exit once all bridges disconnect");
    central = undefined;
  } finally {
    await bridge?.close();
    await central?.stop();
    await iso.cleanup();
  }
});

test("connected registry-bridge transparently survives central restart on a new port and generation", { timeout: 60_000 }, async (t) => {
  const iso = createIsolatedEnv(t);
  let c1;
  let c2;
  let bridge;
  try {
    await withProcessEnv({
      HOME: iso.home,
      XDG_CONFIG_HOME: iso.xdgConfig,
      XDG_RUNTIME_DIR: iso.xdgRuntime
    }, async () => {
      provisionBridgeLock({ lockPath: defaultPluginBridgeLockPath("claude", "default"), host: "claude", profile: "default" });
    });

    const c1Clock = createManualClock();
    c1 = await startCentralMcpServer({
      root: iso.root,
      runtimeBase: iso.xdgRuntime,
      physicalPrefix: iso.prefix,
      env: iso.env,
      idleTimeoutMs: 2_500,
      sessionLeaseMs: 8_000,
      clock: c1Clock
    });
    assert.equal(c1.kind, "started");

    bridge = spawnBridge(iso, "restart-survive-session");
    const init = await bridge.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "claude-code", version: "2.1.0" }
    });
    assert.ok(init.result);
    bridge.notify("notifications/initialized");
    const before = await bridge.waitIdentityReady();

    // Stop C1 and bring up C2 on a NEW ephemeral port and NEW generation
    const c1Endpoint = c1.endpoint;
    const c1Gen = c1.generation;
    await c1.stop();
    c1 = undefined;
    assert.equal(bridge.child.exitCode, null, "bridge stdio must stay open when central stops");

    const c2Clock = createManualClock();
    c2 = await startCentralMcpServer({
      root: iso.root,
      runtimeBase: iso.xdgRuntime,
      physicalPrefix: iso.prefix,
      env: iso.env,
      idleTimeoutMs: 2_500,
      sessionLeaseMs: 8_000,
      clock: c2Clock
    });
    assert.equal(c2.kind, "started");
    assert.notEqual(c2.generation, c1Gen, "C2 must have a new generation");
    assert.notEqual(c2.endpoint, c1Endpoint, "C2 must bind a new ephemeral port");

    let c2Closed = false;
    c2.closed.then(() => { c2Closed = true; });

    // Do NOT send any host tool calls yet: supervision alone must reconnect to C2 on its new port and generation
    const reconnected = await waitForCentralStatus(
      iso.xdgRuntime,
      (s) => s.running === true && s.generation === c2.generation && s.attachments === 1,
      {
        timeoutMs: 25_000,
        describe: `bridge supervision reconnect to C2 (${c2.generation})`,
        assertAlive: () => {
          assert.equal(bridge.child.exitCode, null, `same stdio session exited during central restart: ${bridge.getStderr()}`);
          assert.equal(c2Closed, false, "C2 closed before bridge reconnected");
        }
      }
    );
    assert.equal(reconnected.attachments, 1);

    // Still with zero host tool calls, advance C2's sweep clock past idleTimeoutMs (2500ms)
    await c2Clock.advance(3_800);
    await Promise.race([c2.closed, delay(50)]);
    assert.equal(bridge.child.exitCode, null, "same stdio session must stay open across central restart");
    assert.equal(c2Closed, false, "reconnected idle bridge must keep new central C2 alive past idleTimeoutMs");

    const after = await bridge.waitIdentityReady();
    assert.equal(after.instance, before.instance, "reconnected bridge must reclaim the exact same identity");
    const status = await waitForCentralStatus(
      iso.xdgRuntime,
      (s) => s.running === true && s.generation === c2.generation && s.attachments === 1 && s.ledgerMigrationComplete === true,
      { timeoutMs: 15_000, describe: "C2 attachment and ledger migration after identity reclaim" }
    );
    assert.equal(status.running, true);
    assert.equal(status.generation, c2.generation);
    assert.equal(status.attachments, 1);

    // Prove C2's idleTimeoutMs is armed: disconnecting the reconnected bridge lets C2 idle-exit cleanly
    await bridge.close();
    bridge = undefined;
    await iso.waitForIdentityWorkers();
    await advanceClockUntilClosed(c2Clock, c2.closed, iso.xdgRuntime);
    assert.equal(c2Closed, true, "C2 should idle-exit once the reconnected bridge disconnects");
    c2 = undefined;
  } finally {
    await bridge?.close();
    await c2?.stop();
    await c1?.stop();
    await iso.cleanup();
  }
});

test("connected registry-bridge completes identity cleanly when central restarts before identity_ready landed", { timeout: 60_000 }, async (t) => {
  const iso = createIsolatedEnv(t);
  let c1;
  let c2;
  let bridge;
  try {
    await withProcessEnv({
      HOME: iso.home,
      XDG_CONFIG_HOME: iso.xdgConfig,
      XDG_RUNTIME_DIR: iso.xdgRuntime
    }, async () => {
      provisionBridgeLock({ lockPath: defaultPluginBridgeLockPath("claude", "default"), host: "claude", profile: "default" });
    });

    const c1Clock = createManualClock();
    c1 = await startCentralMcpServer({
      root: iso.root,
      runtimeBase: iso.xdgRuntime,
      physicalPrefix: iso.prefix,
      env: iso.env,
      idleTimeoutMs: 2_500,
      sessionLeaseMs: 8_000,
      clock: c1Clock
    });
    assert.equal(c1.kind, "started");

    bridge = spawnBridge(iso, "early-restart-session");
    const init = await bridge.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "claude-code", version: "2.1.0" }
    });
    assert.ok(init.result);
    bridge.notify("notifications/initialized");

    // Wait for C1 attachment, then stop C1 before identity_ready is observed by the bridge
    await waitForCentralStatus(
      iso.xdgRuntime,
      (s) => s.running === true && s.generation === c1.generation && s.attachments === 1,
      {
        timeoutMs: 20_000,
        describe: "initial C1 attachment before early restart",
        assertAlive: () => {
          assert.equal(bridge.child.exitCode, null, `bridge exited before early restart: ${bridge.getStderr()}`);
        }
      }
    );
    await c1.stop();
    c1 = undefined;
    assert.equal(bridge.child.exitCode, null, "bridge stdio must stay open on early central restart");

    const c2Clock = createManualClock();
    c2 = await startCentralMcpServer({
      root: iso.root,
      runtimeBase: iso.xdgRuntime,
      physicalPrefix: iso.prefix,
      env: iso.env,
      idleTimeoutMs: 5_000,
      sessionLeaseMs: 10_000,
      clock: c2Clock
    });
    assert.equal(c2.kind, "started");

    // Bridge must reconnect to C2 and reach identity_ready (not fail with reclaimOnly error)
    const ready = await bridge.waitIdentityReady();
    assert.equal(ready.state, "identity_ready");
    assert.equal(bridge.child.exitCode, null);
  } finally {
    await bridge?.close();
    await c2?.stop();
    await c1?.stop();
    await iso.cleanup();
  }
});

function registryFixture(t) {
  const iso = createIsolatedEnv(t);
  const lock = join(iso.dir, "fixture.lock.json");
  provisionBridgeLock(lock);
  const config = join(iso.xdgConfig, "sentropic", "h2a", "config.json");
  mkdirSync(dirname(config), { recursive: true });
  const args = ["serve", "--host", "claude", "--lock", lock, "--runtime-base", iso.xdgRuntime];
  const environment = { ...iso.env, REMOTE_CLI_CONFIG_HOME: iso.home, CLAUDE_CODE_SESSION_ID: "fixture-policy",
    CLAUDE_PLUGIN_ROOT: undefined, CLAUDE_CONFIG_DIR: undefined };
  return { ...iso, config, args, environment };
}

test("invalid policy returns one typed initialize refusal even with a live owner", async t => {
  const f = registryFixture(t);
  let server;
  try {
    await withProcessEnv(f.environment, async () => {
      const calls = [];
      const deps = { ensureCentral: async () => calls.push("launch"), delegateServe: async () => { calls.push("delegate"); return 0; } };
      for (const healthy of [true, false]) {
        if (healthy) {
          server = await startCentralMcpServer({ root: f.root, runtimeBase: f.xdgRuntime, physicalPrefix: f.prefix, env: f.env });
          assert.equal(server.kind, "started");
        }
        for (const value of ["false", null, 0, [], {}, "broken JSON", "directory"]) {
          rmSync(f.config, { force: true, recursive: true });
          if (value === "directory") mkdirSync(f.config);
          else writeFileSync(f.config, value === "broken JSON" ? "private-fixture-content" : JSON.stringify({ h2a: { central: { autoStart: value } } }));
          const io = streams();
          assert.equal(await cmdRegistryBridge(f.args, io, deps), 2);
          const { stdout, stderr } = io.text();
          const { error: { message } } = JSON.parse(stdout);
          assert.match(message, /^central_unavailable: /);
          assert.ok(message.includes(f.config));
          assert.match(message, /h2a\.central\.autoStart.*boolean/);
          assert.doesNotMatch(message, /private-fixture-content/);
          assert.equal(stdout, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }) + "\n");
          assert.equal(stderr, "h2a registry-bridge serve: " + message + "\n");
          assert.deepEqual(calls, []);
        }
        rmSync(f.config, { recursive: true });
        if (server) { await server.stop(); server = undefined; }
      }
      for (const policy of [undefined, {}, { autoStart: true }]) {
        if (policy) writeFileSync(f.config, JSON.stringify({ h2a: { central: policy } }));
        const io = streams();
        assert.equal(await cmdRegistryBridge([...f.args, "--auto-open"], io, {
          ...deps, delegateServe: async (_, registry) => {
            await assert.rejects(registry.startup());
            assert.equal(calls.pop(), "launch");
            writeFileSync(f.config, '{"h2a":{"central":{"autoStart":false}}}');
            await assert.rejects(registry.startup());
            assert.deepEqual(calls, []);
            return 0;
          }
        }), 0, io.text().stderr);
      }
      writeFileSync(f.config, '{"h2a":{"central":{"enabled":false,"autoStart":null}}}');
      const io = streams();
      assert.equal(await cmdRegistryBridge(f.args, io, deps), 2);
      assert.match(io.text().stdout, /condition 3/);
    });
  } finally { await server?.stop(); await f.cleanup(); }
});

test("attach-only registry startup keeps the veto with selected memory and reports a later pause", async t => {
  const { entry, configuration, fixture } = await import("./helpers/engram-memory-contract.js");
  const { publishState } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state");
  const f = registryFixture(t);
  const lockPath = join(f.dir, "memory.lock.json");
  provisionBridgeLock({ lockPath, memory: { entry, config: configuration } });
  writeFileSync(f.config, '{"h2a":{"central":{"autoStart":false}}}');
  try {
    const io = streams();
    let ensures = 0;
    const result = await withProcessEnv(f.environment, () => cmdRegistryBridge(
      [...f.args, "--lock", lockPath, "--auto-open", "--auto-upgrade"], io, {
        memory: fixture().memory,
        ensureCentral: async () => { ensures++; },
        delegateServe: async (flags, registry) => {
          assert.equal(registry.attachOnly, true);
          assert.ok(registry.tools.some(tool => tool.name.startsWith("engram_memory_")));
          await assert.rejects(registry.startup(), /central_unavailable/);
          const directory = join(f.xdgRuntime, "h2a-mcp-central");
          mkdirSync(directory, { mode: 0o700 });
          publishState(join(directory, "operator-stop.json"), { schemaVersion: 1, revision: 1,
            paused: true, requestedAt: Date.now(), generation: null }, "pause");
          await assert.rejects(registry.startup(), /deferred_paused/);
          const { runCentralShim } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-shim");
          const { fixture: network } = await import("./helpers/mh-l3-network.js");
          const bridge = await network(null, undefined, {
            async startBridge({ stdin, stdout }) {
              const input = t.mock.getter(process, "stdin", () => stdin);
              const output = t.mock.getter(process, "stdout", () => stdout);
              try { return await runCentralShim(flags, f.root, registry, registry.startup, registry.attachOnly); }
              finally { input.mock.restore(); output.mock.restore(); }
            }
          });
          try {
            bridge.send({ id: 1, method: "initialize" });
            assert.ok((await bridge.wait(m => m.id === 1)).result);
            bridge.send({ id: 2, method: "tools/list" });
            const pending = await bridge.wait(m => m.id === 2);
            assert.equal(pending.result, undefined, "withhold unadmitted memory tools");
            assert.equal(pending.error.message, "deferred_paused");
            assert.deepEqual(pending.error.data, { code: "central_unavailable", retrySafe: true });
          } finally { await bridge.close(); }
          return bridge.running;
        }
      }));
    assert.equal(result, 0, io.text().stderr);
    assert.equal(ensures, 0);
  } finally { await f.cleanup(); }
});

// Run the real CLI delegation and recovery callbacks in separate sessions.
// Only time is virtual. Block any client subprocess before it can own a port.
async function installBridgeClock(clock) {
  const { ChildProcess } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const read = fs.readFileSync;
  let reads = 0, launches = 0;
  fs.readFileSync = function (path, ...args) {
    if (String(path).endsWith("/sentropic/h2a/config.json")) reads++;
    return read.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  ChildProcess.prototype.spawn = () => { launches++; throw new Error("unexpected client launch"); };
  globalThis.setInterval = clock.setInterval;
  globalThis.clearInterval = clock.clearInterval;
  Date.now = clock.now;
  process.on("message", async delta => { await clock.advance(delta); process.send({ reads, launches }); });
  process.channel.unref();
}

test("three attach-only bridges wait through boot and owner loss", { timeout: 60_000 }, async t => {
  const f = registryFixture(t);
  const clients = [];
  const directory = join(f.xdgRuntime, "h2a-mcp-central");
  const markerPath = join(directory, "marker.json");
  const preload = "data:text/javascript," + encodeURIComponent("await (" + installBridgeClock + ")((" + createManualClock + ")())");
  const open = async flags => {
    const client = spawnBridge(f, "fixture-session-" + clients.length, {}, ["--import", preload, BIN, "registry-bridge", ...f.args, ...flags]);
    client.autoOpen = flags.includes("--auto-open");
    clients.push(client);
    assert.ok((await client.call("initialize", { protocolVersion: "2025-06-18" })).result);
    client.notify("notifications/initialized");
    return client;
  };
  const tick = async (client, ms) => {
    const reply = once(client.child, "message");
    client.child.send(ms);
    const [stats] = await reply;
    assert.equal(stats.launches, 0);
    return stats.reads;
  };
  const advance = ms => Promise.all(clients.map(c => tick(c, ms)));
  const status = async client => client.call("tools/call", { name: "h2a_identity_status", arguments: {} });
  const identity = async client => {
    if (client.autoOpen) return (await client.waitIdentityReady()).instance;
    const response = await status(client);
    assert.equal(JSON.parse(response.result.content[0].text).state, "identity_disabled");
    return "identity_disabled";
  };
  let supervisor;
  const serve = async () => {
    supervisor = spawn(process.execPath, [BIN, "mcp-central-serve", "--supervised", "--root", f.root, "--runtime-base", f.xdgRuntime],
      { env: f.env, cwd: f.repo, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    supervisor.stderr.on("data", chunk => { stderr += chunk; });
    return waitForCentralStatus(f.xdgRuntime, s => s.running && s.pid === supervisor.pid,
      { assertAlive: () => assert.equal(supervisor.exitCode, null, stderr) });
  };
  const stop = async () => {
    if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) {
      const exit = once(supervisor, "exit");
      supervisor.kill("SIGKILL");
      await exit;
    }
  };
  try {
    writeFileSync(f.config, '{"h2a":{"central":{"autoStart":false}}}');
    for (const flags of [[], ["--auto-open"], ["--auto-upgrade"]]) {
      const client = await open(flags);
      assert.match(client.getStderr(), /attach-only.*h2a central status --runtime-base/);
      assert.doesNotMatch(client.getStderr(), /mcp-central-serve/);
      assert.deepEqual((await status(client)).error.data, { code: "central_unavailable", retrySafe: true });
    }
    for (const count of await advance(120_000)) assert.ok(count > 5 && count < 30, "bounded config probes: " + count);
    assert.deepEqual(readdirSync(f.xdgRuntime), []);
    const first = await serve();
    await advance(37_000);
    await waitForCentralStatus(f.xdgRuntime, s => s.generation === first.generation && s.attachments === 3);
    await open(["--auto-upgrade", "--auto-open"]); // healthy first ping, no startup callback
    const identities = await Promise.all(clients.map(identity));
    await advance(6000);
    await stop();
    // A policy edit cannot grant these already-running sessions permission.
    writeFileSync(f.config, '{"h2a":{"central":{"autoStart":true}}}');
    const snapshot = () => readdirSync(directory, { recursive: true }).sort().flatMap(name => {
      const path = join(directory, name);
      return /\.json$/.test(name) && name !== "marker.json" ? [[name, readFileSync(path)]] : [];
    });
    const before = snapshot();
    await advance(5000);
    assert.deepEqual(snapshot(), before);
    const original = readFileSync(markerPath);
    const requests = [];
    const imitation = { ...JSON.parse(original), generation: randomUUID(), root: f.repo };
    const spoof = createServer((req, res) => {
      requests.push(req.method);
      res.end(JSON.stringify({ generation: imitation.generation }));
    }).listen(0, "127.0.0.1");
    await once(spoof, "listening");
    try {
      imitation.endpoint = "http://127.0.0.1:" + spoof.address().port + "/mcp";
      writeFileSync(markerPath, JSON.stringify(imitation));
      await advance(3000);
      assert.deepEqual(requests, [], "reject a new root before contacting the listener");
      imitation.root = f.root;
      writeFileSync(markerPath, JSON.stringify(imitation));
      chmodSync(markerPath, 0o644);
      await advance(3000);
      assert.deepEqual(requests, [], "reject insecure evidence");
      chmodSync(markerPath, 0o600);
      await advance(5000);
      assert.ok(requests.length > 0 && requests.every(method => method === "GET"), "a spoofed ping never admits an application POST");
    } finally { spoof.closeAllConnections(); spoof.close(); }
    rmSync(markerPath);
    await advance(16_000);
    for (const client of clients) assert.deepEqual((await status(client)).error.data, { code: "central_unavailable", retrySafe: true });
    assert.deepEqual(snapshot(), before);
    writeFileSync(markerPath, original, { mode: 0o600 });
    const next = await serve();
    assert.notEqual(next.generation, first.generation);
    await advance(3000);
    await waitForCentralStatus(f.xdgRuntime, s => s.generation === next.generation && s.attachments === clients.length);
    for (const [i, client] of clients.entries()) {
      assert.equal(await identity(client), identities[i]);
      assert.equal(client.frames.filter(m => m.id === 1).length, 1);
    }
  } finally {
    await Promise.all(clients.map(c => c.close()));
    await stop();
    await f.cleanup();
  }
});

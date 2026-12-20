import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cmdRegistryBridge } from "../dist/registry/cli-registry.js";
import { provisionBridgeLock } from "../dist/registry/bridge-lock.js";

const SHIM_SCRIPT = fileURLToPath(new URL("../scripts/h2a-bridge-shim.mjs", import.meta.url));
const BIN = fileURLToPath(new URL("../dist/bin.js", import.meta.url));

function streams() {
  let stdout = "";
  let stderr = "";
  return {
    stdout: { write(text) { stdout += text; } },
    stderr: { write(text) { stderr += text; } },
    text: () => ({ stdout, stderr })
  };
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-direct-stdio-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o700);
  const home = join(dir, "home");
  const root = join(home, "h2a-workspace", ".h2a");
  const repo = join(dir, "repo");
  const runtime = join(dir, "runtime");
  for (const d of [home, root, repo, runtime]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const lock = join(dir, "fixture.lock.json");
  provisionBridgeLock(lock);
  const config = join(home, ".config", "sentropic", "h2a", "config.json");
  mkdirSync(dirname(config), { recursive: true });
  // Central explicitly disabled: without the direct opt-in the bridge must
  // still refuse (F-03), never substitute a server silently.
  writeFileSync(config, JSON.stringify({ h2a: { central: { enabled: false } } }));
  const args = ["serve", "--host", "claude", "--lock", lock, "--runtime-base", runtime];
  const env = { ...process.env, HOME: home, H2A_ROOT: root, XDG_CONFIG_HOME: join(home, ".config"),
    XDG_RUNTIME_DIR: runtime, REMOTE_CLI_CONFIG_HOME: home, CLAUDE_CODE_SESSION_ID: "fixture-direct",
    CLAUDE_PLUGIN_ROOT: undefined, CLAUDE_CONFIG_DIR: undefined,
    H2A_MCP_CENTRAL: "0", H2A_BRIDGE_DIRECT_STDIO: undefined };
  return { dir, home, root, repo, runtime, lock, config, args, env };
}

async function withEnv(overrides, fn) {
  const saved = {};
  for (const key of Object.keys(overrides)) saved[key] = process.env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { return await fn(); }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("central disabled without the explicit direct opt-in still refuses central_unavailable (F-03)", async t => {
  const f = fixture(t);
  await withEnv(f.env, async () => {
    const calls = [];
    const io = streams();
    const rc = await cmdRegistryBridge(f.args, io, {
      ensureCentral: async () => calls.push("ensure"),
      delegateServe: async () => { calls.push("delegate"); return 0; }
    });
    assert.equal(rc, 2);
    assert.match(io.text().stdout, /central_unavailable/);
    assert.deepEqual(calls, [], "no delegate and no central ensure without the opt-in");
  });
});

test("H2A_BRIDGE_DIRECT_STDIO=1 delegates to a direct stdio serve, skipping central admission", async t => {
  const f = fixture(t);
  await withEnv({ ...f.env, H2A_BRIDGE_DIRECT_STDIO: "1" }, async () => {
    const calls = [];
    const io = streams();
    const rc = await cmdRegistryBridge(f.args, io, {
      ensureCentral: async () => calls.push("ensure"),
      delegateServe: async (flags, registry) => {
        calls.push("delegate");
        assert.equal(registry.directStdio, true, "delegate must be told the serve is direct stdio");
        assert.equal(registry.startup, undefined, "no central startup callback on the direct path");
        // PR #1217 review fix (B1, #1098): attachOnly is never passed as an
        // explicit false — undefined lets the shim re-read centralAttachOnly()
        // itself, so autoStart:false stays fail-closed even if the config
        // changed between this read and the shim's.
        assert.notEqual(registry.attachOnly, false, "attachOnly must not be pinned to an explicit false");
        assert.ok(Array.isArray(registry.tools) && registry.tools.length > 0, "served surface still proven");
        return 0;
      }
    });
    assert.equal(rc, 0, io.text().stderr);
    assert.deepEqual(calls, ["delegate"], "central is never ensured on the explicit direct path");
  });
});

test("H2A_BRIDGE_DIRECT_STDIO any other value than 1 keeps the central refusal", async t => {
  const f = fixture(t);
  for (const value of ["0", "true", "yes", ""]) {
    await withEnv({ ...f.env, H2A_BRIDGE_DIRECT_STDIO: value }, async () => {
      const calls = [];
      const io = streams();
      const rc = await cmdRegistryBridge(f.args, io, {
        ensureCentral: async () => calls.push("ensure"),
        delegateServe: async () => { calls.push("delegate"); return 0; }
      });
      assert.equal(rc, 2, `value ${JSON.stringify(value)} must not opt in`);
      assert.match(io.text().stdout, /central_unavailable/);
      assert.deepEqual(calls, []);
    });
  }
});

test("the production delegate serves stdio in-process under the opt-in (no central shim)", async t => {
  const f = fixture(t);
  // Run the REAL CLI delegation table through runCli with the opt-in set and
  // central disabled: the bridge must come up as a stdio MCP server and answer
  // initialize/tools/list itself, with no central marker and no shim relay.
  const { runCli } = await import("../dist/index.js");
  const binDir = join(f.home, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "h2a"), `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
  await withEnv({ ...f.env, PATH: `${binDir}:${process.env.PATH}`, H2A_BRIDGE_DIRECT_STDIO: "1" }, async () => {
    const child = spawnSync(process.execPath, [BIN, "registry-bridge", ...f.args], {
      cwd: f.repo,
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HOME: f.home, H2A_ROOT: f.root,
        XDG_CONFIG_HOME: join(f.home, ".config"), XDG_RUNTIME_DIR: f.runtime,
        REMOTE_CLI_CONFIG_HOME: f.home, CLAUDE_CODE_SESSION_ID: "fixture-direct",
        H2A_MCP_CENTRAL: "0", H2A_BRIDGE_DIRECT_STDIO: "1" },
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fixture", version: "0" } } }) + "\n" +
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
      encoding: "utf8",
      timeout: 60_000
    });
    assert.equal(child.status, 0, `stderr: ${child.stderr}`);
    const frames = child.stdout.trim().split("\n").map(line => JSON.parse(line));
    const init = frames.find(frame => frame.id === 1);
    const tools = frames.find(frame => frame.id === 2);
    assert.ok(init?.result, `initialize refused: ${child.stdout}`);
    assert.ok(Array.isArray(tools?.result?.tools) && tools.result.tools.length > 0, "direct stdio serve must answer tools/list");
    assert.ok(tools.result.tools.some(tool => tool.name === "h2a_conductor_claim"), "claim tool served on the direct path");
    assert.doesNotMatch(child.stderr, /central_unavailable/);
  });
});

test("the bridge shim refuses to relay under the direct opt-in and names the direct invocation", async t => {
  const f = fixture(t);
  const binDir = join(f.home, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "h2a"), `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o755 });
  // Provision the plugin-default lock so the shim currently RELAYS (spawns the
  // h2a child and exits with its code): the refusal must come from the new
  // direct-stdio guard, not from an unrelated earlier failure.
  const { defaultPluginBridgeLockPath } = await import("../dist/registry/bridge-lock.js");
  await withEnv(f.env, async () => {
    provisionBridgeLock(defaultPluginBridgeLockPath("claude", "default"));
    const run = spawnSync(process.execPath, [SHIM_SCRIPT, "registry-bridge", "serve", "--host", "claude", "--profile", "default"], {
      cwd: f.repo,
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HOME: f.home, H2A_ROOT: f.root,
        XDG_CONFIG_HOME: join(f.home, ".config"), XDG_RUNTIME_DIR: f.runtime,
        REMOTE_CLI_CONFIG_HOME: f.home, CLAUDE_CODE_SESSION_ID: "fixture-direct",
        H2A_MCP_CENTRAL: "0", H2A_BRIDGE_DIRECT_STDIO: "1" },
      encoding: "utf8",
      timeout: 60_000
    });
    assert.equal(run.status, 2, `shim must refuse, not relay (it currently spawns h2a as a child relay): ${run.stdout} ${run.stderr}`);
    const frame = JSON.parse(run.stdout.trim().split("\n")[0]);
    assert.match(frame.error.message, /direct[-_]stdio|relay/i);
    assert.match(frame.error.message, /H2A_BRIDGE_DIRECT_STDIO/);
    assert.match(run.stderr + run.stdout, /h2a registry-bridge serve|h2a mcp-serve/,
      "remedy must name the direct h2a invocation, not the shim");
    assert.doesNotMatch(run.stderr, /missing_lock|central_unavailable/,
      "the refusal must be the direct-stdio relay guard, not an unrelated earlier failure");
  });
});

test("the central refusal text names the implemented direct opt-in and reconcile verb", async t => {
  const { handleConductorClaim } = await import("../dist/runtime/mcp/handlers.js");
  const f = fixture(t);
  const result = handleConductorClaim(f.root, { instance: "claude:fixture:aaaaaaaaaaaa", workspacePath: f.repo },
    { transport: "central", env: { H2A_SESSION_CLASS: "human" } });
  assert.equal(result.error, "attachment-provider-unverified");
  assert.equal(result.transport, "central");
  const refusals = Array.isArray(result.refusals) ? result.refusals.join(" ") : String(result.refusals);
  assert.match(refusals, /H2A_BRIDGE_DIRECT_STDIO=1/);
  assert.match(refusals, /h2a conductor reconcile/);
});

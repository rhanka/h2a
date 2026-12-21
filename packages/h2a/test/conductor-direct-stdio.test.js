import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { cmdRegistryBridge } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/cli-registry";
import { provisionBridgeLock } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";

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
  const { defaultPluginBridgeLockPath } = await import("@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock");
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
  const { handleConductorClaim } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers");
  const f = fixture(t);
  const result = handleConductorClaim(f.root, { instance: "claude:fixture:aaaaaaaaaaaa", workspacePath: f.repo },
    { transport: "central", env: { H2A_SESSION_CLASS: "human" } });
  assert.equal(result.error, "attachment-provider-unverified");
  assert.equal(result.transport, "central");
  const refusals = Array.isArray(result.refusals) ? result.refusals.join(" ") : String(result.refusals);
  assert.match(refusals, /H2A_BRIDGE_DIRECT_STDIO=1/);
  assert.match(refusals, /h2a conductor reconcile/);
});

test("the bridge shim serves MCP direct stdio in-process when h2a is a symlink to dist/bin.js", async t => {
  const f = fixture(t);
  const binDir = join(f.home, "bin");
  mkdirSync(binDir, { recursive: true });
  const priorMode = statSync(BIN).mode & 0o777;
  if ((priorMode & 0o111) === 0) {
    chmodSync(BIN, priorMode | 0o111);
    t.after(() => chmodSync(BIN, priorMode));
  }
  symlinkSync(BIN, join(binDir, "h2a"));
  const { defaultPluginBridgeLockPath } = await import("@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock");
  await withEnv(f.env, async () => {
    provisionBridgeLock(defaultPluginBridgeLockPath("claude", "default"));
    const run = spawnSync(process.execPath, [SHIM_SCRIPT, "registry-bridge", "serve", "--host", "claude", "--profile", "default"], {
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
    assert.equal(run.status, 0, `stdout: ${run.stdout}\nstderr: ${run.stderr}`);
    const frames = run.stdout.trim().split("\n").map(line => JSON.parse(line));
    const init = frames.find(frame => frame.id === 1);
    const tools = frames.find(frame => frame.id === 2);
    assert.ok(init?.result, `initialize refused: ${run.stdout}`);
    assert.ok(Array.isArray(tools?.result?.tools) && tools.result.tools.length > 0, "shim direct stdio must answer tools/list");
    assert.ok(tools.result.tools.some(tool => tool.name === "h2a_conductor_claim"), "claim tool served through shim direct stdio");
    assert.doesNotMatch(run.stderr, /central_unavailable|direct_stdio_relay_refused/);
  });
});

test("the bridge shim preserves directProvider proof and plugin metadata in-process under a PTY provider", { skip: process.platform !== "linux" }, async t => {
  const f = fixture(t);
  const pluginDir = join(f.dir, "plugin");
  const scriptsDir = join(pluginDir, "scripts");
  const pluginMetaDir = join(pluginDir, ".claude-plugin");
  const binDir = join(f.home, "bin");
  for (const d of [scriptsDir, pluginMetaDir, binDir]) mkdirSync(d, { recursive: true });
  const shimCopy = join(scriptsDir, "h2a-bridge-shim.mjs");
  writeFileSync(shimCopy, readFileSync(SHIM_SCRIPT, "utf8"), { mode: 0o755 });
  writeFileSync(join(pluginMetaDir, "plugin.json"), JSON.stringify({ name: "h2a", version: "9.9.9-fixture" }));
  const probePath = join(f.dir, "probe.mjs");
  const providerEvidenceUrl = new URL("../../h2a-runtime/dist/provider-evidence.js", import.meta.url).href;
  writeFileSync(probePath, `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { directProvider } from ${JSON.stringify(providerEvidenceUrl)};
const out = process.env.PROBE_OUT;
const evidence = directProvider(process.env.H2A_ROOT, "fixture") ?? null;
writeFileSync(out, JSON.stringify({
  pid: process.pid,
  ppid: process.ppid,
  argv: process.argv.slice(2),
  path: process.env.PATH,
  pluginRoot: process.env.H2A_PLUGIN_ROOT,
  pluginVersion: process.env.H2A_PLUGIN_VERSION,
  evidence
}));
`, { mode: 0o755 });
  symlinkSync(probePath, join(binDir, "h2a"));

  const providerPath = join(f.dir, "claude");
  const runProbeOut = (optIn, outFile) => new Promise((resolve, reject) => {
    writeFileSync(providerPath, `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { providerLaunch } from ${JSON.stringify(providerEvidenceUrl)};
const leader = process.ppid;
const record = providerLaunch("claude", ${JSON.stringify(providerPath)}, [], ${JSON.stringify(f.repo)}, "fixture-run", "human", process.env);
const launch = record(leader, { applicationFacet: "cli", foregroundProcessGroup: leader });
if (!launch) {
  process.stderr.write("providerLaunch failed\\n");
  process.exit(3);
}
writeFileSync(process.env.PROVIDER_META, JSON.stringify({ pid: process.pid, leader }));
const res = spawnSync(process.execPath, [${JSON.stringify(shimCopy)}, "registry-bridge", "serve", "--host", "claude", "--profile", "default"], {
  cwd: ${JSON.stringify(f.repo)},
  env: { ...process.env },
  stdio: "inherit"
});
process.exit(res.status ?? 1);
`, { mode: 0o755 });
    const metaFile = join(f.dir, `meta-${optIn ?? "off"}.json`);
    const childEnv = {
      PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: f.home,
      H2A_ROOT: f.root,
      XDG_CONFIG_HOME: join(f.home, ".config"),
      XDG_RUNTIME_DIR: f.runtime,
      REMOTE_CLI_CONFIG_HOME: f.home,
      TMPDIR: f.dir,
      PROVIDER_META: metaFile,
      PROBE_OUT: outFile,
      H2A_MCP_CENTRAL: "0",
      ...(optIn !== undefined ? { H2A_BRIDGE_DIRECT_STDIO: optIn } : {})
    };
    const quote = v => "'" + v.replaceAll("'", "'\\''") + "'";
    const pty = spawn("script", ["-qec", `${quote(providerPath)}; exit $?`, "/dev/null"], {
      cwd: f.repo,
      env: childEnv
    });
    let stderr = "";
    pty.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    pty.once("error", reject);
    pty.once("exit", code => {
      if (code !== 0) return reject(new Error(`pty exited ${code}: ${stderr}`));
      resolve({ meta: JSON.parse(readFileSync(metaFile, "utf8")), probe: JSON.parse(readFileSync(outFile, "utf8")) });
    });
  });

  // With H2A_BRIDGE_DIRECT_STDIO=1: in-process, same parent PID as provider, valid directProvider proof.
  const directOut = join(f.dir, "probe-direct.json");
  const direct = await runProbeOut("1", directOut);
  assert.equal(direct.probe.ppid, direct.meta.pid, "in-process shim must keep provider as its direct parent");
  assert.ok(direct.probe.evidence, "directProvider must verify the provider launch through the in-process shim");
  assert.equal(direct.probe.evidence.agentProcessIdentity.pid, direct.meta.pid);
  assert.equal(direct.probe.evidence.leader, direct.meta.leader);
  assert.equal(direct.probe.evidence.host, "claude");
  assert.deepEqual(direct.probe.evidence.origin, []);
  assert.equal(direct.probe.pluginRoot, pluginDir);
  assert.equal(direct.probe.pluginVersion, "9.9.9-fixture");
  assert.ok(direct.probe.path.split(":").includes(binDir), "binDir must remain on PATH");
  assert.deepEqual(direct.probe.argv, ["registry-bridge", "serve", "--host", "claude", "--profile", "default"]);

  // Without H2A_BRIDGE_DIRECT_STDIO=1: byte-identical relay behavior (spawns child, breaks ppid proof).
  const relayOut = join(f.dir, "probe-relay.json");
  const relay = await runProbeOut(undefined, relayOut);
  assert.notEqual(relay.probe.ppid, relay.meta.pid, "without opt-in the shim must still spawn a child relay");
  assert.equal(relay.probe.evidence, null, "relay child must not satisfy directProvider");
});

test("the bridge shim refuses non-serve commands and missing executables under H2A_BRIDGE_DIRECT_STDIO=1", async t => {
  const f = fixture(t);
  const binDir = join(f.home, "bin");
  mkdirSync(binDir, { recursive: true });
  const marker = join(f.dir, "imported.txt");
  const probePath = join(f.dir, "no-import.mjs");
  writeFileSync(probePath, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`, { mode: 0o755 });
  symlinkSync(probePath, join(binDir, "h2a"));

  const badCmd = spawnSync(process.execPath, [SHIM_SCRIPT, "registry-bridge", "bogus"], {
    cwd: f.repo,
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, HOME: f.home, H2A_ROOT: f.root,
      H2A_BRIDGE_DIRECT_STDIO: "1" },
    encoding: "utf8",
    timeout: 15_000
  });
  assert.equal(badCmd.status, 2);
  assert.equal(existsSync(marker), false, "non-serve command must not import h2a in-process");
  assert.match(badCmd.stdout, /direct_stdio_unsupported_command|registry-bridge serve/i);

  const emptyHome = join(f.dir, "empty-home");
  mkdirSync(emptyHome, { recursive: true });
  const missing = spawnSync(process.execPath, [SHIM_SCRIPT, "registry-bridge", "serve", "--host", "claude", "--profile", "default"], {
    cwd: f.repo,
    env: { PATH: "/usr/bin:/bin", HOME: emptyHome, H2A_ROOT: f.root, H2A_BRIDGE_DIRECT_STDIO: "1" },
    encoding: "utf8",
    timeout: 15_000
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /missing_executable/, "missing h2a must still report missing_executable");
});

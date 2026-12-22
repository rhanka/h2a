#!/usr/bin/env node
/**
 * Trial of the workstation state of 2026-12-24: h2a central on Node 24.15+, h2a CLIs on Node 22.
 *
 *   node scripts/test-sandbox.mjs -- node scripts/trial-central24-cli22.mjs [central-node]
 *
 * Run it with Node 22: this process's Node runs the CLIs. The central runs on `central-node`,
 * by default the link of the local mesh service (~/.local/share/sentropic/mesh/node).
 * The bridge is known to load node:sqlite (its preflight imports the cluster-mesh root barrel).
 * The trial prints that load, and fails if another CLI process loads it or if any CLI opens a database.
 * Exit: 0 passed, 1 failed, 2 the two required Node versions are not available.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import "../packages/h2a/dist/cm-injections.js";
import { provisionBridgeLock } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const link = process.argv[2] ?? join(process.env.H2A_TEST_OWNER_HOME ?? homedir(), ".local/share/sentropic/mesh/node");
const unavailable = (reason) => { console.error(`trial not run: ${reason}`); process.exit(2); };
if (!process.version.startsWith("v22.")) unavailable(`the CLIs need Node 22, this is ${process.version}`);
if (!existsSync(link)) unavailable(`no central Node at ${link}`);
const centralNode = realpathSync(link);
const centralVersion = execFileSync(centralNode, ["--version"], { encoding: "utf8" }).trim();
const [major, minor] = centralVersion.slice(1).split(".").map(Number);
if (major !== 24 || minor < 15) unavailable(`the central needs Node 24.15+, ${link} is ${centralVersion}`);

const bin = fileURLToPath(new URL("../packages/h2a/dist/bin.js", import.meta.url));
const preload = fileURLToPath(new URL("../packages/h2a/test/helpers/sqlite-load-trace.cjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "c24-"));
const at = (name) => { const path = join(dir, name); mkdirSync(path, { recursive: true, mode: 0o700 }); return path; };
const root = at("store"), runtimeBase = at("run"), cwd = at("workspace");
const env = (trace) => ({
  PATH: process.env.PATH, HOME: at("home"), REMOTE_CLI_CONFIG_HOME: at("home"), TMPDIR: at("temp"), XDG_RUNTIME_DIR: runtimeBase,
  XDG_CONFIG_HOME: at("config"), XDG_STATE_HOME: at("state"), XDG_DATA_HOME: at("data"), XDG_CACHE_HOME: at("cache"),
  H2A_ROOT: root, H2A_MCP_CENTRAL: "1", H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0", CLAUDE_CODE_SESSION_ID: "trial-central24",
  H2A_TEST_SQLITE_TRACE: join(dir, trace), NODE_OPTIONS: `--require=${preload}`
});
const read = (trace) => existsSync(join(dir, trace))
  ? readFileSync(join(dir, trace), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
const events = (trace, event) => read(trace).filter((line) => line.event === event);

let central, client, stderr = "", bridgeStderr = "";
try {
  central = spawn(centralNode, [bin, "mcp-central-serve", "--root", root, "--runtime-base", runtimeBase],
    { cwd, env: env("central"), stdio: ["ignore", "ignore", "pipe"] });
  central.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const lockPath = join(cwd, "bridge.lock.json");
  provisionBridgeLock({ lockPath, host: "claude" });
  await delay(2000);
  assert.equal(central.exitCode, null, "the central must stay up on Node 24");

  const transport = new StdioClientTransport({ command: process.execPath, cwd, env: env("cli"), stderr: "pipe",
    args: [bin, "registry-bridge", "serve", "--host", "claude", "--lock", lockPath, "--runtime-base", runtimeBase, "--auto-open", "--name", "trial"] });
  transport.stderr.on("data", (chunk) => { bridgeStderr = (bridgeStderr + chunk).slice(-4000); });
  client = new Client({ name: "trial-central24-cli22", version: "1.0.0" });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.length > 0, "the bridge must serve the central's tools");
  let identity;
  for (const end = Date.now() + 20_000; Date.now() < end && identity?.state !== "identity_ready"; await delay(100)) {
    const result = await client.callTool({ name: "h2a_identity_status", arguments: {} });
    identity = JSON.parse(result.content[0].text);
  }
  assert.equal(identity?.state, "identity_ready", JSON.stringify(identity));
  // The central loads its registry, and node:sqlite with it, on the first routed tool.
  const routed = await client.callTool({ name: "h2a_discover_sessions", arguments: {} });
  assert.ok(!routed.isError, JSON.stringify(routed.content));
  assert.ok(events("central", "sqlite").length > 0, "the routed call must be served by the central");
  const status = JSON.parse(execFileSync(process.execPath, [bin, "status"], { cwd, env: env("cli"), encoding: "utf8" }));
  assert.equal(status.ok, true);

  const nodes = (trace) => [...new Set(read(trace).map((line) => line.node))];
  assert.deepEqual(nodes("central"), [centralVersion], "every central process must run on the central Node");
  assert.deepEqual(nodes("cli"), [process.version], "every CLI process must run on Node 22, and none may start a second central");
  assert.deepEqual(events("cli", "open"), [], "no CLI process may open a SQLite database");
  const cliLoads = [...new Set(events("cli", "sqlite").map((line) => line.argv[1]))];
  assert.deepEqual(cliLoads.filter((command) => command !== "registry-bridge"), [], "only the bridge is known to load node:sqlite");
  console.log(JSON.stringify({ central: centralVersion, cli: process.version, tools: tools.length,
    centralLoadsSqlite: true, centralOpens: events("central", "open").length,
    cliProcesses: events("cli", "start").length, cliCommandsLoadingSqlite: cliLoads, cliOpens: 0 }));
} catch (error) {
  console.error(error, `\n--- central\n${stderr}\n--- bridge\n${bridgeStderr}\n--- traces`, read("central").slice(0, 6), read("cli").slice(0, 8));
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
  if (central && central.exitCode === null && central.signalCode === null) {
    const exited = once(central, "exit");
    central.kill("SIGTERM");
    const watchdog = setTimeout(() => central.kill("SIGKILL"), 5000);
    await exited;
    clearTimeout(watchdog);
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

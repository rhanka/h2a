#!/usr/bin/env node
/**
 * Trial of cutover step T1 through the local mesh service: which Node runs the h2a central that
 * the service starts, with and without SENTROPIC_MESH_MESSAGING_NODE=service, then the rollback.
 *
 *   node scripts/test-sandbox.mjs -- node scripts/trial-mesh-service-node.mjs <service-node> <part> [SIGKILL] [h2a-dir]
 *
 * Parts, one after the other: `cutover` is T1 and its rollback; `workstation` starts from a central that a host
 * bridge already launched, as on the workstation; `bridges` plays T1 and its full
 * rollback with ten bridges opened before the first change. For `bridges`, SIGKILL ends the old central without a
 * clean stop, and h2a-dir starts with the settings already in ~/.config/sentropic/h2a instead of remote-cli.
 * Run it with Node 22 (the CLIs, and the `node` of the PATH); <service-node> is a Node 24.15+ binary.
 * It refuses to run outside the test sandbox: there, no real process, socket, port or setting is visible.
 * No systemd here: the trial reads central.env itself, once per service start, like EnvironmentFile=.
 * SENTROPIC_MESH_MESSAGING_LIMITS is left out, because it calls systemd-run.
 * Exit: 0 passed, 1 failed, 2 not run.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import "../packages/h2a/dist/cm-injections.js";
import { provisionBridgeLock } from "@sentropic/cluster-mesh/workstation/local/h2a/registry/bridge-lock";
import { canonicalCentralRoot, centralConfigPath } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-policy";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const run = promisify(execFile);
const SANDBOX = "/run/h2a-test/r";
const notRun = (reason) => { console.error(`trial not run: ${reason}`); process.exit(2); };
const versionOf = async (node) => (await run(node, ["--version"])).stdout.trim();

// Isolation first: everything below relies on it.
if (process.env.H2A_TEST_STATE_BARRIER !== "1" || !existsSync("/run/h2a-test/receipt.json")) notRun("not in the test sandbox");
if (existsSync("/run/user")) notRun("/run/user is visible");
if (!realpathSync(tmpdir()).startsWith(`${SANDBOX}/`)) notRun(`TMPDIR is ${tmpdir()}`);
const cmdline = (pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { return []; } };
const processes = (word) => readdirSync("/proc").filter((pid) => /^\d+$/.test(pid) && cmdline(pid).includes(word)).map(Number);
const centrals = () => processes("mcp-central-serve");
if (centrals().length || processes("serve").length) notRun("a central or a mesh service is visible");

if (!process.version.startsWith("v22.")) notRun(`the CLIs need Node 22, this is ${process.version}`);
if (!process.argv[2] || !existsSync(process.argv[2])) notRun("no service Node given");
const part = process.argv[3];
if (!["cutover", "workstation", "bridges"].includes(part)) notRun("the part must be cutover, workstation or bridges");
const serviceNode = realpathSync(process.argv[2]);
const v24 = await versionOf(serviceNode), v22 = process.version;
if (!/^v24\.(1[5-9]|[2-9]\d)\./.test(v24)) notRun(`the service needs Node 24.15+, this is ${v24}`);

const bin = fileURLToPath(new URL("../packages/h2a/dist/bin.js", import.meta.url));
const mesh = fileURLToPath(new URL("../node_modules/@sentropic/cluster-mesh/dist/workstation/local/cli.js", import.meta.url));
const preload = fileURLToPath(new URL("../packages/h2a/test/helpers/sqlite-load-trace.cjs", import.meta.url));

const dir = mkdtempSync(join(tmpdir(), "ms-"));
const at = (name) => { const path = join(dir, name); mkdirSync(path, { recursive: true, mode: 0o700 }); return path; };
const home = at("home"), runtime = at("run"), cwd = at("workspace"), binDir = at("home/.local/bin");
chmodSync(bin, 0o755); // The sandbox copy of dist. The service looks for an executable `h2a`, as npm installs it.
symlinkSync(bin, join(binDir, "h2a"));
const base = {
  HOME: home, XDG_CONFIG_HOME: at("home/.config"), XDG_DATA_HOME: at("home/.local/share"), XDG_STATE_HOME: at("home/.local/state"),
  XDG_CACHE_HOME: at("home/.cache"), XDG_RUNTIME_DIR: runtime, TMPDIR: at("temp"), LANG: "C.UTF-8",
  // The PATH of sentropic-mesh.service, without the home folders that this trial does not have.
  PATH: `${binDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`, H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0"
};
const cliEnv = { ...base, H2A_MCP_CENTRAL: "1", CLAUDE_CODE_SESSION_ID: "trial-mesh-service" };
assert.equal(canonicalCentralRoot(cliEnv), join(home, "h2a-workspace", ".h2a"), "the default root must be private");
at("home/h2a-workspace/.h2a");

const log = join(dir, "service.log"), logFd = openSync(log, "a", 0o600);
const say = (step, facts) => console.log(JSON.stringify({ step, ...facts }));
const settingsDir = join(home, ".config/sentropic/h2a"), centralEnv = join(settingsDir, "central.env");
const fromFile = () => (existsSync(centralEnv) ? Object.fromEntries(readFileSync(centralEnv, "utf8").split("\n")
  .filter((line) => /^\w+=/.test(line)).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])) : {});
const cli = async (program, ...args) => {
  try { return { code: 0, ...(await run(process.execPath, [program, ...args], { cwd, env: cliEnv })) }; }
  catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
};
const messaging = async () => JSON.parse((await cli(mesh, "status", "--json")).stdout).modules.messaging;
const until = async (what, probe, ms = 25_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await delay(100)) { const value = await probe(); if (value) return value; }
  throw new Error(`timeout: ${what}`);
};

let service, client, trace = 0, tracePath;
async function startService() {
  // A new trace per start: the central inherits it from the service, like any variable of central.env.
  tracePath = join(dir, `trace-${++trace}`);
  service = spawn(serviceNode, [mesh, "serve"], { cwd, stdio: ["ignore", logFd, logFd],
    env: { ...base, H2A_TEST_SQLITE_TRACE: tracePath, NODE_OPTIONS: `--require=${preload}`, ...fromFile() } });
  await until("service ready", async () => (await cli(mesh, "status", "--json")).code === 0);
  assert.equal(await versionOf(readlinkSync(`/proc/${service.pid}/exe`)), v24, "the service must run on Node 24");
}
async function stopService() {
  const exited = once(service, "exit");
  service.kill("SIGTERM");
  const [code] = await exited;
  service = undefined;
  assert.equal(code, 0, "the service must stop cleanly");
}
const facts = async (pid) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return { pid, parent: Number(stat.slice(stat.lastIndexOf(") ") + 2).split(" ")[1]), exe: readlinkSync(`/proc/${pid}/exe`),
    node: await versionOf(readlinkSync(`/proc/${pid}/exe`)), args: cmdline(pid).slice(1, -1).join(" ") };
};
/** The pid that `h2a central status` proves alive: the central itself answered. */
const served = (not) => until("a central that answers", async () => {
  const { stdout } = await cli(bin, "central", "status", "--json");
  const marker = join(runtime, "h2a-mcp-central", "marker.json");
  if (!existsSync(marker) || JSON.parse(stdout || "{}").running !== true) return undefined;
  const { pid } = JSON.parse(readFileSync(marker, "utf8"));
  return pid !== not && centrals().includes(pid) ? pid : undefined;
}, 40_000);
async function expectCentral(step, version) {
  const pid = await served(), found = await facts(pid);
  assert.equal(found.node, version, `${step}: ${JSON.stringify(found)}`);
  assert.equal(found.parent, service.pid, "the service must be the parent of the central");
  assert.deepEqual(centrals(), [pid], "one central only");
  say(step, { service: v24, central: found.node, exe: found.exe, args: found.args, childOfService: true });
  return pid;
}
async function connect() {
  const lockPath = join(cwd, "bridge.lock.json");
  if (!existsSync(lockPath)) provisionBridgeLock({ lockPath, host: "claude" });
  const transport = new StdioClientTransport({ command: process.execPath, cwd, env: cliEnv, stderr: "ignore",
    args: [bin, "registry-bridge", "serve", "--host", "claude", "--lock", lockPath, "--auto-open", "--name", "trial"] });
  client = new Client({ name: "trial-mesh-service-node", version: "1.0.0" });
  await client.connect(transport);
  return transport.pid;
}
// The central may refuse a call while an attachment opens, and says that a retry is safe. Counted and printed, never hidden.
let refusals = [];
const retried = async (call) => {
  for (const end = Date.now() + 20_000; ; await delay(250)) {
    try { return await call(); }
    catch (error) { if (error.data?.retrySafe !== true || Date.now() > end) throw error; refusals.push(error.message); }
  }
};
const tool = (name) => retried(() => client.callTool({ name, arguments: {} }));
const discover = () => tool("h2a_discover_sessions");
async function checkClis(step, central) {
  const loads = () => (existsSync(tracePath) ? readFileSync(tracePath, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [])
    .filter((line) => line.event === "sqlite" && line.pid === central).length;
  refusals = [];
  const bridge = await connect();
  const { tools } = await retried(() => client.listTools());
  assert.ok(tools.length > 0);
  const identity = await until("identity_ready", async () => {
    const { state } = JSON.parse((await tool("h2a_identity_status")).content[0].text);
    return state === "identity_ready" && state;
  });
  const before = loads(), result = await discover();
  assert.ok(!result.isError, JSON.stringify(result.content));
  // The registry of the central loads node:sqlite on the first routed call: proof that this pid served it.
  assert.ok(before === 0 && loads() > 0, `the central must serve the call (loads ${before} then ${loads()})`);
  const status = await cli(bin, "status");
  assert.equal(JSON.parse(status.stdout).ok, true);
  const bridgeNode = (await facts(bridge)).node;
  assert.equal(bridgeNode, v22);
  assert.deepEqual(centrals(), [central], "no CLI may start another central");
  say(step, { cli: v22, bridge: bridgeNode, tools: tools.length, identity, discoverServedByCentral: true, h2aStatusOk: true, retrySafeRefusals: refusals });
  await client.close();
  client = undefined;
}

const writeSettings = (text) => { mkdirSync(settingsDir, { recursive: true, mode: 0o700 }); writeFileSync(centralEnv, text, { mode: 0o600 }); };
async function cutover() {
  await startService();
  assert.equal((await messaging()).enabled, false);
  assert.deepEqual(centrals(), []);
  say("0 service as delivered", { messaging: "disabled", centrals: 0 });

  const enabled = cli(mesh, "enable", "messaging"); // It answers after 10 s, once the module counts as serving.
  let central = await expectCentral("1 without the variable", v22);
  await checkClis("1 CLIs", central);
  assert.equal((await enabled).code, 0);

  const configBefore = centralConfigPath(cliEnv);
  writeSettings("SENTROPIC_MESH_MESSAGING_NODE=service\n");
  say("2 central.env written", { configBefore: configBefore.slice(home.length + 1), configAfter: centralConfigPath(cliEnv).slice(home.length + 1) });
  assert.equal((await cli(mesh, "restart", "messaging")).code, 0);
  await expectCentral("2 variable set, only `cluster-mesh restart messaging`", v22);

  await stopService();
  assert.deepEqual(centrals(), [], "the central must end with the service");
  await startService();
  central = await expectCentral("3 variable set, service restarted", v24);
  await checkClis("3 CLIs", central);

  await stopService();
  writeSettings("");
  await startService();
  central = await expectCentral("4 rollback: variable removed, service restarted", v22);
  await checkClis("4 CLIs", central);
  await stopService();
  assert.deepEqual(centrals(), []);
}
async function workstation() {
  writeSettings("SENTROPIC_MESH_MESSAGING_NODE=service\n");
  assert.equal((await cli(mesh, "enable", "messaging")).code, 0);
  await connect();
  const own = await served(), first = await facts(own);
  assert.equal(first.node, v22);
  await startService();
  // The central of the service sees the other one and ends; the service tries again every 15 s.
  const { state, reason } = await until("messaging settled", async () => { const now = await messaging(); return now.state !== "starting" && now; });
  assert.equal(await served(), own);
  say("5 a bridge already started the central", { variable: "service", central: first.node, args: first.args.replaceAll(dir, "<trial>"), messaging: state, reason });

  // Observation, not an assertion: the open bridge and the service both try to replace it.
  let from = Date.now();
  process.kill(own, "SIGTERM");
  let pid = await served(own), found = await facts(pid);
  const byService = found.parent === service.pid;
  say("6 that central ended, autoStart as today", { central: found.node, startedBy: byService ? "service" : "bridge", afterMs: Date.now() - from });

  if (!byService) {
    // With autoStart off no bridge can take the place, so the service must get it.
    writeFileSync(join(settingsDir, "config.json"), JSON.stringify({ h2a: { central: { autoStart: false } } }), { mode: 0o600 });
    from = Date.now();
    process.kill(pid, "SIGTERM");
    pid = await served(pid);
    found = await facts(pid);
    assert.equal(found.parent, service.pid);
    say("7 that central ended, autoStart=false", { central: found.node, startedBy: "service", afterMs: Date.now() - from });
  }
  assert.equal(found.node, v24);
  await until("the open bridge to work again", async () => { try { return !(await discover()).isError; } catch { return false; } });
  assert.deepEqual(centrals(), [pid]);
  say("8 the bridge that stayed open", { discover: "ok", central: found.node });
  await client.close();
  client = undefined;
  await stopService();
}

const old = []; // The bridges of the `bridges` part: { name, pid, client }.
async function openOld(name) {
  const lockPath = join(dir, "bridges.lock.json"), folder = at(`workspace-${name}`);
  if (!existsSync(lockPath)) provisionBridgeLock({ lockPath, host: "claude" });
  const transport = new StdioClientTransport({ command: process.execPath, cwd: folder, env: { ...cliEnv, CLAUDE_CODE_SESSION_ID: `trial-${name}` },
    stderr: "ignore", args: [bin, "registry-bridge", "serve", "--host", "claude", "--profile", "default", "--lock", lockPath, "--auto-open", "--auto-upgrade"] });
  const bridge = { name, client: new Client({ name: "trial-mesh-service-node", version: "1.0.0" }) };
  old.push(bridge);
  await bridge.client.connect(transport);
  bridge.pid = transport.pid;
  return bridge;
}
const works = async ({ client: one }) => {
  try { return !(await one.callTool({ name: "h2a_discover_sessions", arguments: {} }, undefined, { timeout: 15_000 })).isError; } catch { return false; }
};
/** Every central process that appears while `action` runs, even briefly, with who started it. */
async function watching(action) {
  const known = new Set(centrals()), seen = [], from = Date.now();
  let on = true;
  const loop = (async () => {
    for (; on; await delay(20)) for (const pid of centrals()) if (!known.has(pid)) {
      known.add(pid);
      try {
        const { parent, node } = await facts(pid);
        // A child of a central keeps its command line until it runs its own program: this is not a second central.
        const startedBy = parent === service?.pid ? "service" : old.find((bridge) => bridge.pid === parent)?.name
          ?? (known.has(parent) ? `central ${parent}, its own short-lived child` : `pid ${parent}`);
        seen.push({ startedBy, node, afterMs: Date.now() - from, ...(known.has(parent) ? { command: cmdline(pid).slice(0, 3).join(" ").trim() || "ended" } : {}) });
      } catch { seen.push({ startedBy: "gone before it could be read", afterMs: Date.now() - from }); }
    }
  })();
  try { return { result: await action(from), seen }; } finally { on = false; await loop; }
}
/** How long each old bridge takes to be served again. */
const recovery = (from) => Promise.all(old.map(async (bridge) => {
  await until(`${bridge.name} to work again`, () => works(bridge), 90_000);
  return Date.now() - from;
}));
async function bridges() {
  const options = process.argv.slice(4), signal = options.includes("SIGKILL") ? "SIGKILL" : "SIGTERM";
  const legacy = join(home, ".config/sentropic/remote-cli"), start = options.includes("h2a-dir") ? settingsDir : legacy;
  const settings = (folder, central) => {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, "config.json"), JSON.stringify({ h2a: { central } }), { mode: 0o600 });
  };
  settings(start, { enabled: true });
  await startService();
  // The first bridge finds no central and starts it. The others attach. Two of them are never used before the end.
  await openOld("bridge-0");
  const own = await served(), first = await facts(own);
  assert.equal(first.node, v22);
  assert.equal(first.parent, old[0].pid);
  await Promise.all(Array.from({ length: 9 }, (_, n) => openOld(`bridge-${n + 1}`)));
  await Promise.all(old.slice(0, 8).map((bridge) => until(`${bridge.name} attached`, () => works(bridge))));
  await delay(11_000); // A bridge counts as healthy after 10 s: the only age limit in its code.
  assert.deepEqual(centrals(), [own]);
  say("9 ten bridges open", { central: first.node, startedBy: "bridge-0", settings: centralConfigPath(cliEnv).slice(home.length + 1), signal });

  // T1, in the order of the runbook text.
  const steps = await watching(async () => {
    if (start === legacy) settings(settingsDir, { enabled: true });
    settings(settingsDir, { enabled: true, autoStart: false });
    writeSettings("SENTROPIC_MESH_MESSAGING_NODE=service\n");
    const enabled = await cli(mesh, "enable", "messaging");
    await stopService();
    await startService();
    return { enableExit: enabled.code, enableSaid: (enabled.stdout + enabled.stderr).trim().slice(0, 200) };
  });
  // End the old central only once the attempt of the service is over, so that the bridges get the longest gap.
  await until("messaging in standby, no candidate left", async () => (await messaging()).state === "standby" && centrals().length === 1);
  assert.equal(await served(), own, "the old central must still serve");
  say("10 T1 steps 1 to 5", { ...steps.result, startedMeanwhile: steps.seen });

  const cut = await watching(async (from) => {
    process.kill(own, signal);
    let serving = false; // Three bridges never stop calling, like busy sessions.
    const busy = Promise.all(old.slice(0, 3).map(async (bridge) => {
      let failed = 0;
      for (; !serving; await delay(200)) if (!(await works(bridge))) failed++;
      return failed;
    }));
    const pid = await served(own), servedMs = Date.now() - from;
    serving = true;
    const failedCalls = await busy, backMs = await recovery(from);
    await delay(5_000); // Nobody may replace it.
    return { pid, servedMs, failedCalls, backMs };
  });
  const { pid, ...times } = cut.result, found = await facts(pid);
  say("11 old central ended", { central: found.node, startedBy: found.parent === service.pid ? "service" : old.find((bridge) => bridge.pid === found.parent)?.name, everyCentralSeen: cut.seen, ...times });
  assert.equal(found.parent, service.pid);
  assert.equal(found.node, v24);
  assert.deepEqual(centrals(), [pid]);
  assert.ok(old.every((bridge) => cmdline(bridge.pid).includes("registry-bridge")), "no old bridge may have ended");

  // Full rollback. It is also the control: the same bridges must be able to start a central once the file allows it.
  const none = await watching(async () => {
    const { code } = await cli(mesh, "disable", "messaging");
    await until("no central", () => centrals().length === 0);
    await delay(10_000); // Three attempts of a bridge: 1, 2 then 4 s apart.
    return code;
  });
  say("12 rollback: messaging disabled, autoStart still false", { disableExit: none.result, startedIn10s: none.seen });
  assert.deepEqual(centrals(), []);
  const back = await watching(async (from) => {
    settings(settingsDir, { enabled: true });
    const again = await served(pid);
    return { again, servedMs: Date.now() - from, backMs: await recovery(from) };
  });
  const { again, ...rest } = back.result, last = await facts(again);
  say("13 rollback: autoStart back to its earlier value", { central: last.node, everyCentralSeen: back.seen, ...rest });
  assert.equal(last.node, v22);
  assert.ok(old.some((bridge) => bridge.pid === last.parent), "an old bridge must have started it");
  for (const bridge of old) await bridge.client.close();
  process.kill(again, "SIGTERM");
  await until("the last central to end", () => centrals().length === 0);
  await stopService();
}

try {
  assert.equal((await cli(mesh, "disable", "memory")).code, 0); // Not part of T1.
  await { cutover, workstation, bridges }[part]();
  assert.deepEqual(centrals(), [], "nothing may be left");
  say(`${part}: passed`, {});
} catch (error) {
  console.error(error, `\n--- service log\n${readFileSync(log, "utf8").slice(-5000)}`);
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
  for (const bridge of old) await bridge.client.close().catch(() => {});
  if (service) { const exited = once(service, "exit"); service.kill("SIGTERM"); await exited; }
  // Only processes of this sandbox are visible here.
  for (const pid of centrals()) { console.error(`left behind, killed: ${pid}`); process.exitCode = 1; process.kill(pid, "SIGKILL"); }
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

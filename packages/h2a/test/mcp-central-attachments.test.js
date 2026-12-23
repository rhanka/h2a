import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir, tmpdir, userInfo } from "node:os";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { createServer } from "node:net";
import test from "node:test";
import { runCli as runTrackCli } from "@sentropic/track";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { bridgeCentralMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-client";
import { captureCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { centralOperator, centralResidueReport, centralPausePath } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-operator";
import { authenticatedHttpRequest, createAuthenticatedServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http";
import { ConnectionAuthentication } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authentication";
import { currentIdentity, ownerLiveness, prepareAuthority } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { marker as fixtureMarker } from "./helpers/mh-l0-fixtures.js";
import { runtimeBase } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-discovery";
import { scopedTempPath } from "@sentropic/h2a-runtime/scoped-temp";
import { identityKeyPaths } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { shouldUseCentralMcp, canonicalCentralRoot } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-policy";
import { ensureCentralForShim } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-start";
import { enroll } from "../../h2a-runtime/dist/registry.js";
import { createLocalStore } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/store";
import { qualifiedEnvironment, qualificationRoot, assertQualifiedPath } from "./helpers/qual-env.js";
import { qualifiedShim, fixtureQualification, initialize as fixtureInitialize } from "./helpers/mh-l1-shim.js";
import { describeCatalogue } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/catalogue';
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/tools';
import { nativeQualificationRoot, nativeTestEnvironment } from './helpers/native-isolation.js';

// Exact fixture clients exercise routing without qualifying any release Claude.
const testManifest = { ...fixtureQualification, clients: [
  ...fixtureQualification.clients,
  { ...fixtureQualification.clients[0], host: "codex", name: "fixture-codex" },
  ...[["r6-default-gate", "1"], ["real-sdk-client", "1.0.0"], ["test-client", "1"]]
    .map(([name, version]) => ({ ...fixtureQualification.clients[0], name, version, protocolVersions: ["2025-06-18", "2025-11-25"] }))
] };
const shimDirectory = mkdtempSync(join(tmpdir(), "mh-l1-qualified-"));
const bin = qualifiedShim(join(shimDirectory, "light"), testManifest);
test.after(() => rmSync(shimDirectory, { recursive: true, force: true }));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function fixture({ temporary = true, native = false } = {}) {
  const base = native ? nativeQualificationRoot : temporary ? tmpdir() : join(qualificationRoot, "mcp-attachment-tests");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "case-"));
  for (const name of ["home", "runtime", "config", "repo-a", "repo-b"]) mkdirSync(join(dir, name), { mode: 0o700 });
  const root = join(dir, "state");
  const runtimeBase = join(dir, "runtime");
  const qualified = native ? nativeTestEnvironment(dir, {
    PATH: process.env.PATH, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '--max-old-space-size=256',
    XDG_RUNTIME_DIR: runtimeBase, XDG_STATE_HOME: join(dir, 'xdg-state'),
    XDG_CONFIG_HOME: join(dir, 'xdg-config'), XDG_CACHE_HOME: join(dir, 'xdg-cache'),
    CODEX_HOME: join(dir, 'codex'), H2A_NATIVE_SOCKET: join(dir, 'unused-native.sock')
  }) : qualifiedEnvironment(dir);
  if (native) for (const key of ['XDG_CACHE_HOME', 'CODEX_HOME']) mkdirSync(qualified[key], { recursive: true, mode: 0o700 });
  const env = { ...qualified, H2A_ROOT: root, H2A_MCP_CENTRAL: "1" };
  return { dir, root, runtimeBase, env, cleanup() { rmSync(dir, { recursive: true, force: true }); } };
}
function isOwnedProcessRunning(identity) {
  assert.ok(Number.isSafeInteger(identity.pid) && identity.pid > 1 && identity.pid !== process.pid);
  assert.ok(Number.isSafeInteger(identity.startTime));
  let raw;
  try { raw = readFileSync(`/proc/${identity.pid}/stat`, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return false; throw error; }
  const fields = raw.slice(raw.lastIndexOf(') ') + 2).split(' ');
  return Number(fields[19]) === identity.startTime && fields[0] !== 'Z';
}
async function waitForOwnedDaemonExit(identity, timeoutMs = 10_000) {
  if (!identity) return;
  const deadline = performance.now() + timeoutMs;
  while (isOwnedProcessRunning(identity) && performance.now() < deadline) await delay(25);
  assert.equal(isOwnedProcessRunning(identity), false, `the recorded fixture daemon (pid=${identity.pid}) must finish before state removal`);
}
function readOwnedCentralIdentities(runtimeBase) {
  const dir = join(runtimeBase, 'h2a-mcp-central');
  const found = [];
  for (const [file, pick] of [
    ['marker.json', doc => doc?.processIdentity],
    ['startup-reservation.json', doc => doc?.candidateIdentity]
  ]) {
    try {
      const id = pick(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (id && Number.isSafeInteger(id.pid) && id.pid > 1 && id.pid !== process.pid && Number.isSafeInteger(id.startTime)) {
        found.push(id);
      }
    } catch {}
  }
  return found;
}
function dedupeIdentities(identities) {
  const list = Array.isArray(identities) ? identities : [identities];
  const seen = new Map();
  for (const id of list) {
    if (!id) continue;
    seen.set(`${id.pid}:${id.startTime}`, id);
  }
  return [...seen.values()];
}
async function cleanupOwnedDaemon(f, identities, timeoutMs = 15_000) {
  // Only the PID/start-time pairs returned by this fixture's own daemons are
  // observed. A stop acknowledgement may precede their final filesystem writes.
  for (const identity of dedupeIdentities(identities)) {
    await waitForOwnedDaemonExit(identity, timeoutMs);
  }
  f.cleanup();
}
async function stopAndCleanupOwnedDaemons(f, runtimeBase, recorded = []) {
  const known = new Map();
  const remember = list => {
    for (const id of dedupeIdentities(list)) known.set(`${id.pid}:${id.startTime}`, id);
  };
  remember(recorded);
  remember(readOwnedCentralIdentities(runtimeBase));
  const centralDir = join(runtimeBase, 'h2a-mcp-central');
  const stopDeadline = performance.now() + 15_000;
  let stopConfirmed = false;
  while (performance.now() < stopDeadline) {
    remember(readOwnedCentralIdentities(runtimeBase));
    const hasMarker = existsSync(join(centralDir, 'marker.json'));
    const anyRunning = [...known.values()].some(isOwnedProcessRunning);
    if (!hasMarker && !anyRunning) break;
    if (!stopConfirmed && (hasMarker || anyRunning)) {
      let stopped;
      try { stopped = await centralOperator("stop", { runtimeBase }); } catch {}
      if (stopped?.stopped === true) stopConfirmed = true;
    }
    remember(readOwnedCentralIdentities(runtimeBase));
    if (![...known.values()].some(isOwnedProcessRunning)) break;
    await delay(100);
  }
  await cleanupOwnedDaemon(f, [...known.values()], 15_000);
}
test('fixture cleanup waits for its recorded daemon to finish late writes before removing private state', async () => {
  const f=fixture(), admission=new URL('../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/handover/admission.js',import.meta.url).href;
  const source=`import fs from 'node:fs';import {currentIdentity} from ${JSON.stringify(admission)};
    console.log(JSON.stringify(currentIdentity()));
    setTimeout(()=>fs.writeFileSync(${JSON.stringify(join(f.dir,'late-output'))},'finished'),500);`;
  const child=spawn(process.execPath,['--input-type=module','-e',source],{env:f.env,cwd:f.dir,stdio:['ignore','pipe','pipe']});
  const closed=once(child,'close');let errors='';child.stderr.on('data',bytes=>{errors+=bytes;});
  try {
    const [bytes]=await once(child.stdout,'data');
    const identity=JSON.parse(bytes.toString());
    assert.equal(identity.pid,child.pid,'the identity belongs to the child this fixture started');
    await cleanupOwnedDaemon(f,identity);
    assert.equal((await closed)[0],0,errors);
    assert.equal(existsSync(f.dir),false);
  } finally {
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
    await closed;f.cleanup();
  }
});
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
  const notifications = [];
  reader.on("line", line => {
    const frame = JSON.parse(line);
    const handler = pending.get(frame.id);
    if (handler) { pending.delete(frame.id); handler(frame); }
    else notifications.push(frame);
  });
  return { notifications, call(method, params, timeout = 12_000) {
    if (method === "initialize" && params === undefined) params = fixtureInitialize.params;
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`RPC ${method} timed out`)); }, timeout);
      pending.set(id, frame => { clearTimeout(timer); resolve(frame); });
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n");
    });
  }, close() { reader.close(); input.end(); } };
}
function connect(f, url, repo, conversation, ensure) {
  const input = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  const flags = { host: "claude", "auto-open": "true" };
  const channel = rpcChannel(input, output);
  const running = bridgeCentralMcpStdio({ endpoint: url, runtimeBase: f.runtimeBase, stdin: input, stdout: output, signal: controller.signal, ensure,
    attachment: captureCentralAttachment(f.root, repo, flags, { ...f.env, CLAUDE_CODE_SESSION_ID: conversation }) });
  return { ...channel, async close() { controller.abort(); channel.close(); await running; output.end(); } };
}
async function ready(channel) {
  const end = Date.now() + 15_000;
  while (Date.now() < end) {
    const response = await channel.call("tools/call", { name: "h2a_identity_status", arguments: {} });
    if (!response.error) {
      const status = JSON.parse(response.result.content[0].text);
      if (status.state === "identity_ready") return status;
      if (status.state === "identity_failed") throw new Error(JSON.stringify(status));
    }
    await delay(100);
  }
  throw new Error("identity never became ready");
}
const bindings = root => readFileSync(join(root, "identity", "bindings.jsonl"), "utf8").trim().split("\n").filter(Boolean);

// Fault-injection backends must speak the MH-L2 signed transport: mint a real
// v2 authority into the fixture namespace, publish its marker where the bridge
// reads it, and serve the faulty application logic behind createAuthenticatedServer.
async function signedFixtureBackend(f, fetch) {
  const directory = join(f.runtimeBase, "h2a-mcp-central");
  mkdirSync(directory, { mode: 0o700 });
  const authority = await prepareAuthority({ directory, root: f.root, physicalPrefix: f.dir, frame: currentIdentity() });
  const marker = { ...fixtureMarker(), namespaceId: authority.domain.namespaceId, prefixId: authority.domain.prefixId,
    root: f.root, stateDirectory: authority.stateDirectory, uid: process.getuid(),
    authKeyReference: authority.authKeyReference, generation: randomUUID() };
  const auth = new ConnectionAuthentication(marker, authority.rootKey);
  const server = createAuthenticatedServer(auth, request => new URL(request.url).pathname === '/_h2a-central/catalogue'
    ? jsonResponse({ ...describeCatalogue(JSON.parse(JSON.stringify(H2A_CLI_MCP_TOOL_DESCRIPTORS))), revision: 1 }) : fetch(request));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  marker.endpoint = `http://127.0.0.1:${server.address().port}/mcp`;
  writeFileSync(join(directory, "marker.json"), JSON.stringify(marker), { mode: 0o600 });
  return { server, url: marker.endpoint, marker };
}
const jsonResponse = (body, session) => new Response(JSON.stringify(body),
  { headers: { "content-type": "application/json", ...(session ? { "mcp-session-id": session } : {}) } });
const sseResponse = () => new Response(": connected\n\n", { headers: { "content-type": "text/event-stream" } });

const codexInitialize = { ...fixtureInitialize.params, clientInfo: { ...fixtureInitialize.params.clientInfo, name: "fixture-codex" } };
function seedCodexThreads(f) {
  const sessions = join(f.env.CODEX_HOME, "sessions");
  mkdirSync(sessions, { recursive: true });
  for (const repo of ["repo-a", "repo-b"]) {
    const payload = { cwd: join(f.dir, repo), id: "fixture-" + repo };
    writeFileSync(join(sessions, repo + ".jsonl"), JSON.stringify({ payload }));
  }
}

async function startWakeDaemon(f, env, children, onStderr) {
  let stderr = '';
  const daemon = spawn(process.execPath, [bin, "mcp-central-serve", "--root", f.root], {
    env: { ...f.env, ...env }, cwd: f.env.HOME, stdio: ["ignore", "ignore", "pipe"]
  });
  children.push(daemon);
  daemon.stderr.on("data", data => { stderr += data.toString(); onStderr(data.toString()); });
  const markerPath = join(f.runtimeBase, "h2a-mcp-central", "marker.json");
  const deadline = Date.now() + 5000;
  while (!existsSync(markerPath) && Date.now() < deadline && daemon.exitCode === null) await delay(25);
  assert.ok(existsSync(markerPath), "fixture daemon must publish its marker: " + stderr);
  assert.equal(JSON.parse(readFileSync(markerPath, "utf8")).pid, daemon.pid);
}

async function nativeWakeSocket(socketPath, session) {
  const requests = [];
  const sockets = new Set();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const reader = createInterface({ input: socket });
    reader.on("line", line => {
      const request = JSON.parse(line);
      requests.push(request);
      let result;
      switch (request.operation) {
        case "ping": result = { protocolVersion: 1, generation: "wake-fixture", hostPid: process.pid }; break;
        case "list": result = [{ id: session, status: "running" }]; break;
        case "acquire-controller-if-no-recent-human": result = { role: "controller", id: session, generation: "wake-fixture", incarnation: "1", controllerId: request.params.controllerId, epoch: 1 }; break;
        case "write": result = { ok: true }; break;
        case "release-controller": result = { controlled: false, controllerEpoch: 1 }; break;
        default: throw new Error(`unexpected native wake operation: ${request.operation}`);
      }
      socket.write(JSON.stringify({ version: 1, id: request.id, ok: true, result }) + "\n");
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
  chmodSync(socketPath, 0o600);
  return { requests, async close() { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); } };
}

for (const wake of ["auto", "local-tmux"])
  test(`R20 ${wake} wake probes and submits only on the client tmux socket with identical pane IDs`, async () => {
    const f = fixture({ native: true });
    seedCodexThreads(f);
    const children = [];
    const tmuxSockets = [];
    let channel;
    let stderr = "";
    const daemonSocket = join(f.dir, "d.sock");
    const clientSocket = join(f.dir, "c.sock");
    const callsPath = join(f.dir, "tmux-calls.jsonl");
    const tools = join(f.dir, "tools");
    mkdirSync(tools);
    // Run real tmux, recording the environment used by both probes and writes.
    writeFileSync(join(tools, "tmux"), `#!${process.execPath}\nimport { appendFileSync } from "node:fs";\nimport { spawnSync } from "node:child_process";\nappendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ tmux: process.env.TMUX, args: process.argv.slice(2) }) + "\\n");\nconst r = spawnSync("/usr/bin/tmux", process.argv.slice(2), { env: process.env, stdio: "inherit" });\nprocess.exit(r.status ?? 1);\n`, { mode: 0o700 });
    const tmux = (socket, ...args) => execFileSync("/usr/bin/tmux", ["-S", socket, ...args], { env: f.env, encoding: "utf8" });
    try {
      for (const socket of [daemonSocket, clientSocket]) {
        tmux(socket, "-f", "/dev/null", "new-session", "-d", "-s", "wake", "/bin/sh -c 'while IFS= read -r line; do printf \"received:%s\\n\" \"$line\"; done'");
        tmuxSockets.push(socket);
      }
      const pane = tmux(clientSocket, "display-message", "-p", "-t", "wake", "#{pane_id}").trim();
      assert.equal(tmux(daemonSocket, "display-message", "-p", "-t", "wake", "#{pane_id}").trim(), pane);
      await startWakeDaemon(f, { PATH: tools + ":" + f.env.PATH, TMUX: daemonSocket + ",123,0", TMUX_PANE: pane }, children, text => { stderr += text; });
      const shim = spawn(process.execPath, [bin, "mcp-serve", "--host", "codex", "--auto-open", "--wake", wake], {
        env: {
          ...f.env,
          TMUX: clientSocket + ",456,0",
          TMUX_PANE: pane,
          H2A_NATIVE_PRESENCE_NAME: "codex-r20",
          H2A_NATIVE_PRESENCE_BINDING: "codex:11111111-1111-4111-8111-111111111111",
          H2A_NATIVE_PTY_SESSION: "h2a-codex-r20",
          H2A_NOTIFY_INTERVAL_MS: "25"
        },
        cwd: join(f.dir, "repo-a"), stdio: ["pipe", "pipe", "pipe"]
      });
      children.push(shim);
      channel = rpcChannel(shim.stdin, shim.stdout);
      assert.ok((await channel.call("initialize", codexInitialize)).result);
      const status = await ready(channel);
      const sent = await channel.call("tools/call", { name: "h2a_send", arguments: { to: status.instance, message: "r20-socket-probe" } });
      assert.equal(sent.error, undefined, JSON.stringify(sent));
      assert.equal(sent.result.isError, false);
      const deadline = Date.now() + 5000;
      while (!stderr.includes("inbox-wake: 1 new envelope(s) → drive ok") && Date.now() < deadline) await delay(25);
      assert.match(stderr, /inbox-wake: 1 new envelope\(s\) → drive ok/);
      const calls = readFileSync(callsPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
        .filter(call => ["display-message", "list-clients", "send-keys"].includes(call.args[0]));
      assert.ok(calls.some(call => call.args[0] === "display-message"), "activity probe is exercised");
      assert.ok(calls.some(call => call.args[0] === "list-clients"), "client activity probe is exercised");
      assert.ok(calls.some(call => call.args[0] === "send-keys" && call.args.includes("-l")), "literal injection is exercised");
      assert.ok(calls.some(call => call.args[0] === "send-keys" && call.args.at(-1) === "Enter"), "submit is exercised");
      assert.ok(calls.every(call => call.tmux === clientSocket + ",456,0"), `every probe and injection must use the client socket, never the daemon socket: ${JSON.stringify(calls)}`);
      assert.match(tmux(clientSocket, "capture-pane", "-p", "-t", pane).replaceAll("\n", ""), /received:.*\] h2a inbox has pending mail\./);
      assert.doesNotMatch(tmux(daemonSocket, "capture-pane", "-p", "-t", pane), /\[h2a from=|h2a inbox has pending mail/);
    } finally {
      channel?.close();
      for (const child of children.reverse()) if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
      for (const socket of tmuxSockets) tmux(socket, "kill-server");
      f.cleanup();
    }
  });

for (const wake of ["auto", "native", "local-tmux"])
  test(`R21 ${wake} wake inventories and writes only the client native socket with identical session names`, async () => {
    const f = fixture({ native: true });
    seedCodexThreads(f);
    const children = [];
    const hosts = [];
    let channel;
    let stderr = "";
    const daemonSocket = join(f.dir, "d.sock");
    const clientSocket = join(f.dir, "c.sock");
    const session = "h2a-same-session";
    try {
      enroll({ id: session, tool: "codex", kind: "local-native", cwd: f.dir, tmuxSession: session, source: "run", sessionClass: "human" }, join(f.env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a", "registry.json"));
      const daemonHost = await nativeWakeSocket(daemonSocket, session); hosts.push(daemonHost);
      const clientHost = await nativeWakeSocket(clientSocket, session); hosts.push(clientHost);
      await startWakeDaemon(f, { H2A_NATIVE_SOCKET: daemonSocket, H2A_NATIVE_TARGET_SESSION: session, H2A_NATIVE_PTY_SESSION: session }, children, text => { stderr += text; });
      const shim = spawn(process.execPath, [bin, "mcp-serve", "--host", "codex", "--auto-open", "--wake", wake], {
        env: {
          ...f.env,
          H2A_NATIVE_SOCKET: clientSocket,
          H2A_NATIVE_TARGET_SESSION: session,
          H2A_NATIVE_PTY_SESSION: session,
          H2A_NATIVE_PRESENCE_NAME: "codex-r21",
          H2A_NATIVE_PRESENCE_BINDING: "codex:11111111-1111-4111-8111-111111111111",
          H2A_NOTIFY_INTERVAL_MS: "25"
        },
        cwd: join(f.dir, "repo-a"), stdio: ["pipe", "pipe", "pipe"]
      });
      children.push(shim);
      channel = rpcChannel(shim.stdin, shim.stdout);
      assert.ok((await channel.call("initialize", codexInitialize)).result);
      const status = await ready(channel);
      const sent = await channel.call("tools/call", { name: "h2a_send", arguments: { to: status.instance, message: "r21-socket-probe" } });
      assert.equal(sent.error, undefined, JSON.stringify(sent));
      assert.equal(sent.result.isError, false);
      const deadline = Date.now() + 5000;
      while (!stderr.includes("inbox-wake: 1 new envelope(s) → drive ok") && Date.now() < deadline) await delay(25);
      assert.match(stderr, /inbox-wake: 1 new envelope\(s\) → drive ok/);
      assert.deepEqual(daemonHost.requests, [], "daemon socket must receive neither inventory nor wake writes");
      assert.deepEqual(clientHost.requests.map(request => request.operation), ["ping", "list", "acquire-controller-if-no-recent-human", "write", "release-controller"]);
      const write = clientHost.requests.find(request => request.operation === "write");
      assert.equal(write.params.lease.id, session);
      assert.match(write.params.data, /\] h2a inbox has pending mail\.\r$/);
    } finally {
      channel?.close();
      for (const child of children.reverse()) if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
      for (const host of hosts) await host.close();
      f.cleanup();
    }
  });

test("qualification guards reject paths resolving outside .qual-tmp", () => {
  for (const home of new Set([homedir(), userInfo().homedir])) {
    assert.throws(() => assertQualifiedPath(home), /escapes .qual-tmp/);
    assert.throws(() => qualifiedEnvironment(home), /escapes .qual-tmp/);
  }
});

test("R6 Claude defaults to central without configuration and preserves the exact incident bytes", async () => {
  const f = fixture();
  const env = { ...f.env, CLAUDE_CODE_SESSION_ID: "r6-default-gate" };
  delete env.H2A_MCP_CENTRAL;
  const repo = join(f.dir, "repo-a");
  const path = join(repo, ".mcp.json");
  const original = readFileSync(resolve("packages/h2a/test/fixtures/pilot-mcp.json.pre-incident"));
  const hash = "4cb2e5d3186cb16665c91b69f7e93be1d9bc9eda61b5bab8a7adfcea8eb50f41";
  assert.equal(createHash("sha256").update(original).digest("hex"), hash);
  writeFileSync(path, original, { mode: 0o640 });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "add", ".mcp.json"]);
  const before = statSync(path, { bigint: true });
  const gitStatus = () => execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" });
  const beforeStatus = gitStatus();
  const beforeFiles = readdirSync(repo);
  const client = new Client({ name: "r6-default-gate", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, "mcp-serve", "--host", "claude"], env, cwd: repo, stderr: "pipe" });
  try {
    await client.connect(transport);
    assert.ok((await client.listTools()).tools.length);
    // initialize/tools-list are local in v7. Observe an admitted call before
    // testing daemon state; retain all original project-byte/metadata oracles.
    assert.ok((await client.callTool({ name: 'h2a_identity_status', arguments: {} })).content);
    const status = await centralOperator("status", { runtimeBase: f.runtimeBase });
    assert.equal(status.running, true, "Claude starts central by default when configuration is absent");
    assert.equal(status.protocol, 2);
    assert.equal(status.root, f.root);
    assert.equal(status.attachments, 1);
    assert.deepEqual(readFileSync(path), original);
    const after = statSync(path, { bigint: true });
    assert.deepEqual([after.mode, after.ino, after.mtimeNs, after.ctimeNs], [before.mode, before.ino, before.mtimeNs, before.ctimeNs]);
    assert.equal(gitStatus(), beforeStatus);
    assert.deepEqual(readdirSync(repo), beforeFiles);
    console.log(`R6 default Claude: protocol=2 attachments=1 bytesEqual=true metadataEqual=true gitStatusEqual=true sha256=${hash}`);
  } finally {
    await client.close();
    await stopAndCleanupOwnedDaemons(f, f.runtimeBase);
  }
});

test("R3 unqualified v1 connector leaves live central attachments unchanged with an inherited Claude ID", async () => {
  const f = fixture();
  let server;
  let child;
  let channel;
  try {
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { H2A_MCP_CENTRAL_ENDPOINT: await endpoint() } });
    const before = (await centralOperator("status", { runtimeBase: f.runtimeBase })).attachments;
    for (const hostArgs of [[], ["--host", "claude"]]) {
      child = spawn(process.execPath, [bin, "mcp-central-connect", ...hostArgs, "--auto-open", "--endpoint", "http://127.0.0.1:1/mcp", "--runtime-base", f.runtimeBase], {
        env: { ...f.env, CLAUDE_CODE_SESSION_ID: "r3-inherited-conversation" }, cwd: join(f.dir, "repo-a"), stdio: ["pipe", "pipe", "pipe"]
      });
      channel = rpcChannel(child.stdin, child.stdout);
      assert.ok((await channel.call("initialize")).result);
      if (hostArgs.length) await ready(channel);
      const attached = (await centralOperator("status", { runtimeBase: f.runtimeBase })).attachments;
      assert.equal(attached, before + (hostArgs.length ? 1 : 0), hostArgs.length ? "explicit Claude host creates one central attachment" : "no host must remain stdio even with a native Claude ID and live marker");
      channel.close();
      child.kill("SIGTERM");
      await once(child, "exit");
      child = undefined;
    }
  } finally {
    channel?.close();
    if (child && child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
    await server?.stop();
    f.cleanup();
  }
});

for (const configState of ["invalid JSON", "unreadable"])
  for (const host of [undefined, "codex", "agy"])
    test(`R18 v1 ${host ?? "unqualified"} connector selects stdio before reading ${configState} central configuration`, async () => {
      const f = fixture();
      const configDir = join(f.env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a");
      mkdirSync(configDir, { recursive: true });
      const configPath = join(configDir, "config.json");
      writeFileSync(configPath, configState === "invalid JSON" ? "{invalid" : '{"h2a":{"central":{"enabled":true}}}');
      if (configState === "unreadable") chmodSync(configPath, 0o000);
      const client = new Client({ name: "r18-stdio-regression", version: "1" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [bin, "mcp-central-connect", ...(host ? ["--host", host] : []), "--endpoint", "http://127.0.0.1:1/mcp", "--runtime-base", f.runtimeBase],
        env: { ...f.env, CLAUDE_CODE_SESSION_ID: "r18-inherited-conversation" },
        cwd: join(f.dir, "repo-a"), stderr: "pipe"
      });
      let stderr = "";
      try {
        const connecting = client.connect(transport);
        transport.stderr?.on("data", data => { stderr += data.toString(); });
        await assert.doesNotReject(connecting, `stdio must ignore central configuration: ${configState}, host=${host ?? "absent"}`);
        assert.ok((await client.listTools()).tools.some(tool => tool.name === "h2a_identity_status"));
        assert.equal(existsSync(join(f.runtimeBase, "h2a-mcp-central")), false, "stdio selection must not discover or start a central daemon");
        assert.doesNotMatch(stderr, /cannot read central configuration/);
      } finally {
        await client.close();
        chmodSync(configPath, 0o600);
        f.cleanup();
      }
    });

for (const terminal of ["native", "tmux"])
  test(`R19 manual daemon ${terminal} launcher context never becomes the target of a client without terminal context`, async () => {
    // A short socket path exercises unresolved native delivery on every host.
    const f = fixture({ native: true });
    seedCodexThreads(f);
    const children = [];
    let channel;
    let stderr = "";
    const readyFile = join(f.dir, "launcher-ready.json");
    const launcherContext = {
      TMUX: join(f.dir, "unused-tmux.sock") + ",123,0", TMUX_PANE: "%42",
      ...(terminal === "native" ? { H2A_NATIVE_TARGET_SESSION: "daemon-launcher", H2A_NATIVE_PTY_SESSION: "daemon-launcher", H2A_NATIVE_SOCKET: join(f.dir, "unused-native.sock") } : {}),
      H2A_MCP_READY_FILE: readyFile, H2A_MCP_READY_NONCE: "01234567-89ab-4cde-8f01-23456789abcd"
    };
    try {
      const daemon = spawn(process.execPath, [bin, "mcp-central-serve", "--root", f.root], {
        env: { ...f.env, ...launcherContext }, cwd: f.env.HOME, stdio: ["ignore", "ignore", "pipe"]
      });
      children.push(daemon);
      daemon.stderr.on("data", data => { stderr += data.toString(); });
      const markerPath = join(f.runtimeBase, "h2a-mcp-central", "marker.json");
      const deadline = Date.now() + 5000;
      while (!existsSync(markerPath) && Date.now() < deadline && daemon.exitCode === null) await delay(25);
      assert.ok(existsSync(markerPath), stderr);
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      assert.equal(marker.pid, daemon.pid, "only the daemon started by this fixture may be used");
      // Option A requires non-Claude central attachments to carry a valid native launch
      // binding (H2A_NATIVE_PRESENCE_NAME/BINDING + H2A_NATIVE_PTY_SESSION=h2a-*).
      // Verify daemon-launcher isolation on:
      // 1) a Claude client with zero terminal context (launchContext stays undefined),
      // 2) a Codex client with only its own binding (no daemon tmux/target/socket leaked),
      // 3) an owned client preserving its own native/tmux terminal context.
      const bareClaude = spawn(process.execPath, [bin, "mcp-serve", "--host", "claude", "--auto-open"], {
        env: { ...f.env, CLAUDE_CODE_SESSION_ID: "r19-bare-claude" }, cwd: join(f.dir, "repo-a"), stdio: ["pipe", "pipe", "pipe"]
      });
      children.push(bareClaude);
      const bareClaudeChannel = rpcChannel(bareClaude.stdin, bareClaude.stdout);
      try {
        assert.ok((await bareClaudeChannel.call("initialize", fixtureInitialize.params)).result);
        const bareStatus = await ready(bareClaudeChannel);
        const barePresence = readdirSync(join(f.root, "presence")).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(f.root, "presence", name), "utf8")));
        assert.equal(barePresence.length, 1);
        assert.equal(barePresence[0].instance, bareStatus.instance);
        assert.equal(barePresence[0].launchContext, undefined, "client must not publish daemon-launcher native/tmux ownership");
        assert.equal(existsSync(readyFile), false, "daemon-launcher readiness challenge must not be acknowledged by a client");
      } finally { bareClaudeChannel.close(); }

      const shim = spawn(process.execPath, [bin, "mcp-serve", "--host", "codex", "--auto-open", "--wake", "auto"], {
        env: {
          ...f.env,
          H2A_NATIVE_PRESENCE_NAME: "codex-r19",
          H2A_NATIVE_PRESENCE_BINDING: "codex:11111111-1111-4111-8111-111111111111",
          H2A_NATIVE_PTY_SESSION: "h2a-r19-client",
          H2A_NOTIFY_INTERVAL_MS: "25"
        },
        cwd: join(f.dir, "repo-a"), stdio: ["pipe", "pipe", "pipe"]
      });
      children.push(shim);
      channel = rpcChannel(shim.stdin, shim.stdout);
      assert.ok((await channel.call("initialize", codexInitialize)).result);
      const status = await ready(channel);
      const presence = readdirSync(join(f.root, "presence")).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(f.root, "presence", name), "utf8"))).find(record => record.instance === status.instance);
      assert.ok(presence);
      assert.equal(presence.launchContext?.tmux, undefined, "client must not inherit daemon-launcher tmux context");
      assert.deepEqual(presence.launchContext?.nativePty, { session: "h2a-r19-client" }, "client keeps only its own binding session, never daemon-launcher");
      assert.equal(existsSync(readyFile), false, "daemon-launcher readiness challenge must not be acknowledged by a client");
      const sent = await channel.call("tools/call", { name: "h2a_send", arguments: { to: status.instance, message: "r19-isolation-probe" } });
      assert.ok(sent.result, JSON.stringify(sent));
      assert.equal(sent.result.isError, false);
      await delay(250);
      assert.doesNotMatch(stderr, /drive\[native-pty\]/, "a client without a wake target must never drive the daemon launcher context");
      assert.doesNotMatch(stderr, /daemon-launcher|%42/);

      const ownedShim = terminal === "native"
        ? spawn(process.execPath, [bin, "mcp-serve", "--host", "codex", "--auto-open"], {
            env: {
              ...f.env,
              H2A_NATIVE_PRESENCE_NAME: "codex-r19-owned",
              H2A_NATIVE_PRESENCE_BINDING: "codex:22222222-2222-4222-8222-222222222222",
              H2A_NATIVE_PTY_SESSION: "h2a-client-owned"
            },
            cwd: join(f.dir, "repo-b"), stdio: ["pipe", "pipe", "pipe"]
          })
        : spawn(process.execPath, [bin, "mcp-serve", "--host", "claude", "--auto-open"], {
            env: { ...f.env, CLAUDE_CODE_SESSION_ID: "r19-owned-claude", TMUX: launcherContext.TMUX, TMUX_PANE: "%84" },
            cwd: join(f.dir, "repo-b"), stdio: ["pipe", "pipe", "pipe"]
          });
      children.push(ownedShim);
      const ownedChannel = rpcChannel(ownedShim.stdin, ownedShim.stdout);
      try {
        assert.ok((await ownedChannel.call("initialize", terminal === "native" ? codexInitialize : fixtureInitialize.params)).result);
        const owned = await ready(ownedChannel);
        const record = readdirSync(join(f.root, "presence")).map(name => JSON.parse(readFileSync(join(f.root, "presence", name), "utf8"))).find(record => record.instance === owned.instance);
        assert.deepEqual(terminal === "native" ? record.launchContext.nativePty : record.launchContext.tmux, terminal === "native" ? { session: "h2a-client-owned" } : { session: "", pane: "%84" }, "client's own terminal context is preserved");
        assert.equal(record.launchContext.cwd, join(f.dir, "repo-b"), "terminal context uses the client's workspace");
      } finally { ownedChannel.close(); }
    } finally {
      channel?.close();
      for (const child of children.reverse()) if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
      f.cleanup();
    }
  });

test("missing systemd runtime chooses a workspace-scoped fallback", () => {
  assert.equal(runtimeBase({}, {}, () => false), scopedTempPath(process.cwd(), "mcp-central", ""));
  assert.equal(runtimeBase({}, { XDG_RUNTIME_DIR: "/private/test/runtime" }, () => false), "/private/test/runtime");
});

test("an HTTP attachment with unknown liveness is quarantined past its lease until explicit disconnect", { timeout: 5000 }, async () => {
  const f = fixture();
  let server;
  try {
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: {}, idleTimeoutMs: 100, sessionLeaseMs: 100 });
    const marker = JSON.parse(readFileSync(server.markerPath, "utf8"));
    const response = await authenticatedHttpRequest(server.markerPath, marker, server.endpoint, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "orphan-fixture", version: "1" } } }) });
    assert.equal(response.status, 200);
    await response.text();
    assert.equal((await centralOperator("status", { runtimeBase: f.runtimeBase })).attachments, 1);
    await delay(250);
    assert.equal((await centralOperator('status', { runtimeBase: f.runtimeBase })).attachments, 1, 'lease expiry cannot prove shim death');
    const disconnected = await authenticatedHttpRequest(server.markerPath, marker, server.endpoint, { method: 'DELETE',
      headers: { 'mcp-session-id': response.headers.get('mcp-session-id') } });
    assert.equal(disconnected.status, 200);
    await Promise.race([server.closed, delay(2500).then(() => { throw new Error("idle shutdown did not happen after disconnect"); })]);
    assert.equal(existsSync(server.markerPath), false);
  } finally { await server?.stop(); f.cleanup(); }
});

test("two attached repos route Track and h2a_run to their own workspace, sharing only state", { timeout: 30_000 }, async () => {
  // h2a_run intentionally refuses OS-global temporary workspaces. This case
  // owns a mkdtemp directory beneath the repo qualification root instead.
  const f = fixture({ temporary: false });
  let server;
  const channels = [];
  try {
    const url = await endpoint();
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { H2A_MCP_CENTRAL_ENDPOINT: url }, runExecutor: request => ({ workspace: request.workspace }) });
    for (const name of ["repo-a", "repo-b"]) {
      const repo = join(f.dir, name);
      const io = { cwd: repo, out() {}, err() {} };
      assert.equal(runTrackCli(["init"], io), 0);
      writeFileSync(join(repo, "BRANCH.md"), `# Feature: ${name} — ${name}\n\n## Plan / Todo (lot-based)\n- [ ] **Lot 1 — ${name} only**\n`);
      assert.equal(runTrackCli(["branch", "import", "BRANCH.md", "--commit", "fixture"], io), 0);
      const channel = connect(f, url, repo, `conversation-${name}`);
      channels.push(channel);
      assert.ok((await channel.call("initialize")).result);
      await ready(channel);
      const track = await channel.call("tools/call", { name: "track_query", arguments: { baselineCommit: "fixture" } });
      assert.match(JSON.stringify(track), new RegExp(`${name} only`));
      assert.doesNotMatch(JSON.stringify(track), new RegExp(`${name === "repo-a" ? "repo-b" : "repo-a"} only`));
      const run = await channel.call("tools/call", { name: "h2a_run", arguments: { profile: "claude", name: `fixture-${name}`, workspace: repo, prompt: "fixture", background: true } });
      assert.ok(run.result, JSON.stringify(run));
      assert.equal(JSON.parse(run.result.content[0].text).workspace, repo);
      const wrong = await channel.call("tools/call", { name: "h2a_run", arguments: { profile: "claude", name: "cross-root", workspace: join(f.dir, name === "repo-a" ? "repo-b" : "repo-a"), prompt: "fixture", background: true } });
      assert.match(JSON.stringify(wrong), /startup workspace/);
    }
    assert.equal(bindings(f.root).length, 2);
    assert.equal(existsSync(join(f.dir, "repo-a", ".mcp.json")), false);
    assert.equal(existsSync(join(f.dir, "repo-b", ".h2a-schema.json")), false);
  } finally { await Promise.all(channels.map(channel => channel.close())); await server?.stop(); f.cleanup(); }
});

test("a live shim survives central token rotation with the same identity and no added binding", { timeout: 30_000 }, async () => {
  const f = fixture();
  let first, second, channel;
  try {
    const url = await endpoint();
    first = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { H2A_MCP_CENTRAL_ENDPOINT: url } });
    channel = connect(f, url, join(f.dir, "repo-a"), "stable-conversation");
    await channel.call("initialize");
    const before = await ready(channel);
    const count = bindings(f.root).length;
    await first.stop();
    first = undefined;
    second = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { H2A_MCP_CENTRAL_ENDPOINT: url } });
    const after = await ready(channel);
    assert.equal(after.instance, before.instance);
    assert.equal(bindings(f.root).length, count);
  } finally { await channel?.close(); await second?.stop(); await first?.stop(); f.cleanup(); }
});

test("resume with a missing signing key fails closed without minting another binding", { timeout: 30_000 }, async () => {
  const f = fixture();
  let first, second, channel;
  try {
    const url = await endpoint();
    first = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { H2A_MCP_CENTRAL_ENDPOINT: url } });
    channel = connect(f, url, join(f.dir, "repo-a"), "missing-resume-key");
    await channel.call("initialize");
    const before = await ready(channel);
    await first.stop();
    first = undefined;
    const key = identityKeyPaths(f.root, before.instance).privateKeyPath;
    rmSync(key);
    second = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { H2A_MCP_CENTRAL_ENDPOINT: url } });
    await assert.rejects(ready(channel), /identity_failed/);
    assert.equal(bindings(f.root).length, 1);
    assert.equal(existsSync(key), false, "resume must not recreate the missing key");
  } finally { await channel?.close(); await second?.stop(); await first?.stop(); f.cleanup(); }
});

test("a lost mutation reply is outcome_unknown and is never replayed during recovery", { timeout: 10_000 }, async () => {
  const f = fixture();
  let channel;
  let mutationCount = 0;
  const { server, url } = await signedFixtureBackend(f, async (request) => {
    if (request.method === "GET") {
      if (new URL(request.url).pathname.startsWith("/_h2a-central/lease/")) return jsonResponse({});
      return sseResponse();
    }
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json();
    if (rpc.params?.name === "h2a_send") {
      mutationCount++;
      // The effect happened before its reply was lost: under the signed
      // transport a reply the bridge cannot decode carries an unknown outcome.
      return new Response("{{lost-reply", { headers: { "content-type": "application/json", "mcp-session-id": "fixture-session" } });
    }
    if (rpc.method === 'initialize') return jsonResponse({ jsonrpc: '2.0', id: rpc.id, result: {
      protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } } }, 'fixture-session');
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
    return jsonResponse({ jsonrpc: "2.0", id: rpc.id, result: { tools: [] } });
  });
  try {
    channel = connect(f, url, join(f.dir, "repo-a"), "lost-mutation-reply");
    await channel.call("initialize");
    const lost = await channel.call("tools/call", { name: "h2a_send", arguments: {} });
    assert.equal(lost.error.data.code, "outcome_unknown");
    assert.equal(lost.error.data.retrySafe, false);
    assert.ok((await channel.call("tools/list")).result);
    assert.equal(mutationCount, 1);
  } finally {
    await channel?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    f.cleanup();
  }
});

test("SIGTERM of the real central leaves host stdio open and resumes the same binding", { timeout: 30_000 }, async () => {
  const f = fixture();
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "REMOTE_CLI_CONFIG_HOME"]) {
    assertQualifiedPath(f.env[key]);
    assert.ok(f.env[key].startsWith(f.dir), `${key} must be isolated under fixture dir ${f.dir}: ${f.env[key]}`);
  }
  assert.notEqual(f.env.HOME, process.env.HOME, "fixture HOME must never equal real process.env.HOME");
  assert.ok(!f.env.XDG_RUNTIME_DIR.startsWith("/run/user"), "fixture XDG_RUNTIME_DIR must never target /run/user");
  const pauseTarget = centralPausePath({ runtimeBase: f.runtimeBase });
  assertQualifiedPath(pauseTarget);
  assert.ok(pauseTarget.startsWith(f.runtimeBase), `centralPausePath must stay inside fixture runtimeBase: ${pauseTarget}`);
  const children = [];
  let channel, restartedIdentity;
  let stderr = "";
  try {
    const url = await endpoint();
    const start = async () => {
      const child = spawn(process.execPath, [bin, "mcp-central-serve", "--root", f.root], { env: { ...f.env, H2A_MCP_CENTRAL_ENDPOINT: url }, cwd: f.env.HOME, stdio: ["ignore", "ignore", "pipe"] });
      children.push(child);
      child.stderr.on("data", data => { stderr += data; });
      for (let i = 0; i < 100; i++) {
        const path = join(f.runtimeBase, "h2a-mcp-central", "marker.json");
        if (existsSync(path) && JSON.parse(readFileSync(path, "utf8")).pid === child.pid) return child;
        if (child.exitCode !== null) throw new Error(stderr);
        await delay(50);
      }
      throw new Error(`central did not start: ${stderr}`);
    };
    const first = await start();
    const shim = spawn(process.execPath, [bin, "mcp-central-connect", "--endpoint", url, "--runtime-base", f.runtimeBase, "--root", f.root, "--host", "claude", "--auto-open"], { env: { ...f.env, CLAUDE_CODE_SESSION_ID: "real-stable-conversation" }, cwd: join(f.dir, "repo-a"), stdio: ["pipe", "pipe", "pipe"] });
    children.push(shim);
    shim.stderr.on("data", data => { stderr += data; });
    channel = rpcChannel(shim.stdin, shim.stdout);
    await channel.call("initialize");
    const before = await ready(channel);
    first.kill("SIGTERM");
    await once(first, "exit");
    assert.equal(shim.exitCode, null, "host stdio remains live after central SIGTERM");
    // The live shim owns recovery. A second explicit serve races its startup
    // reservation once the first recovery backoff expires under load.
    const after = await ready(channel);
    const publication = JSON.parse(readFileSync(join(f.runtimeBase, "h2a-mcp-central", "marker.json"), "utf8"));
    restartedIdentity = publication.processIdentity;
    assert.notEqual(publication.pid, first.pid);
    const reservationPath = join(publication.stateDirectory, "startup-reservation.json");
    assert.ok(existsSync(reservationPath), "the shim must own the only restart through a startup reservation");
    const reservation = JSON.parse(readFileSync(reservationPath, "utf8"));
    assert.equal(reservation.starterIdentity.pid, shim.pid);
    assert.equal(reservation.candidateIdentity.pid, publication.pid);
    assert.equal(reservation.state, "READY");
    assert.equal(after.instance, before.instance);
    assert.equal(bindings(f.root).length, 1);
    const configDir = join(f.env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), '{"h2a":{"central":{"enabled":false}}}\n');
    assert.equal((await ready(channel)).instance, before.instance, "enabled=false leaves a healthy live attachment intact");
    await centralOperator("stop", { runtimeBase: f.runtimeBase });
    await delay(100);
    assert.ok((await channel.call('tools/list')).result.tools.length, 'cached catalogue survives downtime');
    const unavailable = await channel.call("tools/call", { name: 'h2a_identity_status', arguments: {} });
    assert.equal(unavailable.error.data.code, "central_unavailable");
    assert.equal(shim.exitCode, null, "disabled live shim keeps stdio open without spawning a full runtime");
    assert.equal(bindings(f.root).length, 1);
  } finally {
    channel?.close();
    await Promise.all(children.map(async child => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); } }));
    await stopAndCleanupOwnedDaemons(f, f.runtimeBase, restartedIdentity);
  }
});

test("operator stop is authenticated, leaves shims open, and residue detection never changes files", { timeout: 20_000 }, async () => {
  const f = fixture();
  let server, channel;
  try {
    const url = await endpoint();
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: { H2A_MCP_CENTRAL_ENDPOINT: url } });
    channel = connect(f, url, join(f.dir, "repo-a"), "operator-conversation");
    await channel.call("initialize");
    await ready(channel);
    const status = await centralOperator("status", { runtimeBase: f.runtimeBase });
    assert.equal(status.attachments, 1);
    const stopped = await centralOperator("stop", { runtimeBase: f.runtimeBase });
    assert.equal(stopped.paused, true);
    await server.closed;
    assert.ok((await channel.call('tools/list')).result.tools.length, 'cached catalogue survives operator pause');
    const unavailable = await channel.call("tools/call", { name: 'h2a_identity_status', arguments: {} });
    assert.equal(unavailable.error.data.code, "central_unavailable");
    const repo = join(f.dir, "repo-a");
    execFileSync("git", ["init", "-q", repo]);
    const config = '{"mcpServers":{"h2a":{"args":["mcp-central-connect"]}}}\n';
    writeFileSync(join(repo, ".mcp.json"), config);
    writeFileSync(join(repo, ".h2a-schema.json"), "{}\n");
    execFileSync("git", ["-C", repo, "add", ".mcp.json"]);
    const before = readdirSync(repo);
    const report = centralResidueReport(repo, join(f.env.HOME, "missing-agy.json"), { codexConfig: join(f.env.HOME, "missing-codex.json") });
    assert.equal(report.reportOnly, true);
    assert.equal(report.findings.length, 2);
    assert.equal(report.findings.find(row => row.kind === "v1-central-config").tracked, true);
    assert.deepEqual(readdirSync(repo), before);
    assert.equal(readFileSync(join(repo, ".mcp.json"), "utf8"), config);
  } finally { await channel?.close(); await server?.stop(); f.cleanup(); }
});

test("mcp-serve defaults Claude to one ephemeral central without project writes; other hosts and opt-outs use stdio", { timeout: 30_000 }, async () => {
  const f = fixture();
  let daemonIdentity;
  const children = [];
  const channels = [];
  const start = (host, repo, extra = {}) => {
    const env = { ...f.env, H2A_MCP_CENTRAL: undefined, CLAUDE_CODE_SESSION_ID: `default-${host}-${children.length}`, ...extra };
    if (env.H2A_MCP_CENTRAL === undefined) delete env.H2A_MCP_CENTRAL;
    const child = spawn(process.execPath, [bin, "mcp-serve", "--host", host, "--auto-open"], { env, cwd: repo, stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    child.stderr.on("data", () => {});
    const channel = rpcChannel(child.stdin, child.stdout);
    channels.push(channel);
    return channel;
  };
  try {
    let generation;
    for (const repo of [join(f.dir, "repo-a"), join(f.dir, "repo-b")]) {
      const channel = start("claude", repo);
      await channel.call("initialize");
      await ready(channel);
      const marker = JSON.parse(readFileSync(join(f.runtimeBase, "h2a-mcp-central", "marker.json"), "utf8"));
      daemonIdentity ??= marker.processIdentity;
      assert.equal(marker.protocol, 2);
      assert.equal(marker.root, f.root);
      if (generation) assert.equal(marker.generation, generation);
      generation = marker.generation;
      assert.deepEqual(readdirSync(repo), [], "initial attachment writes no project files");
    }
    const status = await centralOperator("status", { runtimeBase: f.runtimeBase });
    assert.equal(status.attachments, 2);
    const stdout = start("claude", join(f.dir, "repo-a"), { H2A_MCP_CENTRAL: "0" });
    await stdout.call("initialize");
    await ready(stdout);
    for (const host of ["codex", "agy"]) {
      const channel = start(host, join(f.dir, "repo-a"));
      await channel.call("initialize");
      await ready(channel);
    }
    const configDir = join(f.env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), '{"h2a":{"central":{"enabled":false}}}\n');
    const disabled = start("claude", join(f.dir, "repo-a"));
    await disabled.call("initialize");
    await ready(disabled);
    assert.equal((await centralOperator("status", { runtimeBase: f.runtimeBase })).attachments, 2, "unqualified hosts/opt-outs never attach to the daemon");
  } finally {
    channels.forEach(channel => channel.close());
    await Promise.all(children.map(async child => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); } }));
    await stopAndCleanupOwnedDaemons(f, f.runtimeBase, daemonIdentity);
  }
});

test("full MCP handshake through the shim consumes 202 without emitting invalid null frames", async () => {
  const f = fixture();
  let server;
  let client;
  let transport;
  try {
    server = await startCentralMcpServer({ root: f.root, runtimeBase: f.runtimeBase, env: {}, idleTimeoutMs: 60_000, sessionLeaseMs: 60_000 });
    const transportErrors = [];
    transport = new StdioClientTransport({
      command: process.execPath,
      args: [bin, "mcp-serve", "--host", "claude", "--runtime-base", f.runtimeBase],
      env: {
        ...f.env,
        CLAUDE_CODE_SESSION_ID: "conv-handshake-real-sdk",
      }
    });
    transport.onerror = error => transportErrors.push(error);
    client = new Client({ name: "real-sdk-client", version: "1.0.0" }, { capabilities: {} });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.ok(tools.tools.length > 0);
    assert.deepEqual(transportErrors, [], "real SDK transport must experience zero protocol errors");
  } finally {
    await client?.close();
    await server?.stop();
    f.cleanup();
  }
});

test("a network cutoff during initialize recovers cleanly and returns the handshake result without HTTP 400", async () => {
  const f = fixture();
  let channel;
  let initializeAttempts = 0;
  const initializedSessions = new Set();
  const { server, url } = await signedFixtureBackend(f, async (request) => {
    if (request.method === "GET") {
      if (new URL(request.url).pathname.startsWith("/_h2a-central/lease/")) return jsonResponse({});
      return sseResponse();
    }
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json();
    if (rpc.method === "initialize") {
      initializeAttempts++;
      // The first handshake never completes: under the signed transport a
      // reply the bridge cannot decode forces a clean retry, never an error.
      if (initializeAttempts === 1) return new Response("{{cutoff", { headers: { "content-type": "application/json" } });
      const existingSession = request.headers.get("mcp-session-id");
      if (existingSession && initializedSessions.has(existingSession)) {
        return jsonResponse({ jsonrpc: "2.0", id: rpc.id, error: { code: -32600, message: "Server already initialized" } });
      }
      const newSession = `session-${initializeAttempts}`;
      initializedSessions.add(newSession);
      return jsonResponse({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "test-server", version: "1" } } }, newSession);
    }
    if (rpc.method === "notifications/initialized") {
      return new Response("null", { status: 202, headers: { "content-type": "application/json" } });
    }
    return jsonResponse({ jsonrpc: "2.0", id: rpc.id, result: { tools: [] } });
  });

  try {
    channel = connect(f, url, join(f.dir, "repo-a"), "cutoff-initialize-test");
    const initResponse = await channel.call("initialize");
    assert.equal(initResponse.error, undefined, "initialize must not return error");
    assert.ok(initResponse.result, "initialize must return valid result");
    assert.equal(initResponse.result.serverInfo.name, '@sentropic/h2a', 'initialize is answered locally');
    const ping = await channel.call('ping');
    assert.ok(ping.result, 'the idempotent upstream handshake recovers after its lost reply');
    assert.equal(initializeAttempts, 2);
  } finally {
    await channel?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    f.cleanup();
  }
});

test("four failed initialize attempts against a live owner allow only three replacement calls", async () => {
  const f = fixture();
  const { server, url, marker } = await signedFixtureBackend(f, () => jsonResponse({}));
  let channel, failedProbes = 0, replacements = 0;
  try {
    const identity = currentIdentity();
    const markerPath = join(f.runtimeBase, "h2a-mcp-central", "marker.json");
    const liveMarker = { ...marker, pid: identity.pid, processIdentity: identity,
      publicationEpoch: { ...marker.publicationEpoch, bootId: identity.bootId } };
    writeFileSync(markerPath, JSON.stringify(liveMarker));
    assert.equal(ownerLiveness(liveMarker, identity), "alive");
    // Drop the handshake connection while leaving the owner process and marker intact.
    server.removeAllListeners("request");
    server.on("request", (request, response) => {
      if (request.url === "/_h2a-central/ping") {
        failedProbes++;
        response.writeHead(503).end();
      } else {
        request.socket.destroy();
      }
    });
    channel = connect(f, url, join(f.dir, "repo-a"), "initialize-relaunch-cap", async () => {
      replacements++;
      throw new Error("fixture_relaunch_failed");
    });
    assert.ok((await channel.call("initialize")).result);
    const deadline = Date.now() + 20_000;
    let response;
    while (Date.now() < deadline && replacements <= 3) {
      response = await channel.call("ping");
      if (response.error?.message === "dead_owner_relaunch_exhausted") break;
      await delay(50);
    }
    assert.ok(failedProbes >= 4, "the fourth failed initialize must reach the replacement decision");
    assert.equal(replacements, 3);
    assert.equal(response?.error?.message, "dead_owner_relaunch_exhausted");
  } finally {
    await channel?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    f.cleanup();
  }
});

test("v1 residual configurations without --host route to stdio on missing marker or opt-outs, and can be explicitly repaired", async () => {
  const f = fixture();
  const children = [];
  const startConnect = (args, extraEnv = {}) => {
    const env = { ...f.env, ...extraEnv };
    const child = spawn(process.execPath, [bin, "mcp-central-connect", ...args], { env, cwd: join(f.dir, "repo-a"), stdio: ["pipe", "pipe", "pipe"] });
    children.push(child);
    const channel = rpcChannel(child.stdin, child.stdout);
    return { async call(...request) {
      try { return await channel.call(...request); }
      finally {
        channel.close();
        if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); }
      }
    } };
  };
  try {
    // 1. Missing marker:
    // 1a. No --host and no Claude ID (legacy agy/Codex residual shape) -> falls back to stdio
    const legacyAgy = startConnect(["--endpoint", "http://127.0.0.1:49999/mcp"]);
    const initAgy = await legacyAgy.call("initialize");
    assert.ok(initAgy.result, "v1 connector without --host falls back to stdio when marker is missing");

    // 1b. No --host with CLAUDE_CODE_SESSION_ID present but marker is missing -> must not crash, routes to stdio
    const legacyClaudeMissingMarker = startConnect(
      ["--endpoint", "http://127.0.0.1:49999/mcp", "--runtime-base", f.runtimeBase],
      { CLAUDE_CODE_SESSION_ID: "conv-v1-missing-marker" }
    );
    const initClaudeMissing = await legacyClaudeMissingMarker.call("initialize");
    assert.ok(initClaudeMissing.result, "v1 connector with Claude session falls back to stdio when marker is missing");

    // 1c. Inherited CLAUDE_CODE_SESSION_ID does not qualify legacy connector with explicit non-claude host
    const legacyInheritedCodex = startConnect(
      ["--host", "codex", "--endpoint", "http://127.0.0.1:49999/mcp", "--runtime-base", f.runtimeBase],
      { CLAUDE_CODE_SESSION_ID: "conv-v1-inherited" }
    );
    const initInherited = await legacyInheritedCodex.call("initialize");
    assert.ok(initInherited.result, "inherited Claude session does not route codex connector to central");

    // 2. Opt-out H2A_MCP_CENTRAL=0 and non-claude hosts apply before marker discovery (R14)
    const optedOut = startConnect(["--endpoint", "http://127.0.0.1:49999/mcp"], { H2A_MCP_CENTRAL: "0" });
    const initOptedOut = await optedOut.call("initialize");
    assert.ok(initOptedOut.result, "H2A_MCP_CENTRAL=0 routes v1 connector to stdio");

    // 2b. Invalid/non-private marker (0644 mode or malformed) does not break opt-out or codex/agy (R14)
    const invalidMarkerDir = join(f.runtimeBase, "h2a-mcp-central");
    mkdirSync(invalidMarkerDir, { recursive: true });
    const invalidMarkerPath = join(invalidMarkerDir, "marker.json");
    writeFileSync(invalidMarkerPath, '{"broken":json}', { mode: 0o644 });
    try {
      const optOutWithBadMarker = startConnect(
        ["--endpoint", "http://127.0.0.1:49999/mcp", "--runtime-base", f.runtimeBase],
        { H2A_MCP_CENTRAL: "0" }
      );
      const initBadMarkerOptOut = await optOutWithBadMarker.call("initialize");
      assert.ok(initBadMarkerOptOut.result, "opt-out succeeds even with invalid/non-private marker");

      const codexWithBadMarker = startConnect(
        ["--host", "codex", "--endpoint", "http://127.0.0.1:49999/mcp", "--runtime-base", f.runtimeBase],
        { CLAUDE_CODE_SESSION_ID: "conv-v1-inherited" }
      );
      const initBadMarkerCodex = await codexWithBadMarker.call("initialize");
      assert.ok(initBadMarkerCodex.result, "codex host succeeds even with invalid/non-private marker");
    } finally {
      rmSync(invalidMarkerDir, { recursive: true, force: true });
    }

    // 3. Renewed endpoint: live central running on real URL (R3)
    const liveServer = await startCentralMcpServer({
      root: f.root,
      runtimeBase: f.runtimeBase,
      env: f.env
    });
    try {
      assert.equal(JSON.parse(readFileSync(liveServer.markerPath, "utf8")).endpointMode, "discovered",
        "the fixture must bind an OS-assigned port, independent of other test processes");
      // 3a. v1 connector WITHOUT --host with inherited Claude ID and live central must stay in stdio (R3)
      const v1WithoutHost = startConnect(
        ["--endpoint", "http://127.0.0.1:49999/mcp", "--runtime-base", f.runtimeBase],
        { CLAUDE_CODE_SESSION_ID: "conv-v1-inherited-claude" }
      );
      const initWithoutHost = await v1WithoutHost.call("initialize");
      assert.ok(initWithoutHost.result, "unqualified v1 connector without --host falls back to stdio despite live central and Claude ID");

      // 3b. v1 connector WITH explicit --host claude routes to central and adapts to renewed endpoint
      const renewedConnect = startConnect(
        ["--host", "claude", "--endpoint", "http://127.0.0.1:49999/mcp", "--runtime-base", f.runtimeBase],
        { CLAUDE_CODE_SESSION_ID: "conv-v1-renewed" }
      );
      const initRenewed = await renewedConnect.call("initialize");
      assert.ok(initRenewed.result, "qualified Claude v1 connector adapts to renewed live central endpoint");
      assert.equal(initRenewed.result.serverInfo.name, "@sentropic/h2a", "connected to central server");
    } finally {
      await liveServer.stop();
    }

    // 4. Explicit repair of v1 residual configuration via central residues --repair
    const repo = join(f.dir, "repo-b");
    execFileSync("git", ["init", "-q", repo]);
    const originalConfig = '{\n  "mcpServers": {\n    "h2a": {\n      "command": "h2a",\n      "args": ["mcp-central-connect", "--endpoint", "http://127.0.0.1:47000/mcp"]\n    }\n  }\n}\n';
    const configPath = join(repo, ".mcp.json");
    writeFileSync(configPath, originalConfig);
    execFileSync("git", ["-C", repo, "add", ".mcp.json"]);

    // Repository with "codex" in path: must NOT deduce host as codex (R17)
    const repoCodexTools = join(f.dir, "repo-codex-tools");
    execFileSync("git", ["init", "-q", repoCodexTools]);
    const codexToolsConfigPath = join(repoCodexTools, ".mcp.json");
    writeFileSync(codexToolsConfigPath, originalConfig);
    execFileSync("git", ["-C", repoCodexTools, "add", ".mcp.json"]);

    // Real agy fixture
    const agyConfigDir = join(f.env.HOME, ".gemini", "config");
    mkdirSync(agyConfigDir, { recursive: true });
    const agyConfigPath = join(agyConfigDir, "mcp_config.json");
    writeFileSync(agyConfigPath, originalConfig);

    // Real codex fixture
    const codexConfigDir = join(f.env.HOME, ".codex");
    mkdirSync(codexConfigDir, { recursive: true });
    const codexConfigPath = join(codexConfigDir, "config.json");
    writeFileSync(codexConfigPath, originalConfig);

    // Without --allow-tracked, repair refuses git-tracked config
    const dryReport = centralResidueReport(repo, agyConfigPath, { repair: true, codexConfig: codexConfigPath });
    assert.equal(dryReport.repairedCount, 2, "untracked agy and codex configs are repaired while tracked config is refused");
    assert.equal(readFileSync(configPath, "utf8"), originalConfig);

    // Reset agy and codex fixtures to test all three repaired together under allowTracked
    writeFileSync(agyConfigPath, originalConfig);
    writeFileSync(codexConfigPath, originalConfig);

    // With --allow-tracked, repair rewrites Claude, agy and Codex configs to full coordination stdio
    const repairReport = centralResidueReport(repo, agyConfigPath, { repair: true, allowTracked: true, codexConfig: codexConfigPath });
    assert.equal(repairReport.repairedCount, 3);

    const updatedClaude = JSON.parse(readFileSync(configPath, "utf8"));
    const expectedClaudeArgs = ["mcp-serve", "--auto-open", "--host", "claude"];
    assert.deepEqual(updatedClaude.mcpServers.h2a.args, expectedClaudeArgs, "Claude repair without prior opt-in must not add --auto-upgrade (spec v7 P9)");

    // Verify repository containing "codex" in directory path receives Claude host args, not codex (R17)
    const repairCodexTools = centralResidueReport(repoCodexTools, agyConfigPath, { repair: true, allowTracked: true, codexConfig: codexConfigPath });
    assert.equal(repairCodexTools.repairedCount, 1);
    const updatedCodexTools = JSON.parse(readFileSync(codexToolsConfigPath, "utf8"));
    assert.deepEqual(updatedCodexTools.mcpServers.h2a.args, expectedClaudeArgs, "repo path containing 'codex' must be repaired as Claude, not Codex");

    const updatedAgy = JSON.parse(readFileSync(agyConfigPath, "utf8"));
    const expectedAgyArgs = ["mcp-serve", "--auto-open", "--host", "agy", "--wake", "auto"];
    assert.deepEqual(updatedAgy.mcpServers.h2a.args, expectedAgyArgs, "agy repair without prior opt-in must not add --auto-upgrade (spec v7 P9)");

    const updatedCodex = JSON.parse(readFileSync(codexConfigPath, "utf8"));
    const expectedCodexArgs = ["mcp-serve", "--auto-open", "--host", "codex", "--wake", "auto"];
    assert.deepEqual(updatedCodex.mcpServers.h2a.args, expectedCodexArgs, "codex repair without prior opt-in must not add --auto-upgrade (spec v7 P9)");

    // 4b. A prior config that already opted into --auto-upgrade keeps it after repair (spec v7 P9).
    const repoOptin = mkdtempSync(join(f.dir, "repo-optin-"));
    const optinConfigPath = join(repoOptin, ".mcp.json");
    writeFileSync(optinConfigPath, JSON.stringify({ mcpServers: { h2a: { command: "h2a",
      args: ["mcp-central-connect", "--endpoint", "http://127.0.0.1:47000/mcp", "--auto-upgrade"] } } }));
    const optinReport = centralResidueReport(repoOptin, join(f.env.HOME, "missing-agy.json"),
      { repair: true, codexConfig: join(f.env.HOME, "missing-codex.json") });
    assert.equal(optinReport.repairedCount, 1);
    assert.deepEqual(JSON.parse(readFileSync(optinConfigPath, "utf8")).mcpServers.h2a.args,
      ["mcp-serve", "--auto-open", "--host", "claude", "--auto-upgrade"],
      "repair preserves a prior --auto-upgrade opt-in");

    // 5. Exercise each repaired configuration and reread its signed inbox envelope.
    for (const [host, config] of [["claude", updatedClaude], ["agy", updatedAgy], ["codex", updatedCodex]]) {
      let stderrText = "";
      const repairedChild = spawn(
        process.execPath,
        [bin, ...config.mcpServers.h2a.args],
        // Suppress the unrelated upgrade worker so the fixture owns every process.
        { env: { ...f.env, H2A_MCP_CENTRAL: "0", H2A_UPGRADE_REEXECED: "1", CLAUDE_CODE_SESSION_ID: `repaired-${host}` }, cwd: repo, stdio: ["pipe", "pipe", "pipe"] }
      );
      children.push(repairedChild);
      repairedChild.stderr.on("data", chunk => { stderrText += chunk.toString(); });
      const repairedChannel = rpcChannel(repairedChild.stdin, repairedChild.stdout);
      try {
        assert.ok((await repairedChannel.call("initialize")).result, `${host} repaired server initializes`);
        const idStatus = await ready(repairedChannel);
        assert.equal(idStatus.state, "identity_ready", `${host} repaired server achieves identity_ready`);
        assert.equal(idStatus.signingAvailable, true, `${host} repaired server enables signing`);
        if (host === "claude") assert.doesNotMatch(stderrText, /inbox-wake armed for/);
        else assert.match(stderrText, /inbox-wake armed for/, `${host} repaired server enables wake`);

        const sendRes = await repairedChannel.call("tools/call", { name: "h2a_send", arguments: { to: idStatus.instance, message: `ping-${host}` } });
        assert.ok(!sendRes.error, "h2a_send call succeeds with active signer");
        assert.equal(sendRes.result?.isError, false, "h2a_send business result has isError: false");
        const sendPayload = JSON.parse(sendRes.result.content[0].text);
        assert.equal(sendPayload.ok, true, "h2a_send payload indicates success (ok: true)");
        const persisted = createLocalStore({ root: f.root, initialize: false }).readInbox(idStatus.instance)
          .find(envelope => envelope.id === sendPayload.envelope.id);
        assert.deepEqual(persisted, sendPayload.envelope, `${host} inbox persists the exact returned envelope`);
        assert.ok(persisted.signatures.some(signature => Boolean(signature.value)), `${host} persisted envelope is signed`);
        assert.equal(persisted.signatures[0].alg, "ed25519");
        assert.equal(persisted.signatures[0].by, idStatus.instance);
      } finally {
        repairedChannel.close();
        if (repairedChild.exitCode === null && repairedChild.signalCode === null) { repairedChild.kill("SIGTERM"); await once(repairedChild, "exit"); }
      }
    }
  } finally {
    await Promise.all(children.map(async child => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGTERM"); await once(child, "exit"); } }));
    f.cleanup();
  }
});

test("relative H2A_ROOT deterministically selects stdio and never derives central root from cwd", async () => {
  const f = fixture();
  const repoA = join(f.dir, "repo-a");
  const repoB = join(f.dir, "repo-b");
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  const relativeEnv = { ...f.env, H2A_ROOT: ".h2a", CLAUDE_CODE_SESSION_ID: "conv-relative-root" };
  const flags = { host: "claude" };

  // 1. startCentralMcpServer refuses relative root before any mutation (inhibition preserved)
  const pauseFile = centralPausePath({ runtimeBase: f.runtimeBase });
  mkdirSync(dirname(pauseFile), { recursive: true, mode: 0o700 });
  writeFileSync(pauseFile, "{}");
  await assert.rejects(
    () => startCentralMcpServer({ root: ".h2a", runtimeBase: f.runtimeBase }),
    /central MCP root must be an absolute path/
  );
  assert.equal(existsSync(pauseFile), true, "pause file must remain untouched when relative root is rejected");
  unlinkSync(pauseFile);

  // 2. Direct CLI mcp-central-serve from two different cwds refuses relative root without mutation
  const runServe = (cwd, extraArgs = [], extraEnv = {}) => {
    try {
      execFileSync(process.execPath, [bin, "mcp-central-serve", ...extraArgs], {
        cwd,
        env: { ...f.env, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"]
      });
      return { code: 0, stderr: "" };
    } catch (err) {
      return { code: err.status, stderr: err.stderr.toString("utf8") };
    }
  };
  const resA = runServe(repoA, ["--root", ".h2a"]);
  assert.equal(resA.code, 2);
  assert.match(resA.stderr, /central MCP root must be an absolute path/);
  assert.equal(existsSync(join(repoA, ".h2a")), false, "repoA must not have .h2a created");

  const resB = runServe(repoB, [], { H2A_ROOT: ".h2a" });
  assert.equal(resB.code, 2);
  assert.match(resB.stderr, /central MCP root must be an absolute path/);
  assert.equal(existsSync(join(repoB, ".h2a")), false, "repoB must not have .h2a created");

  // 3. Testing two different cwds with the exact same relative variable in policy
  const origCwd = process.cwd();
  try {
    process.chdir(repoA);
    assert.equal(shouldUseCentralMcp(flags, relativeEnv, true), false, "repo-a with relative H2A_ROOT must select stdio");
    process.chdir(repoB);
    assert.equal(shouldUseCentralMcp(flags, relativeEnv, true), false, "repo-b with relative H2A_ROOT must select stdio");
  } finally {
    process.chdir(origCwd);
    f.cleanup();
  }
});

test("central stop when daemon is already absent writes the pause inhibition", async () => {
  const f = fixture();
  try {
    const pausePath = centralPausePath({ runtimeBase: f.runtimeBase });
    assert.equal(existsSync(pausePath), false, "initially not paused");
    const stopped = await centralOperator("stop", { runtimeBase: f.runtimeBase });
    assert.equal(stopped.running, "unverified");
    assert.equal(stopped.paused, true, "stop must report paused=true even if daemon was absent");
    assert.equal(existsSync(pausePath), true, "inhibition file must be written even when daemon was absent");
  } finally {
    f.cleanup();
  }
});

test("runtime-base namespace is strictly isolated across discovery, auto-start, policy, operator and exercises reconnection in real shim", async () => {
  const f = fixture();
  const nsA = join(f.dir, "ns-a");
  const nsB = join(f.dir, "ns-b");
  const defaultNs = join(f.dir, "default-ns");
  mkdirSync(nsA, { recursive: true, mode: 0o700 });
  mkdirSync(nsB, { recursive: true, mode: 0o700 });
  mkdirSync(defaultNs, { recursive: true, mode: 0o700 });

  const isolatedEnv = {
    PATH: process.env.PATH,
    HOME: join(f.dir, "isolated-home"),
    XDG_RUNTIME_DIR: defaultNs,
    XDG_CACHE_HOME: join(f.dir, "cache"),
    XDG_CONFIG_HOME: join(f.dir, "config"),
    REMOTE_CLI_CONFIG_HOME: join(f.dir, "remote-config"),
    H2A_ROOT: f.root,
    H2A_MCP_CENTRAL: "1",
    CLAUDE_CODE_SESSION_ID: "session-ns-recovery"
  };
  mkdirSync(isolatedEnv.HOME, { recursive: true, mode: 0o700 });
  mkdirSync(isolatedEnv.XDG_CACHE_HOME, { recursive: true, mode: 0o700 });
  mkdirSync(isolatedEnv.XDG_CONFIG_HOME, { recursive: true, mode: 0o700 });
  mkdirSync(isolatedEnv.REMOTE_CLI_CONFIG_HOME, { recursive: true, mode: 0o700 });
  mkdirSync(f.root, { recursive: true, mode: 0o700 });

  // 1. Policy check: must respect explicit runtime-base
  assert.equal(shouldUseCentralMcp({ host: "claude", "runtime-base": nsA }, isolatedEnv, true, fixtureInitialize, testManifest), true);

  // 2. Exercise real shim with --runtime-base=nsA while XDG_RUNTIME_DIR is defaultNs
  const repo = join(f.dir, "repo-a");
  const shim = spawn(
    process.execPath,
    [bin, "mcp-serve", "--host", "claude", "--auto-open", "--runtime-base", nsA],
    { env: isolatedEnv, cwd: repo, stdio: ["pipe", "pipe", "pipe"] }
  );
  const channel = rpcChannel(shim.stdin, shim.stdout);
  const daemonIdentities = [];

  try {
    const initRes = await channel.call("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1" }
    });
    assert.ok(initRes.result, "shim initialize succeeded");

    const before = await ready(channel);
    assert.equal(before.state, "identity_ready");
    assert.ok(before.instance);
    assert.equal(bindings(f.root).length, 1, "initial binding created in state root");

    // Verify central daemon was created exclusively in nsA and not in defaultNs or nsB
    assert.equal(existsSync(join(nsA, "h2a-mcp-central", "marker.json")), true, "marker exists in nsA");
    assert.equal(existsSync(join(nsB, "h2a-mcp-central")), false, "nsB remains completely empty");
    assert.equal(existsSync(join(defaultNs, "h2a-mcp-central")), false, "default namespace remains completely empty");

    // Operator status distinguishes the namespaces
    const statusA = await centralOperator("status", { runtimeBase: nsA });
    const statusB = await centralOperator("status", { runtimeBase: nsB });
    const statusDef = await centralOperator("status", { runtimeBase: defaultNs });
    assert.equal(statusA.running, true, "nsA is running");
    assert.equal(statusB.running, false, "nsB is not running");
    assert.equal(statusDef.running, false, "defaultNs is not running");

    // 3. Trigger central failure: kill central daemon in nsA
    const markerA1 = JSON.parse(readFileSync(join(nsA, "h2a-mcp-central", "marker.json"), "utf8"));
    if (markerA1.processIdentity) daemonIdentities.push(markerA1.processIdentity);
    process.kill(markerA1.pid, "SIGTERM");
    await waitForOwnedDaemonExit(markerA1.processIdentity);

    // Verify shim remains alive
    assert.equal(shim.exitCode, null, "shim process remains alive across central stop");

    // 4. Verify recovery over existing shim channel
    const after = await ready(channel);
    assert.equal(after.state, "identity_ready");
    assert.equal(after.instance, before.instance, "recovered shim retains identical instance identity");
    assert.equal(bindings(f.root).length, 1, "single binding preserved across restart");

    // Verify recovered daemon is in nsA with new PID and zero artifacts elsewhere
    const markerA2 = JSON.parse(readFileSync(join(nsA, "h2a-mcp-central", "marker.json"), "utf8"));
    if (markerA2.processIdentity) daemonIdentities.push(markerA2.processIdentity);
    assert.notEqual(markerA2.pid, markerA1.pid, "recovered central daemon has new PID");
    assert.equal(existsSync(join(nsB, "h2a-mcp-central")), false, "nsB remains completely empty after recovery");
    assert.equal(existsSync(join(defaultNs, "h2a-mcp-central")), false, "defaultNs remains completely empty after recovery");
  } finally {
    channel.close();
    if (shim.exitCode === null && shim.signalCode === null) {
      shim.kill("SIGTERM");
      await once(shim, "exit");
    }
    await stopAndCleanupOwnedDaemons(f, nsA, daemonIdentities);
  }
});

test("structured sidecar launches with readiness challenge stay on stdio and acknowledge without initial MCP request", async () => {
  const f = fixture();
  const readyFile = join(f.dir, "ready.json");
  const nonce = "01234567-89ab-4cde-8f01-23456789abcd";
  const env = {
    ...f.env,
    CLAUDE_CODE_SESSION_ID: "session-readiness-test",
    H2A_MCP_READY_FILE: readyFile,
    H2A_MCP_READY_NONCE: nonce,
  };
  const flags = { host: "claude", "auto-open": "true" };

  // 1. Policy check: must return false (selecting stdio)
  assert.equal(shouldUseCentralMcp(flags, env, true), false, "readiness challenge must route to stdio");

  // 2. Launching mcp-serve with readiness challenge produces ACK carrying sidecar's own PID and nonce, without any initial MCP frame
  const child = spawn(process.execPath, [bin, "mcp-serve", "--host", "claude", "--auto-open"], {
    env,
    cwd: join(f.dir, "repo-a"),
    stdio: ["pipe", "pipe", "pipe"],
  });
  try {
    const deadline = Date.now() + 5000;
    while (!existsSync(readyFile) && Date.now() < deadline) {
      await delay(50);
    }
    assert.equal(existsSync(readyFile), true, "readiness ack file must be created");
    const ack = JSON.parse(readFileSync(readyFile, "utf8"));
    assert.equal(ack.kind, "h2a.mcp.ready");
    assert.equal(ack.nonce, nonce);
    assert.equal(ack.pid, child.pid, "ACK must carry sidecar process PID, not daemon PID");
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
    f.cleanup();
  }
});

test("H2A_MCP_CENTRAL=0 acts as independent escape hatch before reading configuration, even with invalid JSON or unreadable file", () => {
  const f = fixture();
  try {
    const configDir = join(f.env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "config.json");

    // Case 1: Invalid JSON in configuration
    writeFileSync(configPath, "{ broken json content");
    assert.equal(
      shouldUseCentralMcp({ host: "claude" }, { ...f.env, H2A_MCP_CENTRAL: "0", CLAUDE_CODE_SESSION_ID: "session-r10" }, true),
      false,
      "H2A_MCP_CENTRAL=0 must return false without throwing when config is invalid JSON"
    );

    // Case 2: Unreadable config file (EACCES)
    writeFileSync(configPath, '{"h2a":{"central":{"enabled":true}}}', { mode: 0o000 });
    try {
      chmodSync(configPath, 0o000);
    } catch {}
    assert.equal(
      shouldUseCentralMcp({ host: "claude" }, { ...f.env, H2A_MCP_CENTRAL: "0", CLAUDE_CODE_SESSION_ID: "session-r10" }, true),
      false,
      "H2A_MCP_CENTRAL=0 must return false without throwing when config file is unreadable"
    );
  } finally {
    try { chmodSync(join(f.env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a", "config.json"), 0o600); } catch {}
    f.cleanup();
  }
});



test("qualified attach-only connect waits on absence and fails closed on corrupt discovery", async () => {
  const { spawnShim } = await import("./helpers/mh-l1-shim.js");
  const f = fixture();
  const env = { ...f.env, CLAUDE_CODE_SESSION_ID: "fixture-attach-only" };
  const config = join(env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a");
  const directory = join(f.runtimeBase, "h2a-mcp-central");
  const path = join(directory, "marker.json");
  const start = command => spawnShim(bin, [command, "--host", "claude", "--runtime-base", f.runtimeBase, "--auto-open"], env, f.dir);
  try {
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "config.json"), '{"h2a":{"central":{"autoStart":false}}}');
    for (const command of ["mcp-central-connect", "mcp-serve"]) {
      const shim = start(command);
      try {
        shim.send(fixtureInitialize);
        assert.ok((await shim.response("init")).result);
        shim.send({ jsonrpc: "2.0", id: "status", method: "tools/call", params: { name: "h2a_identity_status", arguments: {} } });
        assert.deepEqual((await shim.response("status")).error?.data, { code: "central_unavailable", retrySafe: true });
        assert.equal(existsSync(directory), false);
      } finally { await shim.close(); }
    }
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(path, "{", { mode: 0o600 });
    for (const [mode, reason] of [[0o600, /malformed/], [0o644, /0600/]]) {
      chmodSync(path, mode);
      const shim = start("mcp-central-connect");
      try {
        shim.send(fixtureInitialize);
        await assert.rejects(shim.response("init"), /shim closed 1/);
        assert.match(shim.stderr, reason);
        assert.deepEqual(shim.frames, []);
        assert.deepEqual(readdirSync(directory), ["marker.json"]);
      } finally { await shim.close(); }
    }
  } finally { f.cleanup(); }
});

test("direct connect honors io.env and never replaces a failed handshake", async () => {
  const { runCentralMcpConnect } = await import("../dist/cli.js");
  const f = fixture();
  const config = join(f.env.REMOTE_CLI_CONFIG_HOME, ".config", "sentropic", "h2a", "config.json");
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const io = { env: { ...f.env, CLAUDE_CODE_SESSION_ID: "fixture-direct" }, cwd: () => f.dir, stdin, stdout, stderr };
  const channel = rpcChannel(stdin, stdout);
  const flags = { host: "claude", endpoint: await endpoint(), "runtime-base": f.runtimeBase };
  let running;
  try {
    mkdirSync(dirname(config), { recursive: true });
    writeFileSync(config, '{"h2a":{"central":{"autoStart":"false"}}}');
    assert.equal(await runCentralMcpConnect(flags, { ...io, signal: AbortSignal.abort() }), 1);
    assert.match(stderr.read().toString(), /autoStart.*boolean/);
    writeFileSync(config, '{"h2a":{"central":{"autoStart":false}}}');
    await assert.rejects(ensureCentralForShim(true, { env: io.env, runtimeBase: f.runtimeBase }), /attach-only/);
    const directory = join(f.runtimeBase, "h2a-mcp-central");
    assert.equal(existsSync(directory), false);
    const backend = await signedFixtureBackend(f, () => jsonResponse({}));
    await new Promise(resolve => backend.server.close(resolve));
    const snapshot = () => readdirSync(directory, { recursive: true }).sort().flatMap(name => {
      const path = join(directory, name);
      return statSync(path).isFile() ? [[name, readFileSync(path)]] : [];
    });
    const before = snapshot();
    running = runCentralMcpConnect({ ...flags, endpoint: backend.url }, io);
    assert.ok((await channel.call("initialize")).result);
    const response = await channel.call("tools/call", { name: "h2a_identity_status", arguments: {} });
    assert.deepEqual(response.error.data, { code: "central_unavailable", retrySafe: true });
    assert.doesNotMatch(response.error.message, /disabled|foreign_installation|autoStart|central_root_mismatch/);
    assert.deepEqual(snapshot(), before);
  } finally {
    channel.close();
    if (running) assert.equal(await running, 0);
    f.cleanup();
  }
});

test("attach-only rechecks pause when the owner dies during initialize", async () => {
  const { publishState } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state");
  const f = fixture();
  const directory = join(f.runtimeBase, "h2a-mcp-central");
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { env: f.env, cwd: f.dir });
  const closed = once(child, "close");
  const stdin = new PassThrough(), stdout = new PassThrough();
  const channel = rpcChannel(stdin, stdout);
  let listener, running;
  try {
    const { observeProcess } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission");
    const backend = await signedFixtureBackend(f, () => jsonResponse({}));
    await new Promise(resolve => backend.server.close(resolve));
    listener = createServer(async socket => {
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.end();
        await closed;
        publishState(join(directory, "operator-stop.json"), { schemaVersion: 1, revision: 1,
          paused: true, requestedAt: Date.now(), generation: backend.marker.generation }, "pause");
      }
      socket.destroy();
    }).listen(0, "127.0.0.1");
    await once(listener, "listening");
    const processIdentity = { ...currentIdentity(), pid: child.pid, startTime: observeProcess(child.pid).startTime };
    const marker = { ...backend.marker, processIdentity, pid: child.pid, endpoint: "http://127.0.0.1:" + listener.address().port + "/mcp" };
    marker.publicationEpoch.bootId = processIdentity.bootId;
    writeFileSync(join(directory, "marker.json"), JSON.stringify(marker));
    assert.equal(ownerLiveness(marker, currentIdentity()), "alive");
    running = bridgeCentralMcpStdio({ stdin, stdout, runtimeBase: f.runtimeBase, attachOnly: true });
    assert.ok((await channel.call("initialize")).result);
    const reply = await channel.call("tools/call", { name: "h2a_identity_status", arguments: {} });
    assert.equal(reply.error.message, "deferred_paused");
    assert.deepEqual(reply.error.data, { code: "central_unavailable", retrySafe: true });
  } finally {
    channel.close();
    child.stdin.end();
    await closed;
    await running;
    listener?.close();
    f.cleanup();
  }
});

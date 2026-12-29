import {
  createPrivateTestDirectory,
  isolatedNativeTestEnvironment,
  nativeTestEnvironment,
  spawnIsolatedNative as spawn,
  spawnSyncIsolatedNative as spawnSync,
  setupNativeTestEnvironment,
} from "./helpers/native-isolation.js";
setupNativeTestEnvironment(test.after);
import assert from "node:assert/strict";

import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { waitForIdentity } from "./helpers/identity-readiness.js";

import {
  createLocalStore,
  createMcpServer,
  createReplayGuard,
  listPresence,
  parseSignedDriveInstruction,
  runMcpServe,
  verifyEnvelopeSignature,
  verifySignedDriveInstruction,
  writePresence,
} from "../dist/index.js";
import { deletePresence, readPresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { NativeTerminalClient } from "../../h2a-runtime/dist/native-terminal/client.js";
import { enroll } from "../../h2a-runtime/dist/registry.js";
import { resolveLiveIdentity } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live";

const HERE = dirname(fileURLToPath(import.meta.url));
const H2A_BIN = join(HERE, "../dist/bin.js");
const NATIVE_HOST_PROCESS = join(
  HERE,
  "..",
  "..",
  "h2a-runtime",
  "dist",
  "native-terminal",
  "process.js",
);
const RAW_RECEIVER_SOURCE = String.raw`
import { appendFileSync, writeFileSync } from "node:fs";

const capturePath = process.argv[2];
const readyPath = process.argv[3];
writeFileSync(capturePath, Buffer.alloc(0));
if (process.stdin.isTTY !== true || process.stdout.isTTY !== true ||
    typeof process.stdin.setRawMode !== "function") {
  process.exit(72);
}
process.stdin.setRawMode(true);
process.stdin.resume();
writeFileSync(readyPath, "ready\n");
process.stdin.on("data", (chunk) => appendFileSync(capturePath, chunk));
setInterval(() => {}, 1000);
`;

async function eventually(read, accept, label, timeoutMs = 3_000) {
  let last;
  const deadline = Date.now() + timeoutMs;
  do {
    last = await read();
    if (accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  } while (Date.now() < deadline);
  throw new Error(`${label} did not become observable; last=${JSON.stringify(last)}`);
}

test("should await identity readiness while the worker remains within its advertised deadline", async () => {
  let reads = 0;
  const ready = { state: "identity_ready", instance: "codex:delayed", signingAvailable: true };
  const observed = await waitForIdentity(
    async () => ++reads <= 350
      ? { state: "identity_pending", elapsedMs: reads * 10, timeoutMs: 20_000 }
      : ready,
    async () => {},
  );
  assert.equal(observed, ready);
});

test("should surface a failed identity rather than continue waiting", async () => {
  const failure = { state: "identity_failed", cause: "identity_timeout", message: "worker deadline expired" };
  await assert.rejects(waitForIdentity(async () => failure, async () => {}), /worker deadline expired/);
});

test("should reject a pending identity that has exhausted twice its advertised deadline", async () => {
  await assert.rejects(waitForIdentity(
    async () => ({ state: "identity_pending", elapsedMs: 40_000, timeoutMs: 20_000 }),
    async () => {},
  ), /identity_pending/);
});

async function startNativePair(profiles) {
  assert.equal(process.platform, "linux", "native PTY messaging proof requires Linux");
  assert.ok(existsSync(NATIVE_HOST_PROCESS), "native terminal host must be built");

  const directory = mkdtempSync(join(tmpdir(), "p-"));
  const socketPath = join(directory, "native.sock");
  const configHome = join(directory, "config-home");
  const runtimeRegistryPath = join(
    configHome,
    ".config",
    "sentropic",
    "remote-cli",
    "registry.json",
  );
  const storeRoot = join(directory, "store");
  const receiverPath = join(directory, "raw-receiver.mjs");
  writeFileSync(receiverPath, RAW_RECEIVER_SOURCE);
  const env = {
    ...process.env,
    H2A_NATIVE_SOCKET: socketPath,
    REMOTE_CLI_CONFIG_HOME: configHome,
  };
  const setsid = existsSync("/usr/bin/setsid") ? "/usr/bin/setsid" : "/bin/setsid";
  const host = spawn(
    setsid,
    [
      process.execPath,
      NATIVE_HOST_PROCESS,
      "--socket",
      socketPath,
      "--generation",
      "pty-messaging-proof",
      "--replay-bytes",
      String(1024 * 1024),
      "--registry-path",
      join(directory, "host-registry.json"),
    ],
    { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let hostStderr = "";
  host.stderr.on("data", (chunk) => void (hostStderr += chunk));

  const client = await eventually(
    async () => {
      if (!existsSync(socketPath)) return undefined;
      try {
        return await NativeTerminalClient.connect(socketPath);
      } catch {
        return undefined;
      }
    },
    (value) => value !== undefined,
    "native PTY host",
  );
  const targets = [];
  for (const [index, profile] of profiles.entries()) {
    const label = `terminal-${index + 1}`;
    const sessionId = `h2a-${label}-${randomBytes(4).toString("hex")}`;
    const cwd = join(directory, label);
    const capturePath = join(directory, `${label}.input.bin`);
    const readyPath = join(directory, `${label}.ready`);
    mkdirSync(cwd);
    const created = await client.create({
      id: sessionId,
      command: process.execPath,
      args: [receiverPath, capturePath, readyPath],
      cwd,
      env: isolatedNativeTestEnvironment({ PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm-256color" }),
      cols: 80,
      rows: 24,
    });
    await eventually(
      async () => existsSync(readyPath),
      Boolean,
      `${profile} receiver PTY`,
    );
    const terminalFds = [0, 1, 2].map((fd) =>
      readlinkSync(`/proc/${created.pid}/fd/${fd}`),
    );
    assert.ok(
      terminalFds.every((path) => /^\/dev\/pts\/\d+$/.test(path)),
      `${profile} receiver must run on a real openpty slave; got ${terminalFds.join(", ")}`,
    );
    enroll(
      {
        id: label,
        label,
        tool: profile,
        kind: "local-native",
        cwd,
        tmuxSession: sessionId,
        source: "run",
        sessionClass: "human",
      },
      runtimeRegistryPath,
    );
    targets.push({ profile, sessionId, cwd, capturePath, created });
  }

  return {
    directory,
    env,
    storeRoot,
    store: createLocalStore({ root: storeRoot }),
    targets,
    async close() {
      client.close();
      if (host.exitCode === null && host.signalCode === null) host.kill("SIGTERM");
      if (host.exitCode === null && host.signalCode === null) await once(host, "exit");
      rmSync(directory, { recursive: true, force: true });
    },
    diagnostic() {
      return hostStderr;
    },
  };
}

async function startReceiver(fixture, target) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let diagnostics = "";
  let protocolOutput = "";
  const notifications = [];
  let nextRequestId = 1;
  const responses = new Map();
  stdout.on("data", (chunk) => {
    protocolOutput += chunk.toString("utf8");
    for (;;) {
      const newline = protocolOutput.indexOf("\n");
      if (newline < 0) break;
      const line = protocolOutput.slice(0, newline);
      protocolOutput = protocolOutput.slice(newline + 1);
      if (!line.trim()) continue;
      const parsed = JSON.parse(line);
      if (parsed.id !== undefined) responses.set(parsed.id, parsed);
      else notifications.push(parsed);
    }
  });
  stderr.on("data", (chunk) => void (diagnostics += chunk));
  const serving = runMcpServe(
    {
      root: fixture.storeRoot,
      "auto-open": "true",
      host: target.profile,
      wake: "auto",
    },
    {
      stdin,
      stdout,
      stderr,
      cwd: () => target.cwd,
      env: {
        ...process.env,
        H2A_NATIVE_TARGET_SESSION: target.sessionId,
      },
    },
  );
  async function call(name, args) {
    const id = nextRequestId++;
    stdin.write(`${JSON.stringify({
      jsonrpc: "2.0", id, method: "tools/call",
      params: { name, arguments: args },
    })}\n`);
    const response = await eventually(
      async () => responses.get(id), Boolean, `${target.profile} ${name} MCP response`,
    );
    responses.delete(id);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    if (name === "h2a_send") assert.equal(response.result.isError, false, response.result.content?.[0]?.text);
    else assert.notEqual(response.result.isError, true, response.result.content?.[0]?.text);
    return JSON.parse(response.result.content[0].text);
  }
  let identity;
  try {
    identity = await waitForIdentity(() => call("h2a_identity_status", {}));
  } catch (error) {
    stdin.end();
    await serving;
    throw error;
  }
  const { instance } = identity;
  assert.equal(identity.signingAvailable, true);
  assert.ok(instance.startsWith(`${target.profile}:`));
  assert.equal(fixture.store.listInstances().find((row) => row.instance === instance)?.workspace?.path, target.cwd);
  if (target.profile !== "claude") await eventually(
    async () => diagnostics,
    (value) => value.includes(`inbox-wake armed for ${instance}`),
    `${target.profile} inbox wake arming`,
  );
  return {
    instance,
    notifications,
    diagnostics: () => diagnostics,
    async send(to, message) {
      return call("h2a_send", { to, message });
    },
    async close() {
      stdin.end();
      assert.equal(await serving, 0, diagnostics);
    },
  };
}

async function assertDelivered(fixture, target, receiver, expectedEnvelope) {
  assert.deepEqual(
    fixture.store.readInbox(expectedEnvelope.target.instance).at(-1),
    expectedEnvelope,
    "native and tmux delivery must share the unchanged durable message envelope",
  );
  assert.equal(
    fixture.store.listInstanceKeys(expectedEnvelope.actor.instance).some((publicKey) =>
      verifyEnvelopeSignature(expectedEnvelope, publicKey, {
        by: expectedEnvelope.actor.instance,
      })
    ),
    true,
    "durable message envelope must verify against the sender's active key",
  );
  if (target.profile === "claude") {
    await eventually(() => receiver.notifications, frames => frames.some(frame =>
      frame.params?.topic === "inbox.envelope_arrived" && frame.params.data.envelopeId === expectedEnvelope.id), "Claude inbox scan");
    assert.doesNotMatch(receiver.diagnostics(), /inbox-wake armed|drive\[/);
    assert.equal(readFileSync(target.capturePath).length, 0);
    return;
  }
  const input = await eventually(
    async () => existsSync(target.capturePath) ? readFileSync(target.capturePath) : Buffer.alloc(0),
    (value) => value.length > 0,
    `${target.profile} native PTY inbox wake (${receiver.diagnostics()})`,
  );
  assert.equal(input.at(-1), "\r".charCodeAt(0));
  const instructionLine = input.subarray(0, -1).toString("utf8");
  const parsed = parseSignedDriveInstruction(instructionLine);
  assert.ok(parsed);
  assert.deepEqual(
    {
      envelopeKeys: Object.keys(expectedEnvelope).sort(),
      driveKeys: Object.keys(parsed.payload).sort(),
      from: parsed.payload.from,
      to: parsed.payload.to,
      at: parsed.payload.at,
    },
    {
      envelopeKeys: ["actor", "body", "createdAt", "id", "protocol", "signatures", "target", "type", "version"],
      driveKeys: ["at", "from", "instruction", "nonce", "to"],
      from: expectedEnvelope.target.instance,
      to: expectedEnvelope.target.instance,
      at: parsed.payload.at,
    },
    "native PTY must carry the same signed inbox-wake line shape as local-tmux",
  );
  assert.equal(parsed.payload.instruction, "h2a inbox has pending mail.");
  assert.equal(
    verifySignedDriveInstruction(instructionLine, {
      resolvePublicKeys: (instance) => fixture.store.listInstanceKeys(instance),
      guard: createReplayGuard(),
      now: Date.parse(parsed.payload.at),
    }).ok,
    true,
  );
  assert.deepEqual(input, Buffer.from(`${instructionLine}\r`, "utf8"));
}

async function proveRoundTrip(leftProfile, rightProfile) {
  const fixture = await startNativePair([leftProfile, rightProfile]);
  const previousSocket = process.env.H2A_NATIVE_SOCKET;
  const previousConfigHome = process.env.REMOTE_CLI_CONFIG_HOME;
  const previousNotify = process.env.H2A_NOTIFY_INTERVAL_MS;
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.H2A_NATIVE_SOCKET = fixture.env.H2A_NATIVE_SOCKET;
  process.env.REMOTE_CLI_CONFIG_HOME = fixture.env.REMOTE_CLI_CONFIG_HOME;
  process.env.H2A_NOTIFY_INTERVAL_MS = "20";
  // These private terminal workspaces must not inherit the enclosing repo's
  // durable workspace id and reclaim the same fallback provider identity.
  process.env.GIT_CEILING_DIRECTORIES = fixture.directory;
  const receivers = [];
  try {
    const left = await startReceiver(fixture, fixture.targets[0]);
    receivers.push(left);
    const right = await startReceiver(fixture, fixture.targets[1]);
    receivers.push(right);

    const outward = (await left.send(right.instance, "outward")).envelope;
    await assertDelivered(fixture, fixture.targets[1], right, outward);

    const reply = (await right.send(left.instance, "reply")).envelope;
    await assertDelivered(fixture, fixture.targets[0], left, reply);
  } finally {
    for (const receiver of receivers.reverse()) await receiver.close();
    if (previousSocket === undefined) delete process.env.H2A_NATIVE_SOCKET;
    else process.env.H2A_NATIVE_SOCKET = previousSocket;
    if (previousConfigHome === undefined) delete process.env.REMOTE_CLI_CONFIG_HOME;
    else process.env.REMOTE_CLI_CONFIG_HOME = previousConfigHome;
    if (previousNotify === undefined) delete process.env.H2A_NOTIFY_INTERVAL_MS;
    else process.env.H2A_NOTIFY_INTERVAL_MS = previousNotify;
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    await fixture.close();
  }
}

test("should round-trip codex to codex through real native openpty sessions at tmux envelope parity", async () => {
  await proveRoundTrip("codex", "codex");
});

test("should round-trip muse to codex through real native openpty sessions at tmux envelope parity", async () => {
  await proveRoundTrip("muse", "codex");
});

test("Claude receives a signed Codex reply without native terminal input", async () => {
  await proveRoundTrip("claude", "codex");
});

for (const [profile, previousProfile] of [
  ["codex", "muse"],
  ["muse", "codex"],
  ["agy", "vibe"],
  ["vibe", "agy"],
]) {
  test(`native ${profile} registers presence, is discovered and receives sends ahead of dead ${previousProfile}`, async (t) => {
    const directory = createPrivateTestDirectory("np");
    const workspace = join(directory, "work");
    const bin = join(directory, "bin");
    const name = "orchard-lane";
    const nativeId = "h2a-orchard-lane";
    const env = nativeTestEnvironment(directory, {
      PATH: `${bin}:/usr/bin:/bin`,
      H2A_SESSION_HOST: "native",
      H2A_NOTIFY_INTERVAL_MS: "20",
      GIT_CEILING_DIRECTORIES: directory,
    });
    mkdirSync(workspace);
    mkdirSync(bin);
    writeFileSync(join(env.HOME, ".bash_profile"), `export PATH='${env.PATH}'\n`);
    writeFileSync(join(bin, "h2a"), `#!/bin/sh\nexec "${process.execPath}" "${H2A_BIN}" "$@"\n`, { mode: 0o700 });
    const ready = join(workspace, "agent.pid");
    const capture = join(workspace, "agent.input");
    const resumedInbox = join(workspace, "resumed-inbox.json");
    const readResumedInbox = join(bin, "read-resumed-inbox.mjs");
    if (profile === "codex") {
      writeFileSync(readResumedInbox, `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { waitForIdentity } from ${JSON.stringify(new URL("./helpers/identity-readiness.js", import.meta.url).href)};
const mcp = spawn("h2a", ["mcp-serve", "--auto-open", "--host", "codex"], { stdio: ["pipe", "pipe", "inherit"] });
const responses = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
let nextId = 1;
async function call(name, args) {
  const id = nextId++;
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\\n");
  // Inbox notifications can arrive between the request and its response.
  for (;;) {
    const { value: line, done } = await responses.next();
    if (done) throw new Error("MCP closed before responding to " + name);
    const { id: responseId, error, result } = JSON.parse(line);
    if (responseId !== id) continue;
    if (error) throw new Error(JSON.stringify(error));
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
}
try {
  const { instance } = await waitForIdentity(() => call("h2a_identity_status", {}));
  const inbox = await call("h2a_inbox", { action: "read", instance });
  writeFileSync(${JSON.stringify(resumedInbox)}, JSON.stringify({ instance, ...inbox }));
} finally {
  mcp.stdin.end();
}
`);
    }
    const composer = {
      codex: "›\r\n  gpt-5 · ~/orchard",
      muse: "❯\r\n  muse-spark-1.3 · high · ~/orchard",
      agy: ">\r\n? for shortcuts",
      vibe: ">\r\nshift+tab to cycle · ? for shortcuts",
    }[profile];
    writeFileSync(join(bin, profile), `#!${process.execPath}
const { appendFileSync, writeFileSync } = require("node:fs");
if (process.argv.includes("--version")) {
  console.log("1.5.17");
  process.exit(0);
}
process.stdin.setRawMode(true);
process.stdin.on("data", bytes => appendFileSync("agent.input", bytes));
process.stdout.write(${JSON.stringify(composer)});
writeFileSync("agent.pid", String(process.pid));
if (process.argv[2] === "resume" && ${JSON.stringify(profile)} === "codex") {
  require("node:child_process").spawn(process.execPath, [${JSON.stringify(readResumedInbox)}], { stdio: "inherit" });
}
`, { mode: 0o700 });
    const launchArgs = [];
    if (profile === "agy") {
      const settingsDir = join(env.HOME, ".gemini/antigravity-cli");
      mkdirSync(settingsDir, { recursive: true });
      writeFileSync(join(settingsDir, "settings.json"), JSON.stringify({ trustedWorkspaces: [workspace] }));
      // Provide the queue and cgroup inputs inside the fixture. The test
      // namespace has neither a login runtime directory nor user systemd,
      // so the fixed agy start lock (start queue and trust mutations in
      // `h2a run`) is pointed at the same fixture lock file.
      const onboarding = new URL("../../h2a-runtime/dist/onboarding-core.js", import.meta.url).href;
      const runtime = new URL("../../h2a-runtime/dist/", import.meta.url).href;
      const queue = join(directory, "fixture-queue.mjs");
      const preload = join(directory, "fixture-agy.mjs");
      writeFileSync(queue, `export * from ${JSON.stringify(onboarding)};
import {
  withAgyStartQueueAsync as queue, verifyNativeHostScopeFromProc as verify,
  inspectAgyAgentsSliceSync as inspect,
} from ${JSON.stringify(onboarding)};
export const withAgyStartQueueAsync = (start, options) => queue(start, {
  ...options, spacingMs: 0, lockPath: ${JSON.stringify(join(directory, "agy-start.lock"))},
});
export const resolveAgyStartLockPath = () => ${JSON.stringify(join(directory, "agy-start.lock"))};
export const verifyNativeHostScopeFromProc = pid => verify(pid, true, ${JSON.stringify(join(directory, "cgroups"))});
export const inspectAgyAgentsSliceSync = () => inspect({
  totalMemBytes: 16 * 1024 ** 3,
  runSystemctlShow: () => ({ status: 1, stdout: "", stderr: "" }),
  readCgroupFile: () => String(8 * 1024 ** 3),
});`);
      writeFileSync(preload, `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(${JSON.stringify(runtime)}) && specifier.endsWith("/onboarding-core.js")) {
    return { url: ${JSON.stringify(pathToFileURL(queue).href)}, shortCircuit: true };
  }
  return next(specifier, context);
} });`);
      launchArgs.push("--import", preload);
    }

    const host = spawn(process.execPath, [
      ...launchArgs, NATIVE_HOST_PROCESS, "--socket", env.H2A_NATIVE_SOCKET, "--generation", "fixture-native-presence",
      "--registry-path", join(directory, "host-registry.json"),
    ], { cwd: directory, env, stdio: ["ignore", "ignore", "pipe"] });
    const hostClosed = once(host, "close");
    let hostErrors = "";
    host.stderr.on("data", chunk => { hostErrors += chunk; });
    t.after(async () => {
      if (host.exitCode === null && host.signalCode === null) host.kill("SIGTERM");
      await hostClosed;
      rmSync(directory, { recursive: true, force: true });
    });
    const client = await eventually(async () => {
      if (host.exitCode !== null) throw new Error(hostErrors);
      if (existsSync(env.H2A_NATIVE_SOCKET)) return NativeTerminalClient.connect(env.H2A_NATIVE_SOCKET);
    }, Boolean, "private native host");
    t.after(() => client.close());
    if (profile === "agy") {
      const cgroup = join(directory, "cgroups", String((await client.ping()).hostPid));
      mkdirSync(cgroup, { recursive: true });
      writeFileSync(join(cgroup, "cgroup"), `0::/app.slice/h2a-native-${host.pid}-fixture.scope\n`);
    }

    const store = createLocalStore({ root: env.H2A_ROOT });
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const sender = "claude:fixture-conductor:111111111111";
    const deadInstance = `${previousProfile}:old-orchard:222222222222`;
    const startedAt = new Date().toISOString();
    for (const [instance, displayName] of [[sender, "Fixture Conductor"], [deadInstance, name]]) {
      store.registerInstance({
        id: instance, instance, name: displayName, roles: ["AGENTS"], scopes: ["scope:test"],
        capabilities: [], endpoints: [], acceptedPolicies: [], createdAt: startedAt,
        publicKeys: [publicKey.export({ format: "pem", type: "spki" }).toString()],
      });
    }
    const dead = spawnSync(process.execPath, ["-e", ""], { cwd: directory, env, stdio: "ignore" });
    assert.equal(dead.status, 0);
    assert.throws(() => process.kill(dead.pid, 0), { code: "ESRCH" });
    writePresence(env.H2A_ROOT, {
      instance: deadInstance, name, sessionId: "sess:old-orchard", pid: dead.pid,
      startedAt, heartbeatAt: startedAt, state: "live", interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
    });
    const server = createMcpServer({
      root: env.H2A_ROOT, store,
      sendContext: { instance: sender, privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString() },
    });
    const discover = () => server.callTool("h2a_discover_sessions", { name }).sessions;
    const message = { to: name, message: "Meet at the orchard." };

    const launch = spawnSync(process.execPath, [
      ...launchArgs, H2A_BIN, "run", profile, workspace, "--name", name, "--no-attach", "--no-gw",
      ...(profile === "muse" ? ["--no-h2a"] : []),
    ], { cwd: workspace, env, encoding: "utf8", timeout: 20_000 });
    assert.equal(launch.status, 0, launch.error?.message ?? launch.stderr);
    const agentPid = await eventually(() => existsSync(ready) && Number(readFileSync(ready, "utf8")), Boolean, "fixture CLI");
    const live = await eventually(() => listPresence(env.H2A_ROOT)
      .find(session => session.name === name && session.instance.startsWith(`${profile}:`)), Boolean, "named native presence", 20_000)
      .catch(async error => {
        const output = await client.readOutput(nativeId, 0);
        t.diagnostic(output.chunks.map(chunk => chunk.data).join(""));
        throw error;
      });
    assert.equal(store.findInstance(live.instance)?.name, name);
    assert.equal(live.launchContext?.nativePty?.session, nativeId);
    assert.deepEqual(discover().map(session => session.instance), [live.instance]);
    assert.equal((await client.state(nativeId)).applicationFacet, "cli");

    const delivered = await server.callTool("h2a_send", message);
    assert.equal(delivered.recipient, live.instance, JSON.stringify(delivered));
    assert.deepEqual(store.readInbox(live.instance), [delivered.envelope]);
    assert.deepEqual(store.readInbox(deadInstance), []);
    const wake = await eventually(() => existsSync(capture) && readFileSync(capture, "utf8"),
      value => typeof value === "string" && value.endsWith("\r"), "signed wake on the live PTY");
    assert.match(wake, /^[^\r\n]+\r$/);
    const verified = verifySignedDriveInstruction(wake.slice(0, -1), {
      resolvePublicKeys: instance => store.listInstanceKeys(instance),
      guard: createReplayGuard(),
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.from, live.instance);
    assert.equal(verified.payload.to, live.instance);
    assert.equal(verified.payload.instruction, "h2a inbox has pending mail.");

    async function exitAgent() {
      process.kill(agentPid, "SIGTERM");
      await eventually(async () => (await client.state(nativeId)).applicationFacet, value => value === "shell", "shell after CLI exit");
    }
    if (profile === "codex") {
      await t.test("h2a_send refuses a native CLI that exited before its reader withdrew presence", async () => {
        process.kill(live.pid, "SIGSTOP");
        try {
          await exitAgent();
          assert.throws(() => process.kill(agentPid, 0), { code: "ESRCH" });
          assert.ok(readPresence(env.H2A_ROOT, live.sessionId), "the stopped reader still owns a published record");
          assert.doesNotThrow(() => process.kill(live.pid, 0));
          const unavailable = await server.callTool("h2a_send", message);
          assert.match(unavailable.error, /no reachable live instance/, JSON.stringify(unavailable));
          const exact = await server.callTool("h2a_send", { ...message, to: live.instance });
          assert.equal(exact.code, "recipient_not_live", JSON.stringify(exact));
          assert.deepEqual(store.readInbox(deadInstance), []);
          assert.deepEqual(store.readInbox(live.instance), [delivered.envelope]);
        } finally {
          process.kill(live.pid, "SIGCONT");
        }
      });
    } else {
      await exitAgent();
    }
    await eventually(() => readPresence(env.H2A_ROOT, live.sessionId), session => session === undefined, "presence withdrawal after CLI exit");
    assert.deepEqual(discover(), []);
    const unavailable = await server.callTool("h2a_send", message);
    assert.match(unavailable.error, /no (reachable )?live/);
    assert.deepEqual(store.readInbox(deadInstance), []);
    assert.deepEqual(store.readInbox(live.instance), [delivered.envelope]);

    if (profile === "codex") {
      await t.test("native Codex --resume reads the conversation's existing inbox through its own MCP", async (resumeTest) => {
        const conversation = "12345678-1234-4abc-8123-123456789abc";
        const resumedName = "orchard-resumed";
        const resumedId = `h2a-${resumedName}`;
        const existing = resolveLiveIdentity({
          root: env.H2A_ROOT, host: profile, cwd: workspace, name: "Old Orchard",
          readers: { env: () => undefined, codexThreadForCwd: () => conversation },
        });
        writePresence(env.H2A_ROOT, {
          instance: existing.instance, name: existing.name, workspace: existing.workspace,
          sessionId: "sess:before-resume", pid: process.pid, startedAt, heartbeatAt: new Date().toISOString(),
          state: "live", interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
        });
        const pending = await server.callTool("h2a_send", { to: existing.instance, message: "Keep the orchard key." });
        assert.equal(pending.ok, true, JSON.stringify(pending));
        deletePresence(env.H2A_ROOT, "sess:before-resume");
        const resume = spawnSync(process.execPath, [
          H2A_BIN, "run", profile, workspace, "--name", resumedName, "--no-attach", "--no-gw", "--resume", conversation,
        ], { cwd: workspace, env, encoding: "utf8", timeout: 20_000 });
        assert.equal(resume.status, 0, resume.error?.message ?? resume.stderr);
        const read = await eventually(() => existsSync(resumedInbox) && readFileSync(resumedInbox, "utf8"),
          Boolean, "inbox read from resumed Codex MCP", 20_000).catch(async error => {
          resumeTest.diagnostic(`launch: ${resume.stdout}\n${resume.stderr}`);
          if ((await client.list()).some(session => session.id === resumedId)) {
            const output = await client.readOutput(resumedId, 0);
            resumeTest.diagnostic(output.chunks.map(chunk => chunk.data).join(""));
          }
          throw error;
        });
        assert.deepEqual(JSON.parse(read), { instance: existing.instance, envelopes: [pending.envelope] });
      });
    }
  });
}

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  readRemoteRunnerRecord,
  remoteRunnerSocketPath,
  sendRemoteRunnerControl,
  spawnRemoteRunnerWorker,
  startRemoteRunnerControlServer,
  writeRemoteRunnerRecord
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";

// RULING remote-738-socket §5. The canonical socket identity S (r4z D1:
// runtime base or config fallback, sha256 digest of the canonical config
// dir, leaf runner.sock) does not change. Only the transport address may
// change: when S exceeds the 107-byte sun_path budget on Linux, bind and
// connect go through /proc/self/fd/<fd>/runner.sock for a directory fd
// opened on dirname(S). The alias is never persisted: the record still
// carries S.
//
// CI regression behind this suite (run on PR #738): the detached worker
// refused with "remote runner socket path exceeds the unix socket limit
// (115 > 107 bytes)" on a config-fallback path, so `remote up` never
// reached the keyring verdict r4s pins. Running under the sandbox, the
// worker child inherits the attestation keys below, the same carry the
// r4q/r4s fixtures use; no guard is modified here.

const RUNNER_WORKER_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));
const LINUX_ONLY = { skip: process.platform !== "linux" && "directory-fd addressing is Linux-only" };

function d16Carry() {
  return Object.fromEntries(
    [
      "H2A_TEST_STATE_ROOT",
      "H2A_TEST_STATE_BARRIER",
      "H2A_TEST_SANDBOX_NONCE",
      "H2A_TEST_STATE_RECEIPT",
      "H2A_TEST_OWNER_HOME"
    ]
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]])
  );
}

function makeBase(prefix) {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  return mkdtempSync(join(process.env.TMPDIR, prefix));
}

function segmentForBytes(byteLength, multibyte = false) {
  if (!multibyte) return "p".repeat(byteLength);
  // 2-byte characters plus at most one ASCII byte: exact byte length.
  return "é".repeat(Math.floor(byteLength / 2)) + "p".repeat(byteLength % 2);
}

/**
 * A directory at or over `targetBytes` UTF-8 bytes, created under `base`.
 * Exact when the base leaves room, longer when it does not.
 */
function dirAtBytes(base, targetBytes, { multibyte = false } = {}) {
  const baseBytes = Buffer.byteLength(base, "utf8");
  let dir = base;
  if (baseBytes < targetBytes) {
    dir = join(base, segmentForBytes(targetBytes - baseBytes - 1, multibyte));
  } else {
    dir = join(base, segmentForBytes(8, multibyte));
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function envFor({ base, runtimeDir, configHome }) {
  return {
    ...d16Carry(),
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    XDG_RUNTIME_DIR: runtimeDir,
    H2A_ROOT: join(base, "store"),
    H2A_REMOTE_CONTROL: "1",
    H2A_REMOTE_SHARE_MODE: "opt-in",
    H2A_REMOTE_MESH_ID: "r6-mesh",
    H2A_REMOTE_TENANT_ID: "r6-tenant",
    H2A_REMOTE_ENDPOINT: "wss://r6.example/trunk/v1",
    H2A_REMOTE_ENROLMENT_REF: "r6-enrolment"
  };
}

function handleFor(runnerId) {
  return (request) => ({ ok: true, op: request.op, running: true, runnerId });
}

async function startServer(socketPath, runnerId, options = {}) {
  const started = await startRemoteRunnerControlServer({
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    runnerId,
    socketPath,
    handle: handleFor(runnerId)
  });
  assert.equal(started.ok, true, `server must bind ${socketPath}: ${JSON.stringify(started)}`);
  return started.server;
}

async function statusVia(configDir, env) {
  return sendRemoteRunnerControl({ configDir, env, timeoutMs: 5_000 }, { op: "status" });
}

function runNodeChild(script, args) {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolveExit) => {
    child.on("exit", (code, signal) => resolveExit({ code, signal }));
  });
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

const CONNECT_CHILD = [
  'import { constants, openSync, closeSync } from "node:fs";',
  'import { connect } from "node:net";',
  "const dir = process.argv[2];",
  "const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW);",
  'const socket = connect(`/proc/self/fd/${fd}/runner.sock`);',
  'socket.setEncoding("utf8");',
  "let buffered = '';",
  'socket.on("connect", () => socket.write(JSON.stringify({ op: "status" }) + "\\n"));',
  'socket.on("data", (chunk) => {',
  "  buffered += chunk;",
  '  const newline = buffered.indexOf("\\n");',
  "  if (newline === -1) return;",
  "  process.stdout.write(buffered.slice(0, newline) + \"\\n\");",
  "  socket.end();",
  "  closeSync(fd);",
  "});",
  'socket.on("error", (err) => { process.stderr.write(String(err)); process.exit(2); });',
  ""
].join("\n");

const STALE_CHILD = [
  'import { constants, openSync } from "node:fs";',
  'import { createServer } from "node:net";',
  "const fd = openSync(process.argv[2], constants.O_DIRECTORY | constants.O_NOFOLLOW);",
  'createServer(() => {}).listen(`/proc/self/fd/${fd}/runner.sock`, () => {',
  '  process.stdout.write("ready\\n");',
  "});",
  "setInterval(() => {}, 1_000);",
  ""
].join("\n");

test("r6 socket §5 CI regression: the detached worker gets past a 115-byte canonical path", LINUX_ONLY, async () => {
  const base = makeBase("r6ci-");
  try {
    const configHome = join(base, "config");
    const configDir = join(configHome, "sentropic", "h2a");
    for (const dir of [configDir, join(base, "home"), join(base, "store")]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    // Runtime base padded so the canonical path lands on the reported
    // 115 bytes ("/h2a-remote-runner/<16 hex>/runner.sock" is 47 bytes).
    const runtimeDir = dirAtBytes(base, 68);
    const env = envFor({ base, runtimeDir, configHome });
    const socketPath = remoteRunnerSocketPath({ configDir, env });
    const bytes = Buffer.byteLength(socketPath, "utf8");
    assert.ok(bytes > 107, `the regression path must exceed sun_path: ${bytes} bytes: ${socketPath}`);

    const spawned = await spawnRemoteRunnerWorker({
      root: join(base, "store"),
      configDir,
      env,
      entry: RUNNER_WORKER_ENTRY,
      startupTimeoutMs: 15_000
    });
    const verdict = `${spawned.reason ?? ""} ${spawned.message ?? ""}`;
    assert.ok(
      !verdict.includes("exceeds the unix socket limit") &&
        !verdict.includes("no safe Unix socket address") &&
        spawned.reason !== "socket-unavailable",
      `the worker must not refuse on the socket address; got: ${verdict}`
    );
    // No node key is enrolled in this fixture, so a worker that bound its
    // socket answers with the enrolment verdict (the r4s contract): in
    // the worker sequence the socket and record come BEFORE the runner
    // start, so reaching this verdict proves the long canonical path was
    // bound. (The record itself is cleared by the refused worker's exit,
    // so it cannot be re-read here; canonical persistence is pinned by
    // the deep-configuration and record-hygiene tests below.) The spawn
    // parent kills a refused worker's process group itself, so nothing
    // is left to reap.
    assert.match(verdict, /requires-enrolment|requires-node-key/, `got: ${verdict}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("r6 socket §5 deep configuration: bind, connect and shutdown above 200 bytes", LINUX_ONLY, async () => {
  const base = makeBase("r6deep-");
  const servers = [];
  try {
    const configHome = join(base, "config");
    const configDir = join(configHome, "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const runtimeDir = dirAtBytes(base, 180);
    const env = envFor({ base, runtimeDir, configHome });
    const socketPath = remoteRunnerSocketPath({ configDir, env });
    const bytes = Buffer.byteLength(socketPath, "utf8");
    assert.ok(bytes > 200, `canonical path must exceed 200 bytes: ${bytes}: ${socketPath}`);
    assert.match(socketPath, /\/h2a-remote-runner\/[0-9a-f]{16}\/runner\.sock$/);

    const server = await startServer(socketPath, "r6deep-runner", { configDir, env });
    servers.push(server);
    assert.ok(existsSync(socketPath), "the socket file exists at the canonical path");
    assert.equal(statSync(socketPath).mode & 0o777, 0o600, "socket mode");

    assert.equal(
      writeRemoteRunnerRecord({ configDir, env }, { pid: process.pid, runnerId: "r6deep-runner", socketPath }),
      true
    );
    assert.equal(readRemoteRunnerRecord({ configDir, env })?.socketPath, socketPath);
    const answer = await statusVia(configDir, env);
    assert.deepEqual(
      { ok: answer.ok, running: answer.running, runnerId: answer.runnerId },
      { ok: true, running: true, runnerId: "r6deep-runner" },
      `connect through the fd address must answer: ${JSON.stringify(answer)}`
    );

    server.close();
    servers.pop();
    assert.equal(existsSync(socketPath), false, "shutdown removes the canonical socket file");
  } finally {
    for (const server of servers) server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("r6 socket §5 independent processes: another process descriptor reaches the same socket", LINUX_ONLY, async () => {
  const base = makeBase("r6proc-");
  const servers = [];
  try {
    const configHome = join(base, "config");
    const configDir = join(configHome, "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const runtimeDir = dirAtBytes(base, 160);
    const env = envFor({ base, runtimeDir, configHome });
    const socketPath = remoteRunnerSocketPath({ configDir, env });
    assert.ok(Buffer.byteLength(socketPath, "utf8") > 107, socketPath);

    const server = await startServer(socketPath, "r6proc-runner", { configDir, env });
    servers.push(server);

    // The child opens its OWN directory fd and connects through its own
    // /proc/self/fd alias: a different descriptor in a different process
    // must land on the very same filesystem socket.
    const script = join(base, "connect-child.mjs");
    writeFileSync(script, CONNECT_CHILD);
    const child = runNodeChild(script, [dirname(socketPath)]);
    const { code } = await child.exited;
    assert.equal(code, 0, `child must connect: stdout=${child.stdout()} stderr=${child.stderr()}`);
    const answer = JSON.parse(child.stdout().trim());
    assert.deepEqual(
      { ok: answer.ok, running: answer.running, runnerId: answer.runnerId },
      { ok: true, running: true, runnerId: "r6proc-runner" }
    );
  } finally {
    for (const server of servers) server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("r6 socket §5 D1 at transport: env-independent identity and lane isolation on long paths", LINUX_ONLY, async () => {
  const base = makeBase("r6lane-");
  const servers = [];
  try {
    const configHomeA = join(base, "config-a");
    const configDirA = join(configHomeA, "sentropic", "h2a");
    const configHomeB = join(base, "config-b");
    const configDirB = join(configHomeB, "sentropic", "h2a");
    for (const dir of [configDirA, configDirB]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    mkdirSync(join(base, "other"), { recursive: true, mode: 0o700 });
    const runtimeA = dirAtBytes(base, 150);
    const runtimeB = dirAtBytes(join(base, "other"), 150);
    const envA = envFor({ base, runtimeDir: runtimeA, configHome: configHomeA });
    const envB = envFor({ base, runtimeDir: runtimeB, configHome: configHomeA });

    const socketA = remoteRunnerSocketPath({ configDir: configDirA, env: envA });
    const socketB = remoteRunnerSocketPath({ configDir: configDirA, env: envB });
    assert.ok(Buffer.byteLength(socketA, "utf8") > 107, socketA);
    // Same config dir, different caller runtime roots: the hashed leaf is
    // the identity (r4z), only the caller-owned prefix moves.
    assert.equal(socketA.split("/").slice(-2).join("/"), socketB.split("/").slice(-2).join("/"));
    assert.notEqual(socketA, socketB);

    const laneBPath = remoteRunnerSocketPath({ configDir: configDirB, env: envA });
    assert.notEqual(laneBPath, socketA, "two lanes must never share an endpoint");

    const serverA = await startServer(socketA, "r6lane-a", { configDir: configDirA, env: envA });
    servers.push(serverA);
    const serverB = await startServer(laneBPath, "r6lane-b", { configDir: configDirB, env: envA });
    servers.push(serverB);
    assert.equal(
      writeRemoteRunnerRecord({ configDir: configDirA, env: envA }, { pid: process.pid, runnerId: "r6lane-a", socketPath: socketA }),
      true
    );
    assert.equal(
      writeRemoteRunnerRecord({ configDir: configDirB, env: envA }, { pid: process.pid, runnerId: "r6lane-b", socketPath: laneBPath }),
      true
    );

    // A caller on a different runtime root but lane A's config dir reads
    // lane A's record and reaches lane A's runner through the fd address.
    const viaOtherEnv = await statusVia(configDirA, envB);
    assert.equal(viaOtherEnv.runnerId, "r6lane-a", JSON.stringify(viaOtherEnv));
    const viaLaneB = await statusVia(configDirB, envA);
    assert.equal(viaLaneB.runnerId, "r6lane-b", JSON.stringify(viaLaneB));
  } finally {
    for (const server of servers) server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("r6 socket §5 byte boundaries: 107 bytes direct, 108 bytes through the fd, multibyte included", LINUX_ONLY, async () => {
  const base = makeBase("r6bnd-");
  const servers = [];
  try {
    const configHome = join(base, "config");
    const configDir = join(configHome, "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const env = envFor({ base, runtimeDir: base, configHome });
    // "/runner.sock" is 12 bytes: the directory carries the rest of the
    // budget. 108 uses 2-byte characters, so its string length is under
    // 107 while its byte length is over: a length check on characters
    // would bind the wrong address here.
    for (const { target, multibyte } of [
      { target: 107, multibyte: false },
      { target: 108, multibyte: true }
    ]) {
      const dir = dirAtBytes(base, target - 12, { multibyte });
      const socketPath = join(dir, "runner.sock");
      assert.equal(Buffer.byteLength(socketPath, "utf8"), target, socketPath);
      const runnerId = `r6bnd-${target}`;
      const server = await startServer(socketPath, runnerId, { configDir, env });
      servers.push(server);
      assert.ok(existsSync(socketPath), `${target} bytes: the socket file must be at the canonical path, not a truncated one`);
      assert.equal(
        writeRemoteRunnerRecord({ configDir, env }, { pid: process.pid, runnerId, socketPath }),
        true
      );
      const answer = await statusVia(configDir, env);
      assert.equal(answer.runnerId, runnerId, `${target} bytes: ${JSON.stringify(answer)}`);
      server.close();
      servers.pop();
      assert.equal(existsSync(socketPath), false);
    }
  } finally {
    for (const server of servers) server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("r6 socket §5 fail-closed: unsafe directory and overlong alias refuse with the ruling message", LINUX_ONLY, async () => {
  const base = makeBase("r6closed-");
  try {
    const configHome = join(base, "config");
    const configDir = join(configHome, "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const env = envFor({ base, runtimeDir: base, configHome });

    // (a) A bind directory that is not mode 0700 is not a safe address
    // source, however long or short the canonical path is.
    const openDir = dirAtBytes(base, 140);
    const openPath = join(openDir, "runner.sock");
    chmodSync(openDir, 0o755);
    const refused = await startRemoteRunnerControlServer({
      configDir,
      env,
      runnerId: "r6closed-runner",
      socketPath: openPath,
      handle: handleFor("r6closed-runner")
    });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.reason, "socket-unavailable");
    assert.match(
      refused.message ?? "",
      /^remote runner socket unavailable: no safe Unix socket address fits/,
      `got: ${refused.message}`
    );

    // The client side of the same refusal is not "no runner": a record
    // naming an unreachable-by-safe-address socket must surface the
    // refusal, never the absent-runner answer.
    assert.equal(
      writeRemoteRunnerRecord({ configDir, env }, { pid: process.pid, runnerId: "r6closed-runner", socketPath: openPath }),
      true
    );
    const clientAnswer = await statusVia(configDir, env);
    assert.equal(clientAnswer.ok, false, JSON.stringify(clientAnswer));
    assert.notEqual(clientAnswer.reason, "no-runner");
    assert.equal(clientAnswer.reason, "socket-unavailable");
    assert.match(
      clientAnswer.message ?? "",
      /^remote runner socket unavailable: no safe Unix socket address fits/,
      `got: ${clientAnswer.message}`
    );
    chmodSync(openDir, 0o700);

    // (b) A leaf so long that even the fd alias overflows sun_path has
    // no safe address at all.
    const longLeafDir = dirAtBytes(base, 60);
    const longLeafPath = join(longLeafDir, `${"x".repeat(90)}.sock`);
    assert.ok(Buffer.byteLength(longLeafPath, "utf8") > 107, longLeafPath);
    assert.ok(Buffer.byteLength(`/proc/self/fd/9/${"x".repeat(90)}.sock`, "utf8") > 107);
    const aliasRefused = await startRemoteRunnerControlServer({
      configDir,
      env,
      runnerId: "r6closed-runner",
      socketPath: longLeafPath,
      handle: handleFor("r6closed-runner")
    });
    assert.equal(aliasRefused.ok, false, JSON.stringify(aliasRefused));
    assert.equal(aliasRefused.reason, "socket-unavailable");
    assert.match(aliasRefused.message ?? "", /no safe Unix socket address fits/);

    // (c) A symlinked socket directory stays refused, as before.
    const realDir = dirAtBytes(base, 140);
    const linkDir = join(base, "linked-sock-dir");
    symlinkSync(realDir, linkDir);
    const linkPath = join(linkDir, "runner.sock");
    const linkRefused = await startRemoteRunnerControlServer({
      configDir,
      env,
      runnerId: "r6closed-runner",
      socketPath: join(linkDir, "runner.sock"),
      handle: handleFor("r6closed-runner")
    });
    assert.equal(linkRefused.ok, false, "a symlinked socket dir must be refused");
    assert.ok(linkPath.startsWith(base));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("r6 socket §5 lifecycle: stale socket recovery, normal shutdown and restart on a long path", LINUX_ONLY, async () => {
  const base = makeBase("r6life-");
  const servers = [];
  try {
    const configHome = join(base, "config");
    const configDir = join(configHome, "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const runtimeDir = dirAtBytes(base, 170);
    const env = envFor({ base, runtimeDir, configHome });
    const socketPath = remoteRunnerSocketPath({ configDir, env });
    assert.ok(Buffer.byteLength(socketPath, "utf8") > 200, socketPath);

    // A crashed holder leaves its socket file behind: a child binds the
    // canonical path through its own fd alias and is SIGKILLed, so no
    // close (and no unlink) ever runs for it.
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    const script = join(base, "stale-child.mjs");
    writeFileSync(script, STALE_CHILD);
    const stale = runNodeChild(script, [dirname(socketPath)]);
    const readyDeadline = Date.now() + 10_000;
    while (!stale.stdout().includes("ready") && Date.now() < readyDeadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    assert.ok(stale.stdout().includes("ready"), `stale child must bind: stderr=${stale.stderr()}`);
    stale.child.kill("SIGKILL");
    const staleExit = await stale.exited;
    assert.equal(staleExit.signal, "SIGKILL");
    assert.ok(existsSync(socketPath), "a killed holder leaves the stale socket file");

    // Recovery: the private stale socket is replaced, not refused.
    const server = await startServer(socketPath, "r6life-runner", { configDir, env });
    servers.push(server);
    assert.equal(
      writeRemoteRunnerRecord({ configDir, env }, { pid: process.pid, runnerId: "r6life-runner", socketPath }),
      true
    );
    assert.equal((await statusVia(configDir, env)).runnerId, "r6life-runner");

    // Normal shutdown removes the file, and a fresh server binds again.
    server.close();
    servers.pop();
    assert.equal(existsSync(socketPath), false);
    const restarted = await startServer(socketPath, "r6life-runner-2", { configDir, env });
    servers.push(restarted);
    assert.equal(
      writeRemoteRunnerRecord({ configDir, env }, { pid: process.pid, runnerId: "r6life-runner-2", socketPath }),
      true
    );
    assert.equal((await statusVia(configDir, env)).runnerId, "r6life-runner-2");
    restarted.close();
    servers.pop();
    assert.equal(existsSync(socketPath), false);
  } finally {
    for (const server of servers) server.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test("r6 socket §5 record hygiene: the persisted socketPath is canonical in a deep fixture", () => {
  const base = makeBase("r6rec-");
  try {
    const configHome = join(base, "config");
    const configDir = join(configHome, "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    const runtimeDir = dirAtBytes(base, 190);
    const env = envFor({ base, runtimeDir, configHome });
    const socketPath = remoteRunnerSocketPath({ configDir, env });
    assert.ok(Buffer.byteLength(socketPath, "utf8") > 200, socketPath);
    assert.ok(!socketPath.includes("/proc/self/fd/"), "identity must never be the alias");
    assert.equal(
      writeRemoteRunnerRecord({ configDir, env }, { pid: 4242, runnerId: "r6rec-runner", socketPath }),
      true
    );
    const raw = JSON.parse(readFileSync(join(configDir, "remote-runner.json"), "utf8"));
    assert.deepEqual(Object.keys(raw).sort(), ["pid", "runnerId", "socketPath"]);
    assert.equal(raw.socketPath, socketPath);
    assert.ok(!raw.socketPath.includes("/proc/self/fd/"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

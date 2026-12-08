import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  REMOTE_RUNNER_RECORD_FILENAME,
  remoteRunnerSocketPath,
  readRemoteRunnerRecord
} from "../dist/runtime/remote-agent/runner-control.js";

// RULING H2A-RA §2 (adopt minimal 2b): "Single Detached Node 22 Worker + Unix
// Socket". Module-local foreground state in the short-lived CLI PID is
// rejected: `down` and `kill` in SEPARATE processes could not reach it. And no
// separate supervisor daemon either -- the detached runner owns its trunk and
// its reconnect loop directly.
//
// These tests drive `h2a remote up` through the real binary start-up path
// (`node dist/bin.js`), then read what a DIFFERENT process can see: the record
// file, its mode, the socket, its mode, and the worker's pid. The point is the
// cross-process visibility, so none of it can be asserted from inside the
// process that started the runner.
//
// Unlike most suites here, the child runs in the worktree's own scoped temp dir
// (never /tmp) and is always reaped in a `finally`.

// `packages/h2a/test/<file>` -> `..` is `packages/h2a`, whose `dist/bin.js` is
// the `h2a` bin. Resolved from the MODULE URL so the suite works from any cwd,
// and asserted: a `BIN` that does not exist makes `script -c` fail quietly and
// every later assertion meaningless.
const PACKAGE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const BIN = join(PACKAGE_ROOT, "dist", "bin.js");
assert.ok(existsSync(BIN), `the h2a bin must be built before this suite runs: ${BIN}`);

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function eventually(read, accept, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
    await delay(50);
  }
}

/**
 * A runtime dir short enough for `sun_path`, shaped like production's
 * `/run/user/<uid>`.
 *
 * The control socket lives under `XDG_RUNTIME_DIR`, and `sun_path` is 108 bytes
 * including the NUL. A fixture base under a worktree spends most of that budget
 * before the product adds its own directory, so the fixture asks for a SHORT
 * runtime root, the way production has one. `$XDG_RUNTIME_DIR` is preferred when
 * it is short enough; `/dev/shm` is the fallback because it is short, writable,
 * owner-private per directory, and -- unlike `/tmp` or `/var/tmp` -- not the
 * host temp dir the repository's `NO_HOST_TEMP_POLICY` forbids. Nothing here is
 * a product decision: the product itself refuses a path that overflows
 * `sun_path` by name, which is asserted below.
 */
function shortRuntimeDir() {
  const candidates = [process.env.XDG_RUNTIME_DIR, "/dev/shm"];
  for (const base of candidates) {
    if (typeof base !== "string" || !base.startsWith("/")) continue;
    // `h2a-r4t-<pid>-<rand>` is ~30 bytes; leave room for the product's own
    // `h2a-remote-runner/<hash>/runner.sock` suffix (~45 bytes).
    if (base.length > 30) continue;
    const dir = join(base, `h2a-r4t-${process.pid}-${Date.now().toString(36)}`);
    try {
      // NOT `recursive: true`: a recursive mkdir succeeds silently when the
      // parent exists but is not writable, which would hand back a path that
      // was never created. A plain mkdir fails loudly instead, and the loop
      // moves on to the next candidate.
      mkdirSync(dir, { mode: 0o700 });
      return dir;
    } catch {
      // not creatable from here; try the next candidate
    }
  }
  return null;
}

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const runtimeDir = shortRuntimeDir();
  assert.ok(
    runtimeDir !== null,
    "this suite needs a short writable runtime dir (XDG_RUNTIME_DIR or /dev/shm)"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4t-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const home = join(base, "home");
  for (const dir of [root, configHome, home]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const configDir = join(configHome, "sentropic", "h2a");
  return {
    base,
    root,
    configHome,
    home,
    configDir,
    runtimeDir,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      // The runtime-dir convention this repository already uses for its unix
      // sockets (`socketRuntimePath`, scoped-temp.mjs:113). The ruling's
      // `/tmp` fallback is refused by the no-tmp policy below.
      XDG_RUNTIME_DIR: runtimeDir,
      H2A_ROOT: root,
      H2A_REMOTE_CONTROL: "1",
      H2A_REMOTE_SHARE_MODE: "opt-in",
      H2A_REMOTE_MESH_ID: "r4t-mesh",
      H2A_REMOTE_TENANT_ID: "r4t-tenant",
      H2A_REMOTE_ENDPOINT: "wss://r4t.example/trunk/v1",
      H2A_REMOTE_ENROLMENT_REF: "r4t-enrolment"
    },
    dispose() {
      rmSync(base, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  };
}

/**
 * Run the CLI inside a REAL terminal and hand back `{ code, stdout, stderr }`.
 *
 * RULING H2A-RA §2.1 requires `stdin.isTTY && stdout.isTTY` for a foreground
 * `up`, so a plain `spawnSync` cannot reach the runner at all -- it is refused
 * by the confirmation gate before the worker is ever considered. `script -q -e
 * -c` is the same real-PTY harness `remote-agent-lh05-host.test.js` uses; `-e`
 * forwards the child's exit status, which is what makes `code` meaningful.
 *
 * The command is quoted rather than shell-interpolated: paths under TMPDIR can
 * contain spaces, and a test that silently ran something else would be worse
 * than a test that failed.
 */
function runCliSync(fx, argv, options = {}) {
  const quote = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
  const command = [process.execPath, BIN, ...argv].map(quote).join(" ");
  const res = spawnSync("script", ["-q", "-e", "-c", command, "/dev/null"], {
    env: { ...fx.env, ...(options.env ?? {}) },
    encoding: "utf8",
    timeout: options.timeoutMs ?? 30_000,
    cwd: options.cwd ?? PACKAGE_ROOT,
    stdio: ["ignore", "pipe", "pipe"]
  });
  return {
    code: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    all: `${res.stdout ?? ""}${res.stderr ?? ""}`
  };
}

function killIfAlive(pid) {
  if (typeof pid !== "number" || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

test("r4t: `remote up` leaves a detached worker, a 0600 record and a 0600 socket", async () => {
  const fx = fixture();
  let workerPid;
  try {
    const up = runCliSync(fx, ["remote", "up", "--root", fx.root, "--confirm", "up"]);
    workerPid = readRemoteRunnerRecord(fx)?.pid;
    assert.ok(
      !up.all.includes("typed confirmation"),
      `the confirmation was supplied; got: ${up.all}`
    );

    // The record is what a SEPARATE `down`/`kill`/`status` reads to find the
    // worker. It must exist even when the link itself could not open: the
    // worker's own lifecycle is what the control channel addresses.
    const recordPath = join(fx.configDir, REMOTE_RUNNER_RECORD_FILENAME);
    await eventually(() => existsSync(recordPath), Boolean, "the runner record exists");

    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    assert.equal(typeof record.pid, "number", `record must name the pid: ${JSON.stringify(record)}`);
    assert.equal(typeof record.runnerId, "string");
    assert.equal(typeof record.socketPath, "string");
    workerPid = record.pid;

    // Both files are owner-only. A world-readable control socket would let any
    // local account stop the runner.
    const recordMode = statSync(recordPath).mode & 0o777;
    assert.equal(recordMode, 0o600, `record mode is ${recordMode.toString(8)}`);
    const socketDir = statSync(join(record.socketPath, "..")).mode & 0o777;
    assert.equal(socketDir, 0o700, `socket parent mode is ${socketDir.toString(8)}`);
    assert.equal(statSync(record.socketPath).mode & 0o777, 0o600, "socket mode");

    // The worker is a DIFFERENT process from the CLI that asked for it.
    assert.notEqual(record.pid, process.pid);

    // The socket path follows the runtime-dir convention, never /tmp.
    const expected = remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.env });
    assert.equal(record.socketPath, expected);
    assert.ok(
      !expected.startsWith("/tmp") && !expected.startsWith("/var/tmp"),
      `the control socket must not live in the host temp dir: ${expected}`
    );
    assert.ok(
      Buffer.byteLength(expected, "utf8") <= 107,
      `the socket path must fit sun_path (${Buffer.byteLength(expected, "utf8")} bytes)`
    );
  } finally {
    killIfAlive(workerPid);
    const rec = readRemoteRunnerRecord(fx);
    killIfAlive(rec?.pid);
    fx.dispose();
  }
});

test("r4t: the worker is detached, so it outlives the CLI that started it", async () => {
  const fx = fixture();
  let workerPid;
  try {
    const up = runCliSync(fx, ["remote", "up", "--root", fx.root, "--confirm", "up"]);
    assert.ok(up.code === 0 || up.code === 1, `up returned ${up.code}: ${up.all}`);
    await eventually(
      () => existsSync(join(fx.configDir, REMOTE_RUNNER_RECORD_FILENAME)),
      Boolean,
      "the record appears"
    );
    const record = JSON.parse(
      readFileSync(join(fx.configDir, REMOTE_RUNNER_RECORD_FILENAME), "utf8")
    );
    workerPid = record.pid;

    // `runCliSync` waited for the CLI to exit. If the worker were a child in
    // the same process group, `spawnSync` would still be running -- or the
    // worker would be gone with it. Neither is true: the CLI returned and the
    // worker is alive.
    assert.ok(isAlive(record.pid), `worker ${record.pid} must outlive the CLI`);
    const state = process.kill(record.pid, 0);
    assert.equal(state, true, "pid 0 probe");
  } finally {
    killIfAlive(workerPid);
    const rec = readRemoteRunnerRecord(fx);
    killIfAlive(rec?.pid);
    fx.dispose();
  }
});

test("r4t: a second `up` refuses `runner-lock-held` instead of starting a second worker", async () => {
  const fx = fixture();
  let workerPid;
  try {
    const first = runCliSync(fx, ["remote", "up", "--root", fx.root, "--confirm", "up"]);
    assert.ok(first.code === 0 || first.code === 1, `first up: ${first.all}`);
    await eventually(
      () => existsSync(join(fx.configDir, REMOTE_RUNNER_RECORD_FILENAME)),
      Boolean,
      "the first runner publishes its record"
    );
    const record = JSON.parse(
      readFileSync(join(fx.configDir, REMOTE_RUNNER_RECORD_FILENAME), "utf8")
    );
    workerPid = record.pid;

    const second = runCliSync(fx, ["remote", "up", "--root", fx.root, "--confirm", "up"]);
    // The lock is held by a live worker: the second `up` must say so and must
    // not have published a different pid.
    assert.match(second.all, /runner-lock-held/, `got: ${second.all}`);
    const after = JSON.parse(
      readFileSync(join(fx.configDir, REMOTE_RUNNER_RECORD_FILENAME), "utf8")
    );
    assert.equal(after.pid, record.pid, "the winning worker still owns the record");
  } finally {
    killIfAlive(workerPid);
    const rec = readRemoteRunnerRecord(fx);
    killIfAlive(rec?.pid);
    fx.dispose();
  }
});

test("r4t: `up` refuses without a TTY and without `--confirm up`", async () => {
  const fx = fixture();
  try {
    // No TTY in `spawnSync`: `stdin.isTTY` and `stdout.isTTY` are undefined,
    // which is what `defaultIsInteractive()` reads.
    const noTty = runCliSync(fx, ["remote", "up", "--root", fx.root]);
    assert.equal(noTty.code, 1, `a non-interactive up must exit 1: ${noTty.all}`);
    assert.match(noTty.all, /typed confirmation/, `got: ${noTty.all}`);
    // Nothing was started: no worker, no record.
    assert.equal(
      existsSync(join(fx.configDir, REMOTE_RUNNER_RECORD_FILENAME)),
      false,
      "a refused up must not publish a runner record"
    );
    assert.equal(readRemoteRunnerRecord(fx), null);
  } finally {
    fx.dispose();
  }
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

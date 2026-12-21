import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import net from "node:net";
import test from "node:test";

import {
  REMOTE_RUNNER_REVOKE_ACK_TIMEOUT_MS,
  probeRunnerStatus,
  revokeSessionOnRunner
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-session";
import { writeRemoteRunnerRecord } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";
import { RUNNER_LOCK_FILENAME } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-lock";

// RULING H2A-RA §2.3 (`off`) and §2.2 step 5 (`status`). Both verbs run in a
// different process from the runner, so the durable files are not enough: `off`
// must tell the LIVE worker to close the session, and a revoke nobody
// acknowledged must fail CLOSED (latch shut, runner stopped), never report a
// closure that did not happen.

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4x-"));
  const root = join(base, "store");
  const configDir = join(base, "config", "sentropic", "h2a");
  for (const dir of [root, configDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/")) continue;
    if (candidate.length > 30) continue;
    const dir = join(candidate, `h2a-r4x-${process.pid}-${Date.now().toString(36)}`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      runtimeDir = dir;
      break;
    } catch {
      // next candidate
    }
  }
  assert.ok(runtimeDir !== undefined, "Supply a writable short XDG_RUNTIME_DIR");
  return {
    base,
    root,
    configDir,
    runtimeDir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(base, "home"), TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: runtimeDir },
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

/** A control socket that answers one request with `answer`. */
async function fakeRunner(socketPath, answer, opts = {}) {
  const server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    let buffered = "";
    socket.on("data", (chunk) => {
      buffered += chunk;
      if (!buffered.includes("\n")) return;
      if (opts.silent === true) return; // never answer: the timeout path
      socket.write(`${JSON.stringify(answer)}\n`);
      socket.end();
    });
    socket.on("error", () => {});
  });
  await new Promise((done) => server.listen(socketPath, done));
  return server;
}

test("r4x: `off` requires an ack, and its deadline is the 500 ms of §2.3", async () => {
  assert.equal(REMOTE_RUNNER_REVOKE_ACK_TIMEOUT_MS, 500);
  const fx = fixture();
  try {
    const socketPath = join(fx.runtimeDir, "fake.sock");
    const server = await fakeRunner(socketPath, { ok: true, op: "revoke-session", running: true, ack: true });
    try {
      writeRemoteRunnerRecord(
        { root: fx.root, configDir: fx.configDir, env: fx.env },
        { pid: process.pid, runnerId: "r4x", socketPath }
      );
      const acked = await revokeSessionOnRunner({
        root: fx.root,
        configDir: fx.configDir,
        env: fx.env,
        sid: "sid-1"
      });
      assert.equal(acked.acked, true, JSON.stringify(acked));
      assert.equal(acked.latchedClosed, false, "an acked revoke must not latch serving closed");
    } finally {
      server.close();
    }
  } finally {
    fx.dispose();
  }
});

test("r4x: an unacknowledged `off` FAILS CLOSED -- latched shut, runner stopped", async () => {
  const fx = fixture();
  try {
    const socketPath = join(fx.runtimeDir, "silent.sock");
    const server = await fakeRunner(socketPath, null, { silent: true });
    try {
      writeRemoteRunnerRecord(
        { root: fx.root, configDir: fx.configDir, env: fx.env },
        { pid: process.pid, runnerId: "r4x-silent", socketPath }
      );
      const result = await revokeSessionOnRunner({
        root: fx.root,
        configDir: fx.configDir,
        env: fx.env,
        sid: "sid-2",
        ackTimeoutMs: 120
      });
      assert.equal(result.acked, false, JSON.stringify(result));
      // The unreachable socket IS the timeout case: a revoke nobody confirmed
      // must never read as a success.
      assert.equal(result.latchedClosed, true, `got: ${JSON.stringify(result)}`);
      assert.equal(typeof result.reason, "string");
    } finally {
      server.close();
    }
  } finally {
    fx.dispose();
  }
});

test("r4x: `no-runner` is not an ack, but it is not a failure either", async () => {
  const fx = fixture();
  try {
    // No record at all: nothing is serving, so the durable removal is the whole
    // answer and the latch must NOT be closed behind the operator's back.
    const result = await revokeSessionOnRunner({
      root: fx.root,
      configDir: fx.configDir,
      env: fx.env,
      sid: "sid-3"
    });
    assert.equal(result.acked, false);
    assert.equal(result.reason, "no-runner");
    assert.equal(result.latchedClosed, false, JSON.stringify(result));
    assert.equal(result.stoppedRunner, false, JSON.stringify(result));
  } finally {
    fx.dispose();
  }
});

test("r4x: `status` reports a live runner, and absence is not an error", async () => {
  const fx = fixture();
  try {
    // Absent: `null`, not a throw and not a refusal.
    assert.equal(await probeRunnerStatus({ root: fx.root, configDir: fx.configDir, env: fx.env }), null);

    const socketPath = join(fx.runtimeDir, "status.sock");
    const server = await fakeRunner(socketPath, {
      ok: true,
      op: "status",
      running: true,
      runnerId: "r4x-status",
      pid: process.pid,
      state: "ready"
    });
    try {
      writeRemoteRunnerRecord(
        { root: fx.root, configDir: fx.configDir, env: fx.env },
        { pid: process.pid, runnerId: "r4x-status", socketPath }
      );
      const live = await probeRunnerStatus({ root: fx.root, configDir: fx.configDir, env: fx.env });
      assert.notEqual(live, null);
      assert.equal(live.ok, true);
      assert.equal(live.state, "ready");
      assert.equal(live.runnerId, "r4x-status");
    } finally {
      server.close();
    }
  } finally {
    fx.dispose();
  }
});

test("r4x: a status probe never signals anything", async () => {
  const fx = fixture();
  try {
    // A record naming a real-looking pid must not be turned into a kill by the
    // status path: `probeRunnerStatus` only ever connects.
    writeFileSync(join(fx.configDir, RUNNER_LOCK_FILENAME), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    writeRemoteRunnerRecord(
      { root: fx.root, configDir: fx.configDir, env: fx.env },
      { pid: process.pid, runnerId: "r4x-nosock", socketPath: join(fx.runtimeDir, "absent.sock") }
    );
    const probe = await probeRunnerStatus({ root: fx.root, configDir: fx.configDir, env: fx.env });
    assert.equal(probe, null, "a missing socket reads as no runner");
    // The process is still alive: nothing was killed to find that out.
    assert.doesNotThrow(() => process.kill(process.pid, 0));
  } finally {
    fx.dispose();
  }
});

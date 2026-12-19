// Deterministic settle helpers for fixtures that race the OS or their own
// children. Pure Node stdlib, no sandbox preload: unit-tested in isolation by
// packages/h2a/test/fixture-settle.test.js.
import assert from "node:assert/strict";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

/** Bind port 0, read the kernel-assigned port, release it. */
export async function bindEphemeralPort(host = "127.0.0.1") {
  const listener = createServer();
  listener.listen(0, host);
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

/**
 * A released ephemeral port can be handed out again by the kernel on the next
 * bind. Callers that need pairwise-distinct endpoints get a port this
 * allocator never issued before; a kernel that keeps repeating fails closed.
 */
export function createDistinctPortAllocator(bind = bindEphemeralPort, { attempts = 64 } = {}) {
  const issued = new Set();
  return async () => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const port = await bind();
      if (!issued.has(port)) {
        issued.add(port);
        return port;
      }
    }
    throw new Error(`no distinct ephemeral port after ${attempts} binds`);
  };
}

/**
 * Wait until `read()` returns exactly one row owned by `id`. The losing row
 * retires asynchronously; a set that never converges fails with the last
 * observed owners.
 */
export async function untilSoleOwner(read, id, { timeout = 30_000, interval = 20 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const rows = await read();
    if (rows.length === 1 && rows[0].sessionId === id) return rows[0];
    if (Date.now() >= end) {
      assert.deepEqual(rows.map((row) => row.sessionId), [id], "sole owner barrier failed");
    }
    await delay(interval);
  }
}

const TRANSIENT = new Set(["ENOTEMPTY", "EBUSY"]);

/** Remove a fixture tree, retrying while late writers still populate it. */
export async function removeFixtureTree(dir, { rm = rmSync, retries = 10, retryDelay = 100 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      rm(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!TRANSIENT.has(error?.code) || attempt >= retries) throw error;
      await delay(retryDelay);
    }
  }
}

/**
 * spawnSync options with a hard timeout. With the default SIGTERM, spawnSync
 * waits for a child that ignores it and may then report status 0 alongside
 * ETIMEDOUT; SIGKILL bounds the call to the timeout.
 */
export function hardStopSync(options = {}) {
  return { ...options, killSignal: "SIGKILL" };
}

/** Reject a spawn error (ETIMEDOUT, ENOENT) independently of the exit status. */
export function assertSpawnSucceeded(result, label = "spawn") {
  if (result.error) assert.fail(label + ": " + (result.error.code ?? "") + " " + result.error.message + "\n" + (result.stderr ?? ""));
  assert.equal(result.status, 0, label + ": " + result.stderr);
}

const settled = (promise, ms) => {
  let timer;
  return Promise.race([promise.then(() => true),
    new Promise((resolve) => { timer = setTimeout(resolve, ms, false); })]).finally(() => clearTimeout(timer));
};

/**
 * Track a fixture host from spawn time. teardown() first captures the owned
 * process tree while the host still parents it (a host that exits on SIGTERM
 * reparents its pipe-holding descendants out of reach), sends SIGTERM, waits a
 * bounded time for the host to exit, then stops the captured owned processes
 * whether or not the host or its pipe-holding descendants are still alive,
 * hard-kills a surviving host, waits a bounded time for its stdio to close,
 * and always attempts removal. Every failure is collected and rethrown.
 */
export function trackFixtureHost(host) {
  const exited = new Promise((resolve) => host.once("exit", resolve));
  const closed = new Promise((resolve) => host.once("close", resolve));
  const dead = () => host.exitCode !== null || Boolean(host.signalCode);
  return {
    async teardown({ captureOwned, stopOwned, waitOwned, releaseOwned, remove, exitTimeout = 5_000, closeTimeout = 5_000 }) {
      const errors = [];
      const step = async (fn) => { try { await fn(); } catch (error) { errors.push(error); } };
      let captured;
      if (captureOwned) await step(async () => { captured = await captureOwned(); });
      await step(async () => {
        if (!dead()) host.kill("SIGTERM");
        if (!dead()) await settled(exited, exitTimeout);
      });
      await step(() => stopOwned(captured));
      await step(() => waitOwned(captured));
      await step(async () => {
        if (!dead()) host.kill("SIGKILL");
        if (!dead() && !await settled(exited, exitTimeout)) throw new Error("fixture host did not exit after SIGKILL");
        if (!await settled(closed, closeTimeout)) {
          host.stderr?.destroy();
          throw new Error("fixture host did not close its stdio within " + closeTimeout + "ms");
        }
      });
      if (releaseOwned) await step(() => releaseOwned(captured));
      await step(remove);
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, "fixture teardown failed: " + errors.map((error) => error.message).join("; "));
    },
  };
}

/**
 * Teardown options of the native PTY wake host (pty-native-wake-ownership
 * call site). The host's grandchildren (reader, provider, sidecar) outlive it,
 * hold its stderr pipe and still write into dir (ENOTEMPTY, job 155615761805).
 * captureOwned pins the host tree BEFORE SIGTERM: once the host exits, its
 * grandchildren are reparented out of its tree, and only those survivor pins
 * (privatePins) let isolation.stopPrivateNativeProcesses reach them before
 * removal (REVIEW-1169c B1, REVIEW-1169d). `isolation` is the native-isolation
 * API; `remove` defaults to the retried fixture-tree removal.
 */
export function nativeHostTeardownOptions({ host, env, dir, isolation, remove = () => removeFixtureTree(dir) }) {
  return {
    captureOwned: () => {
      try { return isolation.pinPrivateNativeProcess(host.pid, env); }
      catch (error) { if (!["ENOENT", "ESRCH"].includes(error.code)) throw error; }
    },
    stopOwned: () => isolation.stopPrivateNativeProcesses(env),
    waitOwned: () => isolation.waitForPrivateNativeProcesses(env),
    releaseOwned: (release) => release?.(),
    remove,
  };
}

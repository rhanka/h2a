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

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createCentralProgress } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/central-progress";
import { authenticatedHttpRequest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http";
import { mutationLockAsync, readLockQueueSnapshot } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";

const IDLE_QUEUE = { depth: 0, holderSeq: 0, holderLabel: null };

function tempDirectory(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  return dir;
}

// #826 increment A1 (design r2, 3.1-3.2): the counters are the only progress
// evidence a stuck central can still publish. They are pure memory: a snapshot
// never takes a lock, never reads a file, never starts a child.
test("A1: progress counters are monotonic and closing sticks at its first stamp", () => {
  let queue = { ...IDLE_QUEUE };
  const progress = createCentralProgress(() => queue);
  assert.deepEqual(progress.snapshot(), { sweepSeq: 0, requestsCompleted: 0, closingSince: null, lockQueue: { ...IDLE_QUEUE } });
  progress.sweepCompleted();
  progress.sweepCompleted();
  progress.requestCompleted();
  assert.equal(progress.snapshot().sweepSeq, 2, "one completed sweep, one increment");
  assert.equal(progress.snapshot().requestsCompleted, 1, "one completed request, one increment");
  // A frozen close must read as one instant, never as a moving age (H2a).
  progress.markClosing(1_000);
  progress.markClosing(2_000);
  assert.equal(progress.snapshot().closingSince, 1_000, "closingSince is stamped once and never moves");
  // The snapshot composes the live queue, so nothing in it is cached.
  queue = { depth: 2, holderSeq: 7, holderLabel: "mutation-lock" };
  assert.deepEqual(progress.snapshot().lockQueue, { depth: 2, holderSeq: 7, holderLabel: "mutation-lock" });
});

test("A1: the lock-queue snapshot takes no lock and touches no file", async () => {
  const dir = tempDirectory("a1-passive-queue-");
  try {
    assert.deepEqual(readLockQueueSnapshot(dir), { ...IDLE_QUEUE }, "a queue that never ran reads idle");
    const never = join(dir, "never-created");
    assert.deepEqual(readLockQueueSnapshot(never), { ...IDLE_QUEUE },
      "reading a queue must not create, open or stat a lock file");
    assert.equal(existsSync(never), false, "the passive read left the disk untouched");
    let held;
    await mutationLockAsync(dir, () => {
      held = readLockQueueSnapshot(dir);
      // A second read inside the critical section must answer, not refuse.
      readLockQueueSnapshot(dir);
    }, { label: "a1-holder" });
    assert.equal(held.depth, 1, "the held turn is visible as one outstanding turn (M2: no lock attempt)");
    assert.equal(held.holderSeq, 1, "a granted turn advances holderSeq");
    assert.equal(held.holderLabel, "a1-holder", "the holder label names the live turn");
    const released = readLockQueueSnapshot(dir);
    assert.equal(released.depth, 0, "a released turn leaves the queue empty");
    assert.equal(released.holderSeq, 1, "holderSeq never moves backwards");
    assert.equal(released.holderLabel, null, "no holder once nothing is held");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("A1: a running central publishes sweep, request and closing counters", { timeout: 60_000 }, async (t) => {
  const dir = tempDirectory("a1-central-progress-");
  const root = join(dir, "store");
  const runtimeBase = join(dir, "run");
  const workspace = join(dir, "workspace");
  mkdirSync(runtimeBase, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true, mode: 0o700 });
  // Injected clock: only this test moves the sweep, so the counts are exact.
  let sweep;
  const clock = {
    now: () => Date.now(),
    setInterval(fn) { sweep = fn; return 1; },
    clearInterval() { sweep = undefined; },
  };
  let central;
  t.after(async () => {
    try { await central?.stop(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  });
  central = await startCentralMcpServer({
    root, runtimeBase, physicalPrefix: dir, env: {}, clock,
    idleTimeoutMs: 200, sessionLeaseMs: 90_000,
  });
  assert.equal(central.kind, "started");
  const idle = central.progress();
  assert.equal(idle.sweepSeq, 0, "a fresh central has swept nothing yet");
  assert.equal(idle.requestsCompleted, 0);
  assert.equal(idle.closingSince, null, "a serving central is not closing");
  await sweep();
  await sweep();
  assert.equal(central.progress().sweepSeq, 2, "each completed sweep advances sweepSeq (H3)");
  const marker = JSON.parse(readFileSync(central.markerPath, "utf8"));
  const response = await authenticatedHttpRequest(central.markerPath, marker, central.endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream",
      "x-h2a-workspace": encodeURIComponent(workspace) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "a1-progress", version: "1" } } }),
  });
  assert.equal(response.status, 200, "the work path served the request");
  await response.text();
  assert.equal(central.progress().requestsCompleted, 1, "a served work request advances requestsCompleted");
  assert.equal(central.progress().closingSince, null, "serving did not stamp a close");
  await central.stop().catch(() => {});
  const closingSince = central.progress().closingSince;
  assert.equal(typeof closingSince, "number", "the stop stamps closingSince (H2a: closing true, age frozen)");
  assert.equal(central.progress().closingSince, closingSince, "closingSince never moves once set");
});

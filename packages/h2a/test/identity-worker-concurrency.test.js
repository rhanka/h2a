/**
 * Storm 2 — at most N identity workers run at once per central.
 *
 * The central forks one worker per attachment, and a (re)start attaches every
 * conductor at once: ~20 forks in the same tick, 4.2 GB of cold V8 heaps and
 * memory pressure past the oomd threshold. The resolution bottleneck is the
 * shared registry lock anyway, so running more than a couple of workers in
 * parallel buys no latency and costs a lot of memory.
 *
 * These cases pin the contract of the shared, FIFO-ordered gate:
 *   - never more than `limit` workers alive at once;
 *   - the order requests are admitted in is the order they were made;
 *   - a queued request whose attachment went away is DROPPED, never run;
 *   - a slot released by a failure is handed to the next request, not lost.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createIdentityController, createIdentityWorkerGate } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/identity-state";

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

test("the gate never admits more workers at once than its limit", async () => {
  const gate = createIdentityWorkerGate({ limit: 2 });
  // `live` mirrors what the central observes: a worker is live from admission
  // until its slot is released.
  let live = 0;
  let highWater = 0;
  const request = () => gate.acquire({ isAbandoned: () => false }).then((run) => {
    if (!run) return undefined;
    live += 1;
    highWater = Math.max(highWater, live);
    return { release: () => { live -= 1; run.release("resolved"); } };
  });
  const requests = [request(), request(), request(), request(), request()];
  await tick();
  await tick();
  assert.equal(live, 2, "only the first two requests hold a slot");
  // Freeing one slot admits exactly one more, never two.
  const held = await requests[0];
  held.release();
  await tick();
  await tick();
  assert.equal(live, 2, "a released slot admits the next request and no more");
  assert.ok(highWater <= 2, `never more than the limit ran at once (high water ${highWater})`);
  // The second holder (admitted above) frees its own slot; the drain releases
  // each admission exactly once through the run handle it was given.
  const later = requests.slice(1).map((request) => request.then((run) => run && run.release("resolved")));
  await Promise.all(later);
  assert.ok(highWater <= 2, "the limit holds across the whole drain");
});

test("the gate admits requests in the order they were made", async () => {
  const gate = createIdentityWorkerGate({ limit: 1 });
  const order = [];
  const first = gate.acquire({ isAbandoned: () => false }).then((run) => { order.push("first"); return run; });
  const second = gate.acquire({ isAbandoned: () => false }).then(() => order.push("second"));
  const third = gate.acquire({ isAbandoned: () => false }).then(() => order.push("third"));
  await tick();
  assert.deepEqual(order, ["first"], "nothing overtakes the running request");
  (await first).release("resolved");
  await tick();
  await tick();
  assert.deepEqual(order, ["first", "second"], "the queue is FIFO, not LIFO");
  void second;
  void third;
});

test("a queued request whose attachment is gone is dropped, never started", async () => {
  const gate = createIdentityWorkerGate({ limit: 1 });
  // Take the only slot, then queue a request whose attachment went away while
  // it waited.
  const running = await gate.acquire({ isAbandoned: () => false });
  const queued = gate.acquire({ isAbandoned: () => true });
  running.release("resolved");
  const outcome = await queued;
  assert.equal(outcome, undefined, "the dropped request resolves with nothing to run");
});

test("a slot released by a failure is handed to the next request", async () => {
  const gate = createIdentityWorkerGate({ limit: 1 });
  const running = await gate.acquire({ isAbandoned: () => false });
  let nextStarted = false;
  const queued = gate.acquire({ isAbandoned: () => false }).then(() => { nextStarted = true; });
  await tick();
  running.release("failed");
  await queued;
  await tick();
  assert.equal(nextStarted, true, "a failed attempt frees its slot like any other");
});

test("the limit comes from H2A_IDENTITY_WORKER_CONCURRENCY, defaulting to 2", async () => {
  assert.equal(createIdentityWorkerGate({ env: {} }).limit, 2);
  assert.equal(createIdentityWorkerGate({ env: { H2A_IDENTITY_WORKER_CONCURRENCY: "1" } }).limit, 1);
  assert.equal(createIdentityWorkerGate({ env: { H2A_IDENTITY_WORKER_CONCURRENCY: "5" } }).limit, 5);
  // Anything unparseable or nonsensical falls back to the default instead of
  // serialising every attachment or unbounded forking.
  assert.equal(createIdentityWorkerGate({ env: { H2A_IDENTITY_WORKER_CONCURRENCY: "0" } }).limit, 2);
  assert.equal(createIdentityWorkerGate({ env: { H2A_IDENTITY_WORKER_CONCURRENCY: "-3" } }).limit, 2);
  assert.equal(createIdentityWorkerGate({ env: { H2A_IDENTITY_WORKER_CONCURRENCY: "many" } }).limit, 2);
});

/**
 * The bound belongs to the CENTRAL, not to one attachment: a real central shares
 * one gate between every controller it serves. These cases drive the real
 * controller — not the gate alone — because that is where the bound is either
 * honoured or bypassed: a fork that skips `tryAcquire` sees a gate that is
 * always free and the limit silently disappears.
 */
function controllerOn(gate, spawned, holder) {
  return createIdentityController({
    request: { root: "/nonexistent/identity-worker-concurrency", host: "claude", cwd: "/nonexistent" },
    env: {},
    workerGate: gate,
    timeoutMs: 30_000,
    activate: () => ({ ok: true, sessionId: "s" }),
    spawnWorker: () => {
      spawned.push(1);
      // The worker stays alive until the case releases it: that is what makes
      // the concurrency visible.
      return {
        onPhase() {}, onObservation() {}, onExitWithoutResult() {}, onError() {}, onResolved() {},
        cancel() {},
        release: () => {},
        ...holder
      };
    }
  });
}

test("controllers sharing one gate never exceed the central's limit", async () => {
  const gate = createIdentityWorkerGate({ limit: 2 });
  const spawned = [];
  let live = 0;
  let highWater = 0;
  const holder = { onResolved() {} };
  const controllers = [1, 2, 3, 4, 5].map(() => {
    const controller = controllerOn(gate, spawned, {
      onResolved: () => { live += 1; highWater = Math.max(highWater, live); }
    });
    return controller;
  });
  for (const controller of controllers) controller.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(spawned.length, 2, `only two controllers forked a worker (forks: ${spawned.length})`);
  void holder;
  for (const controller of controllers) controller.cancel("transport_closed");
});

test("a controller cancelled while it waits for a slot never forks", async () => {
  const gate = createIdentityWorkerGate({ limit: 1 });
  const spawned = [];
  const first = controllerOn(gate, spawned, {});
  const second = controllerOn(gate, spawned, {});
  first.start();
  second.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawned.length, 1, "the second controller is queued on the central's gate");
  // The attachment goes away while it waits: nothing may be forked for it.
  second.cancel("transport_closed");
  first.cancel("transport_closed");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawned.length, 1, "the cancelled attachment never started a worker");
});

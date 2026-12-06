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

import { createIdentityWorkerGate } from "../dist/runtime/mcp/identity-state.js";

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

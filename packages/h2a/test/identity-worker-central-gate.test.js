/**
 * Storm 6 — the bound holds over the CENTRAL, not over one controller.
 *
 * Storm 2 added the gate, but the controllers a central serves did not really
 * use it: `launchWorker` forked whenever `gate.free()` said the way was clear,
 * and `free()` never took anything. `live` stayed at 0, `free()` stayed true,
 * and every attachment of a (re)start forked at once — the storm, still.
 *
 * These cases drive THREE controllers that share ONE gate, which is exactly how
 * a central serves its conductors, and pin:
 *   - never more than `limit` workers forked at once, whichever controller asks;
 *   - a slot comes back when its controller settles (cancel, failure, result),
 *     so the next queued controller is admitted — and only it;
 *   - a request whose attachment went away while it queued NEVER forks.
 *
 * The worker is a double: nothing here touches a store, a lock or a process.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  createIdentityController,
  createIdentityWorkerGate
} from "../dist/runtime/mcp/identity-state.js";

const REQUEST = { root: "/nonexistent/identity-worker-central-gate", host: "claude", cwd: "/tmp" };

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

/**
 * A worker double whose resolution is OURS to time: `settle()` reports the
 * result the parent would have received, so a worker is "live" exactly as long
 * as the test says.
 */
function workerDouble(onFork) {
  const callbacks = {};
  const double = {
    onPhase() {},
    onObservation() {},
    onError(cb) { callbacks.error = cb; },
    onExitWithoutResult(cb) { callbacks.exit = cb; },
    onResolved(cb) { callbacks.resolved = cb; },
    cancel(reason) { callbacks.cancelled = reason; },
    /** The parent's side of the same events: a reported failure, a silent exit. */
    fail(code, message) { callbacks.error(code, message); },
    exitSilently() { callbacks.exit(); },
    settle() {
      callbacks.resolved({
        kind: "identity_resolved",
        v: 1,
        identity: { instance: "claude:gate", host: "claude", action: "mint" }
      });
    },
    get settled() { return callbacks.resolved !== undefined; }
  };
  onFork(double);
  return double;
}

/** One controller of the shared central: same gate, visible forks. */
function controller(gate, forks) {
  return createIdentityController({
    request: REQUEST,
    env: {},
    workerGate: gate,
    activate: () => ({ ok: true, sessionId: "s" }),
    spawnWorker: () => workerDouble((double) => forks.push(double))
  });
}

test("three controllers on ONE gate never exceed its limit", async () => {
  const gate = createIdentityWorkerGate({ limit: 2 });
  const forks = [];
  const controllers = [controller(gate, forks), controller(gate, forks), controller(gate, forks)];
  for (const c of controllers) c.start();
  await tick();
  await tick();
  assert.equal(forks.length, 2,
    "a third attachment never forks while two workers hold the gate — whatever the controller");
  // Settling one worker frees exactly one slot: the queue admits the third, once.
  forks[0].settle();
  await tick();
  await tick();
  assert.equal(forks.length, 3, "a settled worker hands its slot to the queued controller");
  assert.equal(controllers.filter((c) => c.status().state === "identity_pending").length, 2,
    "the two admitted-and-unsettled attachments are the pending ones");
});

test("a controller cancelled while it queues never forks", async () => {
  const gate = createIdentityWorkerGate({ limit: 1 });
  const forks = [];
  const running = controller(gate, forks);
  const queued = controller(gate, forks);
  running.start();
  queued.start();
  await tick();
  assert.equal(forks.length, 1, "the second request is waiting for the only slot");
  // Its transport goes away while it waits: nothing must be forked for it.
  queued.cancel("transport closed");
  forks[0].settle();
  await tick();
  await tick();
  assert.equal(forks.length, 1, "a cancelled attachment must never fork a worker");
});

test("a slot released by a failure is handed to the next controller", async () => {
  const gate = createIdentityWorkerGate({ limit: 1 });
  const forks = [];
  const failing = controller(gate, forks);
  const waiting = controller(gate, forks);
  failing.start();
  waiting.start();
  await tick();
  assert.equal(forks.length, 1);
  // An error settles the failing attachment and must release its slot.
  forks[0].fail("identity_worker_failed", "boom");
  await tick();
  await tick();
  assert.equal(forks.length, 2, "a failure is not a leaked slot: the next controller runs");
});

test("a worker that exits without a result releases its slot", async () => {
  const gate = createIdentityWorkerGate({ limit: 1 });
  const forks = [];
  const first = controller(gate, forks);
  const second = controller(gate, forks);
  first.start();
  second.start();
  await tick();
  assert.equal(forks.length, 1);
  // The fork died before answering: a crash must not consume the central's
  // concurrency for the rest of the central's life.
  forks[0].exitSilently();
  await tick();
  await tick();
  assert.equal(forks.length, 2, "a crashed worker hands its slot back");
});

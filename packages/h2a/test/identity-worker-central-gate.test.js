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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createIdentityController,
  createIdentityWorkerGate,
  forkIdentityWorker,
  MCP_IDENTITY_TIMEOUT_MS,
  WORKER_CANCEL_GRACE_MS
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/identity-state";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));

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

/**
 * A close-aware worker double: mirrors real `forkIdentityWorker`, where `cancel`
 * is cooperative and the gate slot must stay held until `close` proves the
 * child process has actually exited.
 */
function closeAwareDouble(onFork) {
  const callbacks = { closed: [] };
  const double = {
    alive: true,
    cancelled: [],
    onPhase() {},
    onObservation() {},
    onError(cb) { callbacks.error = cb; },
    onExitWithoutResult(cb) { callbacks.exit = cb; },
    onResolved(cb) { callbacks.resolved = cb; },
    onClosed(cb) { callbacks.closed.push(cb); },
    cancel(reason) { double.cancelled.push(reason); },
    close() {
      if (!double.alive) return;
      double.alive = false;
      for (const cb of callbacks.closed) cb();
    }
  };
  onFork(double);
  return double;
}

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

test("a timed-out hung worker that ignores cancel keeps its gate slot until close", async () => {
  assert.ok(WORKER_CANCEL_GRACE_MS > 0 && WORKER_CANCEL_GRACE_MS < MCP_IDENTITY_TIMEOUT_MS,
    "the cancel-to-SIGTERM grace stays strictly inside the identity deadline");
  const gate = createIdentityWorkerGate({ limit: 2 });
  const forks = [];
  let live = 0;
  let highWater = 0;
  const makeController = (timeoutMs) => createIdentityController({
    request: REQUEST,
    env: {},
    workerGate: gate,
    timeoutMs,
    activate: () => ({ ok: true, sessionId: "s" }),
    spawnWorker: () => closeAwareDouble((double) => {
      live += 1;
      highWater = Math.max(highWater, live);
      double.onClosed(() => { live -= 1; });
      forks.push(double);
    })
  });

  const controllers = [makeController(50), makeController(50), makeController(10_000)];
  for (const c of controllers) c.start();
  await tick();
  assert.equal(forks.length, 2, "gate admits only two workers");
  assert.equal(live, 2);

  // Both admitted workers time out, receive IPC cancel, and ignore it.
  assert.equal(await waitFor(() =>
    controllers[0].status().state === "identity_failed" &&
    controllers[1].status().state === "identity_failed", 2_000), true);
  assert.equal(controllers[0].status().cause, "identity_timeout");
  assert.equal(controllers[1].status().cause, "identity_timeout");
  assert.deepEqual(forks[0].cancelled, ["failed"]);
  assert.deepEqual(forks[1].cancelled, ["failed"]);

  // Neither hung worker has exited yet: both slots stay occupied and the 3rd
  // controller MUST NOT fork yet.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(forks.length, 2, "timeout alone must not release slots of live hung workers");
  assert.equal(live, 2);
  assert.equal(highWater, 2, "at most 2 workers are alive at any time");

  // Once the first hung worker actually exits (`close`), the 3rd controller is
  // admitted and live concurrency still never exceeds 2.
  forks[0].close();
  assert.equal(await waitFor(() => forks.length === 3, 1_000), true,
    "closing a hung worker hands its slot to the queued controller");
  assert.equal(live, 2);
  assert.equal(highWater, 2, "high water never exceeds the gate limit of 2");

  // Clean up remaining doubles.
  for (const c of controllers) c.cancel("transport_closed");
  for (const f of forks) f.close();
  assert.equal(live, 0);
});

test("forkIdentityWorker terminates a hung worker ignoring cancel via SIGTERM after grace, keeping at most 2 alive", { timeout: 30_000 }, async (t) => {
  mkdirSync(join(REPO, "tmp"), { recursive: true });
  const dir = mkdtempSync(join(REPO, "tmp", "identity-worker-hung-"));
  const spawnedPids = [];
  t.after(async () => {
    for (const pid of spawnedPids) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    await waitFor(() => spawnedPids.every((pid) => !pidAlive(pid)), 3_000);
    rmSync(dir, { recursive: true, force: true });
  });

  // Real child module that ignores IPC `cancel` and stays alive until SIGTERM.
  const hungWorkerPath = join(dir, "hung-worker.mjs");
  writeFileSync(hungWorkerPath, [
    "process.stderr.write(`hung-pid:${process.pid}\\n`);",
    "process.on('message', (m) => {",
    "  if (m && m.kind === 'cancel') process.stderr.write(`hung-cancel:${process.pid}\\n`);",
    "  /* deliberately ignore resolve_identity and cancel */",
    "});",
    "setInterval(() => {}, 60_000);"
  ].join("\n"));
  const hungWorkerUrl = pathToFileURL(hungWorkerPath);

  const gate = createIdentityWorkerGate({ limit: 2 });
  let spawned = 0;
  let live = 0;
  let highWater = 0;
  const pids = [];
  const cancelledPids = [];
  const makeController = (timeoutMs) => createIdentityController({
    request: { root: dir, host: "claude", cwd: dir },
    env: {},
    workerGate: gate,
    timeoutMs,
    activate: () => ({ ok: true, sessionId: "s" }),
    spawnWorker: (req, budget, ctx) => {
      spawned += 1;
      live += 1;
      highWater = Math.max(highWater, live);
      const handle = forkIdentityWorker(
        req,
        budget,
        (line) => {
          const pidMatch = /hung-pid:(\d+)/.exec(line);
          if (pidMatch) {
            const pid = Number(pidMatch[1]);
            pids.push(pid);
            spawnedPids.push(pid);
          }
          const cancelMatch = /hung-cancel:(\d+)/.exec(line);
          if (cancelMatch) cancelledPids.push(Number(cancelMatch[1]));
        },
        ctx,
        { cancelGraceMs: 600, workerModuleUrl: hungWorkerUrl }
      );
      const origOnClosed = handle.onClosed.bind(handle);
      const closedListeners = [];
      origOnClosed(() => {
        live -= 1;
        for (const cb of closedListeners) cb();
      });
      return {
        ...handle,
        onClosed(cb) { closedListeners.push(cb); }
      };
    }
  });

  const controllers = [makeController(600), makeController(600), makeController(10_000)];
  for (const c of controllers) c.start();

  // Wait for both admitted real children to boot and report their pids.
  assert.equal(await waitFor(() => pids.length === 2, 5_000), true, "two hung workers booted");
  assert.equal(spawned, 2);
  assert.equal(live, 2);

  // Both time out at ~600 ms, send IPC `cancel`, and enter the 600 ms grace window.
  assert.equal(await waitFor(() =>
    controllers[0].status().state === "identity_failed" &&
    controllers[1].status().state === "identity_failed" &&
    cancelledPids.length === 2, 5_000), true,
    "first two controllers hit identity_timeout and delivered IPC cancel");
  assert.equal(controllers[0].status().cause, "identity_timeout");
  assert.equal(controllers[1].status().cause, "identity_timeout");

  // Immediately after timeout + IPC cancel (during the grace window), the hung
  // children are still alive and MUST still hold their slots, so worker 3 has
  // NOT forked yet.
  assert.equal(spawned, 2, "worker 3 must not fork while hung workers are still alive in grace");
  assert.equal(highWater, 2, "at most 2 workers are alive during timeout + grace");

  // After the 600 ms grace, forkIdentityWorker sends SIGTERM, the hung children
  // exit (`close`), their slots return to the gate, and worker 3 is admitted.
  assert.equal(await waitFor(() => spawned === 3 && !pidAlive(pids[0]) && !pidAlive(pids[1]), 5_000), true,
    "SIGTERM after grace terminates the hung workers and admits worker 3");
  assert.equal(highWater, 2, "never more than 2 live workers across SIGTERM turnover");

  // Cancelling the 3rd controller terminates worker 3 via the same SIGTERM grace
  // and drains `live` back to 0.
  controllers[2].cancel("transport_closed");
  assert.equal(await waitFor(() => live === 0 && spawnedPids.every((pid) => !pidAlive(pid)), 5_000), true,
    "cancelled worker 3 terminates cleanly after grace and releases its slot");
});

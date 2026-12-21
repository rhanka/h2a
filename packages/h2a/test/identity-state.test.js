/**
 * L2 F1 — the identity controller's activation-vs-deadline boundary.
 *
 * A CANDIDATE-ONLY unit test (imports the L2 `identity-state` controller, which
 * does not exist on main@4be46caf — so it is green coverage of the new module's
 * contract, not a RED-on-main witness). It pins the F1 fix directly with injected
 * seams (clock + worker double): a FULLY-SUCCESSFUL activation that crosses the
 * deadline must become terminal-`identity_ready`, never a `identity_failed` that
 * leaves a live ACK / presence / signer behind it; and a FAILED activation must
 * become `identity_failed` with no live signer.
 */

import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { labRoot } from "./helpers/mcp-fix-lab.js";
import { qualifiedEnvironment } from "./helpers/qual-env.js";
import test from "node:test";

import { createIdentityController } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/index";

/** A worker double whose `onResolved` callback the test drives manually. */
function fakeWorker() {
  const handle = { resolved: undefined, cancelledWith: undefined };
  return {
    handle,
    make: () => ({
      onResolved: (cb) => {
        handle.resolved = cb;
      },
      onError: () => {},
      onExitWithoutResult: () => {},
      cancel: (reason) => {
        handle.cancelledWith = reason;
      }
    })
  };
}

const request = { root: "/tmp/h2a-f1-unit", host: "agent", cwd: "/tmp/h2a-f1-unit" };
// An override-shaped identity (empty key paths) so the controller skips path
// validation and calls `activate` directly.
const identity = { instance: "agent:x", host: "agent", action: "override", privateKeyPath: "", publicKeyPath: "" };

test("F1: a successful activation that crosses the deadline is terminal-ready (no wedged failed state)", () => {
  const w = fakeWorker();
  // Injected monotonic clock (ns). Activation advances it PAST the deadline.
  let clockNs = 0n;
  let activateCalls = 0;
  const controller = createIdentityController({
    request,
    timeoutMs: 5_000, // the REAL backstop timer; far beyond this ms-fast test
    nowNs: () => clockNs,
    spawnWorker: w.make,
    activate: () => {
      activateCalls += 1;
      // Simulate a slow activation: elapsed now crosses the 5 s deadline.
      clockNs = 6_000n * 1_000_000n;
      return { ok: true, sessionId: "sess:f1", signer: { instance: identity.instance, privateKeyPem: "PEM" } };
    }
  });
  controller.start();
  assert.equal(controller.status().state, "identity_pending");
  // The worker resolves within the deadline (clock still 0 at the pre-check).
  w.handle.resolved(identity);
  const st = controller.status();
  assert.equal(activateCalls, 1, "activation runs exactly once");
  // WITHOUT the F1 fix, the post-activation deadline re-check would have failed
  // here (elapsed 6000 ≥ 5000), wedging a live ACK+presence behind `failed`.
  assert.equal(st.state, "identity_ready", "a successful activation is terminal-ready");
  assert.equal(st.signingAvailable, true);
  assert.ok(controller.signer(), "the live signer is available after ready");
});

test("F1: a failed activation becomes identity_failed with no live signer", () => {
  const w = fakeWorker();
  let clockNs = 0n;
  const controller = createIdentityController({
    request,
    timeoutMs: 5_000,
    nowNs: () => clockNs,
    spawnWorker: w.make,
    activate: () => ({ ok: false, cause: "readiness_ack_failed", message: "ACK write failed" })
  });
  controller.start();
  w.handle.resolved(identity);
  const st = controller.status();
  assert.equal(st.state, "identity_failed");
  assert.equal(st.cause, "readiness_ack_failed");
  assert.equal(st.retryable, false);
  assert.equal(controller.signer(), undefined, "no live signer on a failed activation");
});

test("F1: a worker result that arrives AFTER the deadline never activates", () => {
  const w = fakeWorker();
  let clockNs = 0n;
  let activateCalls = 0;
  const controller = createIdentityController({
    request,
    timeoutMs: 5_000,
    nowNs: () => clockNs,
    spawnWorker: w.make,
    activate: () => {
      activateCalls += 1;
      return { ok: true, sessionId: "sess:late", signer: undefined };
    }
  });
  controller.start();
  // The deadline elapses BEFORE the worker resolves.
  clockNs = 6_000n * 1_000_000n;
  w.handle.resolved(identity);
  const st = controller.status();
  assert.equal(activateCalls, 0, "a late result never activates");
  assert.equal(st.state, "identity_failed");
  assert.equal(st.cause, "identity_timeout");
});

test("#808: a worker deadline without a blocker gives a safe retry interval", () => {
  const { controller } = failedTransientController({ retryMinIntervalMs: 750 });
  const status = controller.status();
  assert.equal(status.diagnostic.phase, "worker");
  assert.equal(status.diagnostic.blockerType, "unknown");
  assert.equal(status.retryAfterMs, 750);
  assert.match(status.message, /timeout.*retry is safe after 750 ms/i);
});

for (const [condition, finishMs] of [["central stall after resolution", 100], ["slow durable write", 28_000]]) {
  test(`#808: ${condition} can still activate the original resolution`, async () => {
    const w = fakeWorker();
    let clockNs = 1_000_000_000n;
    let activationCount = 0;
    const controller = createIdentityController({
      request,
      timeoutMs: 20_000,
      nowNs: () => clockNs,
      spawnWorker: w.make,
      activate: async () => {
        activationCount += 1;
        return { ok: true, sessionId: "sess:buffered" };
      }
    });
    const ready = controller.ensureReady();
    const finishedNs = clockNs + BigInt(finishMs) * 1_000_000n;
    clockNs += 33_000_000_000n;
    w.handle.resolved(identity, finishedNs);
    assert.equal((await ready).state, "identity_ready");
    assert.equal(activationCount, 1);
  });
}

test("#808: the outer deadline still refuses a completed child result", () => {
  const w = fakeWorker();
  let clockNs = 1_000_000_000n;
  const controller = createIdentityController({
    request,
    nowNs: () => clockNs,
    spawnWorker: w.make,
    activate: () => assert.fail("a result delivered after the outer deadline cannot activate")
  });
  controller.start();
  const finishedNs = clockNs + 100_000_000n;
  clockNs += 41_000_000_000n;
  w.handle.resolved(identity, finishedNs);
  assert.equal(controller.status().cause, "identity_timeout");
});

for (const enteredResolution of [false, true]) {
  test(`#808: a silent child is retried only before resolution could write (${enteredResolution})`, async () => {
    const forks = [];
    const controller = createIdentityController({
      request,
      timeoutMs: 500,
      spawnWorker() {
        const w = fakeWorker();
        forks.push(w.handle);
        return {
          ...w.make(),
          onClosed(cb) { w.handle.close = cb; },
          canRetryStartup: () => !enteredResolution,
          cancel(reason) {
            w.handle.cancelledWith = reason;
            setImmediate(() => {
              assert.equal(forks.at(-1), w.handle);
              w.handle.close();
            });
          }
        };
      },
      activate: () => assert.fail("a silent worker cannot activate")
    });
    const keepAlive = setInterval(() => {}, 500);
    try {
      const status = await controller.ensureReady();
      assert.equal(forks.length, enteredResolution ? 1 : 2);
      assert.equal(status.cause, "identity_timeout");
      assert.ok(forks.every((fork) => fork.cancelledWith));
    } finally {
      clearInterval(keepAlive);
      controller.cancel("test done");
    }
  });
}

test("#808: a permanent error received during worker retirement is not degraded to a retryable timeout", async () => {
  const forks = [];
  let signalRetired;
  const retired = new Promise((resolve) => { signalRetired = resolve; });
  const controller = createIdentityController({
    request,
    timeoutMs: 200,
    retryMinIntervalMs: 0,
    spawnWorker() {
      const record = { admitted: false, error: undefined, close: undefined, cancelledWith: undefined };
      forks.push(record);
      return {
        onResolved: () => {},
        onError: (cb) => { record.error = cb; },
        onExitWithoutResult: () => {},
        onClosed: (cb) => { record.close = cb; },
        canRetryStartup: () => !record.admitted,
        cancel(reason) {
          record.cancelledWith = reason;
          signalRetired();
        }
      };
    },
    activate: () => assert.fail("a permanently failed worker cannot activate")
  });
  const keepAlive = setInterval(() => {}, 500);
  let retireGuard;
  try {
    const ready = controller.ensureReady();
    const guard = new Promise((_, reject) => {
      retireGuard = setTimeout(() => reject(new Error("worker was not retired at the deadline")), 5_000);
    });
    await Promise.race([retired, guard]);
    clearTimeout(retireGuard);
    const first = forks[0];
    assert.equal(first.cancelledWith, "failed", "the deadline retired the first worker");
    // Order under review: deadline, then identity_started/admission, then a
    // permanent error, then effective closure of the retiring worker.
    first.admitted = true;
    first.error("storage_readonly", "read-only file system");
    first.close();
    const status = await ready;
    assert.equal(status.state, "identity_failed", JSON.stringify(status));
    assert.equal(status.cause, "storage_readonly");
    assert.equal(status.retryable, false);
    assert.equal(controller.retry(), false);
    assert.equal(forks.length, 1);
  } finally {
    clearTimeout(retireGuard);
    clearInterval(keepAlive);
    controller.cancel("test done");
  }
});

test("#808: a pre-admission worker timeout relaunches only after effective closure", async () => {
  const forks = [];
  const controller = createIdentityController({
    request,
    timeoutMs: 2_000,
    retryMinIntervalMs: 0,
    spawnWorker() {
      const record = { admitted: false, resolved: undefined, error: undefined, close: undefined, cancelledWith: undefined };
      forks.push(record);
      return {
        onResolved: (cb) => { record.resolved = cb; },
        onError: (cb) => { record.error = cb; },
        onExitWithoutResult: () => {},
        onClosed: (cb) => { record.close = cb; },
        // Admission, not the identity_started acknowledgement, is what
        // excludes a relaunch: an ack can consume the remaining budget
        // before resolution is entered and nothing has been written.
        canRetryStartup: () => !record.admitted,
        cancel(reason) { record.cancelledWith = reason; }
      };
    },
    activate: () => ({ ok: true, sessionId: "sess:pre-admission-retry" })
  });
  const keepAlive = setInterval(() => {}, 500);
  try {
    const ready = controller.ensureReady();
    const first = forks[0];
    // The started acknowledgement arrived and consumed the budget, but the
    // worker expired before admission, so no mutation has begun.
    first.error("identity_timeout", "identity worker budget expired before admission");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(forks.length, 1, "no relaunch before the first worker effectively closes");
    first.close();
    assert.equal(first.cancelledWith, "failed");
    assert.equal(forks.length, 2, "the pre-admission timeout relaunches after closure");
    forks[1].resolved(identity);
    const status = await ready;
    assert.equal(status.state, "identity_ready", JSON.stringify(status));
    assert.equal(forks.length, 2);
  } finally {
    clearInterval(keepAlive);
    controller.cancel("test done");
  }
});

// --- Bounded on-demand retry for a TRANSIENT identity failure (0.97.9) ---
// A dead/contended/expired lock surfaces as identity_timeout and latches identity_failed;
// pre-fix this was terminal for the process lifetime (retryable:false, no retry()), so every
// later tool call returned the memoized failure. These pin the fix RED-first: they call
// controller.retry() (which did not exist) and expect identity_timeout to be retryable.

// Drive a first attempt to identity_failed(identity_timeout) via the late-result path
// (clock crosses the deadline before the worker resolves), then return the controller + clock.
function failedTransientController({ retryMinIntervalMs }) {
  const w = fakeWorker();
  const clock = { ns: 0n };
  let activateCalls = 0;
  const controller = createIdentityController({
    request,
    timeoutMs: 5_000,
    retryMinIntervalMs,
    nowNs: () => clock.ns,
    spawnWorker: w.make,
    activate: () => {
      activateCalls += 1;
      return { ok: true, sessionId: "sess:retry", signer: { instance: identity.instance, privateKeyPem: "PEM" } };
    }
  });
  controller.start();
  clock.ns = 6_000n * 1_000_000n; // past the 5s deadline
  w.handle.resolved(identity); // late result → fail("identity_timeout")
  const st = controller.status();
  assert.equal(st.state, "identity_failed");
  assert.equal(st.cause, "identity_timeout");
  assert.equal(st.retryable, true, "identity_timeout is a TRANSIENT (retryable) failure");
  return { controller, clock, w, activateCalls: () => activateCalls };
}

test("retry: a transient identity_failed re-attempts on demand after the min interval and reaches ready (no restart)", () => {
  const { controller, clock, w } = failedTransientController({ retryMinIntervalMs: 30_000 });
  const firstAttempt = controller.status().attemptId;

  // Within the interval: retry is refused, the memoized failure is kept.
  assert.equal(controller.retry(), false, "no re-attempt within the min interval");
  assert.equal(controller.status().state, "identity_failed");

  // Past the interval: a tool call re-attempts (state → pending, NEW attemptId), no restart.
  clock.ns += 31_000n * 1_000_000n;
  assert.equal(controller.retry(), true, "a re-attempt is kicked once the interval elapsed");
  const pending = controller.status();
  assert.equal(pending.state, "identity_pending");
  assert.notEqual(pending.attemptId, firstAttempt, "the re-attempt has a fresh attemptId");

  // The re-attempt's worker resolves within its deadline → identity_ready, same process.
  w.handle.resolved(identity);
  const ready = controller.status();
  assert.equal(ready.state, "identity_ready", "the session self-recovers to ready without a restart");
  assert.ok(controller.signer(), "the live signer is available after self-recovery");
});

test("retry: one attempt at a time — a second retry while pending is a no-op", () => {
  const { controller, clock } = failedTransientController({ retryMinIntervalMs: 0 });
  assert.equal(controller.retry(), true, "first retry kicks");
  assert.equal(controller.status().state, "identity_pending");
  assert.equal(controller.retry(), false, "a second retry while pending never starts a concurrent attempt");
});

test("retry: a PERMANENT identity_failed never re-attempts (stays terminal)", () => {
  const w = fakeWorker();
  const clock = { ns: 0n };
  const controller = createIdentityController({
    request,
    timeoutMs: 5_000,
    retryMinIntervalMs: 0, // even with zero interval, a permanent cause must not retry
    nowNs: () => clock.ns,
    spawnWorker: w.make,
    activate: () => ({ ok: false, cause: "storage_permission_denied", message: "EACCES" })
  });
  controller.start();
  w.handle.resolved(identity); // activation fails permanently
  const st = controller.status();
  assert.equal(st.state, "identity_failed");
  assert.equal(st.cause, "storage_permission_denied");
  assert.equal(st.retryable, false, "a permanent cause is not retryable");
  assert.equal(controller.retry(), false, "a permanent failure never re-attempts");
  assert.equal(controller.status().state, "identity_failed", "still terminal");
});

for (const outcome of ["ready", "timeout", "cancel", "reject", "starved"]) {
  test(`two-phase activation: ${outcome} while preparation is pending`, async () => {
    const w = fakeWorker();
    let resolve, reject, signal, calls = 0, prepares = 0, clock = 0n;
    const prepared = { handle: "inert" };
    const controller = createIdentityController({
      request, timeoutMs: outcome === "timeout" ? 20 : 5_000,
      nowNs: () => clock, spawnWorker: w.make,
      prepare: (_identity, s) => {
        prepares++; signal = s;
        return new Promise((yes, no) => { resolve = yes; reject = no; });
      },
      activate: (_identity, value) => {
        calls++;
        assert.equal(value, prepared);
        return { ok: true, sessionId: "sess:prepared" };
      }
    });
    controller.start();
    w.handle.resolved(identity);
    w.handle.resolved(identity);
    assert.equal(prepares, 1, "duplicate worker result cannot start another preparation");
    assert.equal(calls, 0);
    assert.equal(controller.status().state, "identity_pending");
    if (outcome === "timeout") {
      clock = 20_000_000n;
      await new Promise((r) => setTimeout(r, 40));
    }
    if (outcome === "cancel") controller.cancel("transport_closed");
    if (outcome === "starved") clock = 6_000_000_000n;
    if (outcome === "reject") reject(new Error("deployment failed"));
    else resolve(prepared);
    await new Promise((r) => setImmediate(r));
    assert.equal(calls, outcome === "ready" ? 1 : 0);
    if (outcome === "ready") assert.equal(controller.status().state, "identity_ready");
    else {
      assert.equal(signal.aborted, true);
      assert.equal(controller.signer(), undefined);
      if (outcome !== "cancel") assert.equal(controller.status().cause,
        outcome === "reject" ? "messaging_backend_failed" : "identity_timeout");
    }
    controller.cancel("transport_closed");
  });
}

// --- #291 bounded retry × 0.98 two-phase preparation (rebase onto 0.97.11) ---
// Preparation state is per attempt: a transient failure while preparing must not leave the
// re-attempt with a consumed resolving guard or an already-aborted signal, and a late
// preparation outcome from a superseded attempt must never commit or fail the current one.

/** A worker double whose resolved AND error callbacks the test drives manually. */
function drivenWorker() {
  const handle = { resolved: undefined, error: undefined };
  return {
    handle,
    make: () => ({
      onResolved: (cb) => { handle.resolved = cb; },
      onError: (cb) => { handle.error = cb; },
      onExitWithoutResult: () => {},
      cancel: () => {}
    })
  };
}

test("retry × prepare: a re-attempt prepares again on a fresh signal and reaches ready", async () => {
  const w = fakeWorker();
  const clock = { ns: 0n };
  const signals = [];
  const resolvers = [];
  const activated = [];
  const controller = createIdentityController({
    request, timeoutMs: 5_000, retryMinIntervalMs: 0,
    nowNs: () => clock.ns, spawnWorker: w.make,
    prepare: (_identity, signal) => {
      signals.push(signal);
      return new Promise((resolve) => resolvers.push(resolve));
    },
    activate: (_identity, value) => {
      activated.push(value);
      return { ok: true, sessionId: "sess:retry-prepare", signer: { instance: identity.instance, privateKeyPem: "PEM" } };
    }
  });
  controller.start();
  w.handle.resolved(identity);
  assert.equal(signals.length, 1);
  clock.ns = 6_000n * 1_000_000n; // the deadline elapses while the first preparation is pending
  resolvers[0]({ attempt: 1 });
  await new Promise((r) => setImmediate(r));
  assert.equal(controller.status().cause, "identity_timeout");
  assert.equal(signals[0].aborted, true, "the failed attempt's preparation is aborted");
  assert.equal(controller.retry(), true);
  w.handle.resolved(identity);
  assert.equal(signals.length, 2, "the re-attempt prepares again (resolving guard re-armed)");
  assert.equal(signals[1].aborted, false, "the re-attempt prepares on a fresh signal");
  resolvers[1]({ attempt: 2 });
  await new Promise((r) => setImmediate(r));
  assert.equal(controller.status().state, "identity_ready");
  assert.deepEqual(activated, [{ attempt: 2 }]);
  controller.cancel("transport_closed");
});

for (const late of ["resolve", "reject"]) {
  test(`retry × prepare: a superseded attempt's late ${late} never acts on the current attempt`, async () => {
    const w = drivenWorker();
    const settle = [];
    const activated = [];
    const controller = createIdentityController({
      request, timeoutMs: 5_000, retryMinIntervalMs: 0,
      nowNs: () => 0n, spawnWorker: w.make,
      prepare: () => new Promise((resolve, reject) => settle.push({ resolve, reject })),
      activate: (_identity, value) => {
        activated.push(value);
        return { ok: true, sessionId: "sess:current" };
      }
    });
    controller.start();
    w.handle.resolved(identity);
    w.handle.error("identity_timeout", "identity lock contended"); // transient failure mid-preparation
    assert.equal(controller.status().cause, "identity_timeout");
    assert.equal(controller.retry(), true);
    const current = controller.status().attemptId;
    if (late === "resolve") settle[0].resolve({ attempt: 1 });
    else settle[0].reject(new Error("stale deployment failure"));
    await new Promise((r) => setImmediate(r));
    assert.equal(controller.status().state, "identity_pending", "a stale outcome neither commits nor fails the re-attempt");
    assert.equal(controller.status().attemptId, current);
    assert.deepEqual(activated, []);
    w.handle.resolved(identity);
    settle[1].resolve({ attempt: 2 });
    await new Promise((r) => setImmediate(r));
    assert.equal(controller.status().state, "identity_ready");
    assert.deepEqual(activated, [{ attempt: 2 }]);
    controller.cancel("transport_closed");
  });
}

test('deadline: an early timer wakeup waits for the authoritative monotonic deadline', async t => {
  const w = fakeWorker();
  let clockNs = 0n;
  const controller = createIdentityController({ request, timeoutMs: 20,
    nowNs: () => clockNs, spawnWorker: w.make,
    activate: () => { assert.fail('blocked worker must not activate'); } });
  t.after(() => controller.cancel('transport_closed'));
  controller.start();
  clockNs = 19_999_999n;
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(controller.status().state, 'identity_pending', 'a timer wakeup is not proof that 20 ms elapsed');
  clockNs = 20_000_000n;
  await new Promise(resolve => setTimeout(resolve, 10));
  const failed = controller.status();
  assert.equal(failed.state, 'identity_failed');
  assert.equal(failed.cause, 'identity_timeout');
  assert.ok(failed.elapsedMs >= 20);
});

// --- identity_lock_busy survives all the way to the MCP surface --------------
// The worker already reports queueing behind a LIVE holder as the typed
// `identity_lock_busy` (holder pid + age). The controller used to REPLACE that
// message with a generic diagnostic built from the blocker, so the token and the
// holder age vanished from the surface an MCP client reads. Queueing is not a
// broken identity: the message must keep naming WHO the caller waited for.

const busyDiagnostic = {
  lock: "identity/.lock",
  blockerType: "LOCK",
  pid: 424242,
  machineClass: "machine-id",
  bootClass: "same-boot",
  ns: "pid:[4026531836]",
  start: "proc:12345",
  generation: "abcd1234abcd1234abcd1234abcd1234",
  target: "succ-abcd1234abcd1234abcd1234abcd1234",
  reasonCode: "holder-live",
  reason: "the recorded holder is alive",
  retryCondition: "interval",
  stable: true,
  elapsedMs: 20_000,
  budgetMs: 20_000,
  holderAgeMs: 7_500
};

test("queueing behind a live holder reaches the MCP surface as identity_lock_busy with holder pid and age", () => {
  const w = drivenWorker();
  const controller = createIdentityController({
    request, timeoutMs: 5_000, retryMinIntervalMs: 0,
    nowNs: () => 0n, spawnWorker: w.make,
    activate: () => { throw new Error("a busy identity must never activate"); }
  });
  controller.start();
  w.handle.error(
    "identity_timeout",
    "identity_lock_busy (holder-live): identity lock held by pid=424242 for 7500 ms; budget 20000 ms spent in the queue (holder pid=424242)",
    busyDiagnostic
  );
  const st = controller.status();
  assert.equal(st.state, "identity_failed");
  assert.equal(st.cause, "identity_timeout");
  assert.match(st.message, /identity_lock_busy/, "the typed token survives to the MCP surface");
  assert.match(st.message, /pid=424242/, "the surface names the holder");
  assert.match(st.message, /7500 ms/, "the surface reports how long the holder has held the lock");
  assert.equal(st.diagnostic.reasonCode, "holder-live");
  assert.equal(st.retryable, true, "queueing is transient: the holder eventually releases");
  controller.cancel("transport_closed");
});

test("#808: the real worker distinguishes an in-flight registry append from stable corruption", { timeout: 25_000 }, async (t) => {
  const root = labRoot();
  const writer = fork(new URL("./helpers/identity-worker-regression.mjs", import.meta.url), [root], {
    env: qualifiedEnvironment(root), stdio: ["ignore", "ignore", "inherit", "ipc"]
  });
  const closed = once(writer, "exit");
  t.after(async () => {
    if (writer.exitCode === null && writer.signalCode === null) writer.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
  });
  assert.equal((await once(writer, "message"))[0], "partial");
  const lock = join(root, "registry", ".lock");
  const owner = readFileSync(lock, "utf8");
  const controller = createIdentityController({
    request: { root, cwd: root, host: "claude", name: "reader", providerEnv: {
      ...qualifiedEnvironment(root), CLAUDE_CODE_SESSION_ID: "torn-registry-reader"
    } },
    timeoutMs: 7_000,
    retryMinIntervalMs: 0,
    activate: () => ({ ok: true, sessionId: "sess:registry-reader" })
  });
  t.after(() => controller.cancel("transport_closed"));
  const transient = await controller.ensureReady();
  assert.equal(transient.cause, "identity_registry_read_interrupted", JSON.stringify(transient));
  assert.equal(transient.retryable, true);
  assert.equal(readFileSync(lock, "utf8"), owner, "the live writer still holds the same lock");

  writeFileSync(join(root, "registry", "finish-append"), "");
  assert.equal((await once(writer, "message"))[0], "partial2");
  assert.equal(readFileSync(lock, "utf8"), owner, "the live writer still holds the same lock");

  // The second torn tail ends after a complete property value: its parse
  // error is neither an unterminated string nor an unexpected end of input,
  // so classifying it permanent would lose a transient concurrent-read
  // interruption.
  assert.equal(controller.retry(), true);
  const transientAgain = await controller.ensureReady();
  assert.equal(transientAgain.cause, "identity_registry_read_interrupted", JSON.stringify(transientAgain));
  assert.equal(transientAgain.retryable, true);
  assert.equal(readFileSync(lock, "utf8"), owner, "the live writer still holds the same lock");

  writeFileSync(join(root, "registry", "finish-append-2"), "");
  assert.deepEqual(await closed, [0, null]);
  assert.equal(controller.retry(), true);
  const readyStatus = await controller.ensureReady();
  assert.equal(readyStatus.state, "identity_ready", JSON.stringify(readyStatus));

  appendFileSync(join(root, "registry", "instances.jsonl"), '{"id":"permanent');
  const corrupt = createIdentityController({
    request: { root, cwd: root, host: "claude", name: "corrupt-reader", providerEnv: {
      ...qualifiedEnvironment(root), CLAUDE_CODE_SESSION_ID: "stable-corruption-reader"
    } },
    timeoutMs: 7_000,
    retryMinIntervalMs: 0,
    activate: () => assert.fail("corrupt registry must fail closed")
  });
  try {
    const failed = await corrupt.ensureReady();
    assert.equal(failed.cause, "identity_worker_failed", JSON.stringify(failed));
    assert.equal(failed.retryable, false);
    assert.equal(corrupt.retry(), false);
  } finally {
    corrupt.cancel("transport_closed");
  }
});

test("#808: the real worker finishes an admitted durable commit across the lock deadline and IPC delay", { timeout: 20_000 }, async (t) => {
  const root = labRoot();
  const env = qualifiedEnvironment(root);
  const fixture = fileURLToPath(new URL("./helpers/identity-worker-regression.mjs", import.meta.url));
  const controller = createIdentityController({
    request: { root, cwd: root, host: "claude", name: "durable-reader", providerEnv: {
      ...env, NODE_OPTIONS: `${env.NODE_OPTIONS} --import=${fixture}`, CLAUDE_CODE_SESSION_ID: "slow-commit"
    } },
    timeoutMs: 4_000,
    activate: () => ({ ok: true, sessionId: "sess:slow-commit" })
  });
  t.after(() => {
    controller.cancel("transport_closed");
    rmSync(root, { recursive: true, force: true });
  });
  const ready = await controller.ensureReady();
  assert.equal(ready.state, "identity_ready", JSON.stringify(ready));
  const delays = readFileSync(join(root, "fsync-delay.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(delays.length, 1, "the injected commits fsync delay must trigger exactly once");
  assert.ok(delays[0].delayedMs >= 100, JSON.stringify(delays[0]));
  assert.ok(BigInt(delays[0].startedNs) < BigInt(delays[0].deadlineNs) && BigInt(delays[0].deadlineNs) <= BigInt(delays[0].wokeNs),
    `the injected fsync delay must start before the initial lock deadline and cross it (startedNs < deadlineNs <= wokeNs): ${JSON.stringify(delays[0])}`);
  const bindings = readFileSync(join(root, "identity", "bindings.jsonl"), "utf8").trim().split("\n");
  assert.equal(bindings.length, 1);
  assert.equal(JSON.parse(bindings[0]).providerSessionId, "slow-commit");
});

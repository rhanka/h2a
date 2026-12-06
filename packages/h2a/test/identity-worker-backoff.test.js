/**
 * The identity worker must not spin.
 *
 * Field incident: 19 `dist/runtime/identity/worker.js` children each burned 8–10 %
 * CPU (88 % total) while every conductor queued on the same identity lock. The
 * worker retried the resolution every 200 ms for the whole 20 s parent budget, and
 * a worker was spawned for every attachment whether or not its identity was ever
 * requested — a fixed-rate poll multiplied by the number of sessions.
 *
 * These cases pin the contract with an INJECTED clock (so attempt counts are
 * deterministic and cheap): the delay between attempts grows exponentially with
 * jitter and is capped, the attempt count per request is bounded, and a worker
 * that has no pending request exits instead of idling.
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { identityWorkerBackoffDelayMs, IDENTITY_WORKER_BACKOFF } from "../dist/index.js";

const WORKER = fileURLToPath(new URL("../dist/runtime/identity/worker.js", import.meta.url));

// ---------------------------------------------------------------------------
// (1) The delay schedule: exponential, jittered, capped.
// ---------------------------------------------------------------------------

test("the retry delay grows exponentially, is jittered, and never exceeds the cap", () => {
  const { baseMs, capMs, maxAttempts } = IDENTITY_WORKER_BACKOFF;
  assert.ok(baseMs >= 200, `the first retry waits at least 200 ms (${baseMs})`);
  assert.ok(capMs >= baseMs && capMs <= 10_000, `the cap stays bounded (${capMs})`);
  assert.ok(Number.isSafeInteger(maxAttempts) && maxAttempts >= 2, "attempts per request are bounded");

  // No jitter (ratio 0) is the un-jittered schedule: strictly doubling, then flat.
  assert.equal(identityWorkerBackoffDelayMs(0, 0), baseMs);
  assert.equal(identityWorkerBackoffDelayMs(1, 0), baseMs * 2);
  assert.equal(identityWorkerBackoffDelayMs(2, 0), baseMs * 4);
  assert.equal(identityWorkerBackoffDelayMs(60, 0), capMs, "a long wait is capped, not unbounded");

  // Monotone non-decreasing up to the cap, whatever the jitter draw.
  let previous = 0;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const delay = identityWorkerBackoffDelayMs(attempt, 0.999);
    assert.ok(delay <= capMs, `attempt ${attempt} stays under the cap (${delay})`);
    assert.ok(delay >= previous || previous === capMs, "the schedule never shrinks back");
    previous = delay;
  }

  // Jitter spreads the wake-ups instead of synchronizing every worker.
  const samples = new Set();
  for (let draw = 0; draw < 16; draw += 1) samples.add(identityWorkerBackoffDelayMs(4, draw / 16));
  assert.ok(samples.size > 1, "two workers drawing different jitter do not wake together");
});

// ---------------------------------------------------------------------------
// (2) N waiters behind ONE live holder: the retry count is bounded, not hot.
// ---------------------------------------------------------------------------

test("N attempts queued behind one live holder cost a bounded number of retries", () => {
  // The attempt count a worker may spend inside a 20 s budget. With a 200 ms fixed
  // poll that was 100 retries per worker; the bounded schedule must be far fewer.
  const { maxAttempts, capMs, baseMs } = IDENTITY_WORKER_BACKOFF;
  const budgetMs = 20_000;
  let spentMs = 0;
  let attempts = 0;
  while (attempts < maxAttempts) {
    const delay = identityWorkerBackoffDelayMs(attempts, 0.5);
    if (spentMs + delay > budgetMs) break;
    spentMs += delay;
    attempts += 1;
  }
  assert.ok(attempts < maxAttempts, `the attempt count is bounded (${attempts} < ${maxAttempts})`);
  assert.ok(attempts <= 30, `a 20 s queue costs at most ~30 retries, not 100 (${attempts})`);
  assert.ok(baseMs <= 500 && capMs >= 2_000, "the schedule actually spans from fast to slow");
});

// ---------------------------------------------------------------------------
// (3) A worker with no pending request exits instead of idling.
// ---------------------------------------------------------------------------

test("a worker spawned without any identity request exits on its own, promptly", async () => {
  const started = Date.now();
  const child = fork(WORKER, [], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  const closed = once(child, "close");
  try {
    const [code] = await Promise.race([
      closed,
      new Promise((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error("an idle identity worker never exited")),
          10_000
        );
        timer.unref?.();
      })
    ]);
    assert.equal(code, 0, "an idle worker exits cleanly");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 9_000, `the idle exit is prompt, not a full idle timeout (${elapsed} ms)`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed.catch(() => {});
  }
});

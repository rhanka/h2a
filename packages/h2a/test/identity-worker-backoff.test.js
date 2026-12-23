/**
 * The identity worker must not spin.
 *
 * Field incident: 19 `dist/runtime/identity/worker.js` children each burned 8–10 %
 * CPU (88 % total) while every conductor queued on the same identity lock. The
 * worker retried the resolution every 200 ms for the whole 20 s parent budget, and
 * a worker was spawned for every attachment whether or not its identity was ever
 * requested — a fixed-rate poll multiplied by the number of sessions.
 *
 * The retry schedule alone is not the whole story: the REAL wait happens inside
 * `withIdentityFence`, which polled `identity/.lock` every 50 ms behind a live
 * holder. These cases therefore pin the contract on the REAL loop, with the
 * delay function, the sampler and the clock INJECTED (so the attempt count is
 * deterministic, cheap, and independent of the machine's load):
 *   - N waiters queued behind ONE live holder take a bounded number of rounds,
 *     while a dead holder is still recovered on the FIRST round;
 *   - the wait loop stops reading the holder twice per round;
 *   - the worker's own schedule is exponential, jittered, capped and bounded;
 *   - a worker with no pending request exits instead of idling.
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readlinkSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  identityWorkerBackoffDelayMs,
  IDENTITY_WORKER_BACKOFF,
  withIdentityFence,
  withIdentityFenceSync
} from "../dist/index.js";

const WORKER = fileURLToPath(new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/identity/worker.js", import.meta.url));

const QUALIFIED_FS_TYPES = new Set(["ef53", "58465342", "9123683e", "f2f52010"]);
const MACHINE_ID = readFileSync("/etc/machine-id", "utf8").trim();
const BOOT_ID = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
const PID_NS = readlinkSync("/proc/self/ns/pid");
const TIME_NS = readlinkSync("/proc/self/ns/time");
/** Rounds a bounded, jittered wait may spend behind one live holder. */
const MAX_ROUNDS = 40;

function freshDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `h2a-backoff-${label}-`));
  const fsType = (statfsSync(dir).type >>> 0).toString(16);
  assert.ok(QUALIFIED_FS_TYPES.has(fsType), `qualified fs required (f_type=${fsType})`);
  return dir;
}

function selfProcStart() {
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  return `proc:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
}

/**
 * A holder record naming THE CURRENT process as a live holder: the fence must
 * queue until the budget expires, whichever waiter asks.
 */
function liveHolderRecord(token) {
  return {
    recordVersion: 2,
    protocol: "identity-binding-fence-v1",
    platform: "linux",
    publication: "link",
    hostKind: "machine-id",
    host: MACHINE_ID,
    boot: BOOT_ID,
    ns: PID_NS,
    timeNs: TIME_NS,
    pid: process.pid,
    start: selfProcStart(),
    token,
    fenceEpoch: token,
    at: Date.now()
  };
}

function writeLiveHolder(dir, token) {
  writeFileSync(join(dir, ".lock"), JSON.stringify(liveHolderRecord(token)));
}

/**
 * Injected clock: `performance.now` is what the fence loop reads for its
 * deadline, and the injected sampler is how the loop sleeps. Every wait the loop
 * decides to take advances the clock by exactly that delay, so the round count is
 * the pure product of the schedule — no real time passes and no CPU is burned.
 */
function injectedLoop() {
  const clock = { ms: 0, waits: [] };
  return {
    clock,
    now: () => clock.ms,
    // The waited delay IS the elapsed time: without advancing the clock the
    // deadline never arrives and the loop would queue forever.
    waitMs: (ms) => { clock.waits.push(ms); clock.ms += Math.max(1, ms); },
    delayMs: (attempt) => identityWorkerBackoffDelayMs(attempt, 0.5)
  };
}

// ---------------------------------------------------------------------------
// (1) The REAL wait loop, live holder: N waiters, bounded rounds, injected clock.
// ---------------------------------------------------------------------------

test("N waiters behind ONE live holder take a bounded number of wait rounds (injected clock)", async () => {
  const dir = freshDir("queue-live");
  try {
    writeLiveHolder(dir, "beef1234beef1234beef1234beef1234");
    const WAITERS = 4;
    const BUDGET_MS = 5_000;
    const rounds = await Promise.all(Array.from({ length: WAITERS }, async (_, index) => {
      const loop = injectedLoop();
      let attempts = 0;
      await assert.rejects(
        () => withIdentityFence(join(dir, ".lock"), () => "never", {
          // Tight per-attempt budget: each waiter re-enters the fence many times,
          // which is exactly the shape that burned the CPU in the field.
          timeoutMs: BUDGET_MS,
          now: loop.now,
          waitMs: loop.waitMs,
          backoffDelayMs: loop.delayMs,
          observe: (event) => { if (event.event === "timeout") attempts = event.attempts; }
        }),
        (error) => error.code === "identity_lock_busy",
        `waiter ${index} must report the typed busy error, never a bare timeout`
      );
      return attempts;
    }));
    for (const attempts of rounds) {
      assert.ok(attempts >= 1, "each waiter observed the live holder at least once");
      assert.ok(attempts <= MAX_ROUNDS,
        `a ${BUDGET_MS} ms queue costs a bounded number of rounds (${attempts} > ${MAX_ROUNDS})`);
      // The old fixed 50 ms poll spent 100 rounds on the same budget.
      assert.ok(attempts < BUDGET_MS / 50,
        `the wait is no longer a 50 ms fixed poll (${attempts} rounds, fixed poll would be ${BUDGET_MS / 50})`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the injected clock sees growing, jittered gaps between rounds, capped at the schedule's cap", async () => {
  const dir = freshDir("gaps");
  try {
    writeLiveHolder(dir, "feed2345feed2345feed2345feed2345");
    const loop = injectedLoop();
    assert.throws(
      () => withIdentityFenceSync(join(dir, ".lock"), () => "never", {
        timeoutMs: 3_000,
        now: loop.now,
        waitMs: loop.waitMs,
        backoffDelayMs: loop.delayMs
      }),
      (error) => error.code === "identity_lock_busy"
    );
    assert.ok(loop.clock.waits.length >= 3, `several rounds were actually waited (${loop.clock.waits.length})`);
    assert.equal(loop.clock.waits[0], identityWorkerBackoffDelayMs(0, 0.5),
      "the first gap is the first step of the schedule");
    assert.ok(loop.clock.waits[2] > loop.clock.waits[0], "the gap grows instead of staying fixed");
    for (const gap of loop.clock.waits) {
      assert.ok(gap <= IDENTITY_WORKER_BACKOFF.capMs, `no gap exceeds the cap (${gap})`);
      assert.ok(gap > 0, "no round is a busy re-poll");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a DEAD holder is still recovered on the first round: the backoff never delays a reclaim", async () => {
  const dir = freshDir("dead-first-round");
  try {
    // Our own pid, a start no live process can hold: provably a recycled pid.
    const rec = liveHolderRecord("dadacafe0000dadacafe0000dadacafe");
    writeFileSync(join(dir, ".lock"), JSON.stringify({ ...rec, start: "proc:1" }));
    const loop = injectedLoop();
    let attempts = 0;
    const recovered = withIdentityFenceSync(join(dir, ".lock"), (lease) => lease.recovered, {
      timeoutMs: 4_000,
      now: loop.now,
      waitMs: loop.waitMs,
      backoffDelayMs: loop.delayMs,
      observe: (event) => { if (event.event === "acquired") attempts = event.attempts; }
    });
    assert.equal(recovered, true, "a provably dead holder is recovered, not queued");
    assert.equal(attempts, 1, `recovery happens on the FIRST round (took ${attempts})`);
    assert.deepEqual(loop.clock.waits, [], "no wait was ever taken");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (2) The wait loop reads the holder ONCE per round (no second disk read + probe).
// ---------------------------------------------------------------------------

test("a blocked round reads the fence record once, not twice", () => {
  const dir = freshDir("double-read");
  try {
    const token = "c0de1234c0de1234c0de1234c0de1234";
    writeLiveHolder(dir, token);
    // Each read of the LOCK is a disk read plus a /proc probe. The double read
    // (the gone-observer re-reading what the round already read) doubled the cost
    // of every round. `reads` is that exact count inside the wait loop.
    const loop = injectedLoop();
    let attempts = 0;
    let reads;
    try {
      withIdentityFenceSync(join(dir, ".lock"), () => "never", {
        timeoutMs: 3_000,
        now: loop.now,
        waitMs: loop.waitMs,
        backoffDelayMs: loop.delayMs,
        observe: (event) => {
          if (event.event === "timeout") { attempts = event.attempts; reads = event.holderReads; }
        }
      });
    } catch (error) {
      assert.equal(error.code, "identity_lock_busy");
    }
    assert.ok(attempts >= 2, `the waiter really queued (${attempts} rounds)`);
    assert.equal(reads, attempts,
      `the loop reads the fence record once per round (${reads} reads for ${attempts} rounds)`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// (3) The worker's own schedule: exponential, jittered, capped, bounded.
// ---------------------------------------------------------------------------

test("the worker retry delay grows exponentially, is jittered, and never exceeds the cap", () => {
  const { baseMs, capMs, maxAttempts } = IDENTITY_WORKER_BACKOFF;
  assert.ok(baseMs >= 200, `the first retry waits at least 200 ms (${baseMs})`);
  assert.ok(capMs >= baseMs && capMs <= 10_000, `the cap stays bounded (${capMs})`);
  assert.ok(Number.isSafeInteger(maxAttempts) && maxAttempts >= 2, "attempts per request are bounded");

  assert.equal(identityWorkerBackoffDelayMs(0, 0), baseMs);
  assert.equal(identityWorkerBackoffDelayMs(1, 0), baseMs * 2);
  assert.equal(identityWorkerBackoffDelayMs(2, 0), baseMs * 4);
  assert.equal(identityWorkerBackoffDelayMs(60, 0), capMs, "a long wait is capped, not unbounded");

  let previous = 0;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const delay = identityWorkerBackoffDelayMs(attempt, 0.999);
    assert.ok(delay <= capMs, `attempt ${attempt} stays under the cap (${delay})`);
    assert.ok(delay >= previous || previous === capMs, "the schedule never shrinks back");
    previous = delay;
  }

  const samples = new Set();
  for (let draw = 0; draw < 16; draw += 1) samples.add(identityWorkerBackoffDelayMs(4, draw / 16));
  assert.ok(samples.size > 1, "two workers drawing different jitter do not wake together");
});

test("a 20 s worker budget spends a bounded number of retries, not 100", () => {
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
// (4) A worker with no pending request exits instead of idling.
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

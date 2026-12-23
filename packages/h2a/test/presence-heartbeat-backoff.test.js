import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { H2A_SESSION_DEFAULT_EXPIRY_MS, H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS } from '@sentropic/h2a';
import { createLocalStore, listPresence, readPresence } from '../dist/index.js';
import { HEARTBEAT_RECOVERED, SessionRegistry } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions';
import { establishWriterControl, mutationLockAsync, MutationLockUnavailableError, resolveMutationFlock, updateWriterControl, writerDirectory } from '@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation';
import { churnWriterLock, holdWriterLock } from './helpers/writer-lock-churn.mjs';

/**
 * The 2026-12-06 incident, reproduced as a test: the heartbeat and every
 * attaching bridge want the writer locks for a few milliseconds, so a pure
 * non-blocking attempt almost never finds a free window, retries on every tick
 * and logs every failure. These tests pin the three properties the fix owes:
 * a bounded backoff, coalesced logging, and presence that still never expires
 * while locks churn.
 */

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

const TICK_MS = 40;
const EXPIRY_MS = 2_000;

/**
 * The event-loop liveness instrument this file already trusts for the
 * "<50ms lag" case, packaged so a rhythm assertion can ask whether the PROCESS
 * was running before it charges a missing tick to the product.
 *
 * The product arms at most one capped window (320 ms here) after a FAILURE and
 * resets on the first success, so it cannot be silent for a whole tick once the
 * lock is free. A tick that never lands while the lock is free is therefore the
 * host descheduling the process, not the product — and `setInterval` does not
 * fire twice for a period spent descheduled, so that tick is deleted, not late.
 *
 * A probe period of 10 ms against a 40 ms tick leaves 30 ms of scheduling
 * slack, i.e. it only calls the loop asleep when a genuinely large stall
 * happened (every >30 ms stall, not just a >50 ms one), which is why the
 * tighter criterion does not turn into a flake of its own.
 */
function sleepProbe(periodMs = 10, tickMs = TICK_MS) {
  const state = { slept: false };
  let last = performance.now();
  const handle = setInterval(() => {
    const now = performance.now();
    if (now - last - periodMs > tickMs) state.slept = true;
    last = now;
  }, periodMs);
  handle.unref?.();
  return { state, stop: () => clearInterval(handle) };
}

/**
 * The heartbeat's bounded wait on the lock. Shorter than a hold on purpose:
 * every attempt during the churn loses, which is the starvation these tests
 * exist to survive.
 */
const LOCK_WAIT_MS = 20;

function makeRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), `h2a-hb-backoff-${prefix}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** An established writer control is what routes presence through the writer locks. */
function armWriterControl(root) {
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 });
  establishWriterControl(root, join(root, 'state'));
}

function writerLockPath(root, name) {
  return join(writerDirectory(root), name);
}

/**
 * `.presence.lock` changing hands while the heartbeat tries to land. Each turn
 * holds for 100 ms (longer than the 50 ms flock floor and the 20 ms lock wait)
 * and releases for 25 ms so a retrying heartbeat can land between handovers.
 */
async function churnPresenceLock(t, root, options) {
  const churn = await churnWriterLock(writerLockPath(root, '.presence.lock'), { tool: resolveMutationFlock(), ...options });
  t.after(() => churn.stop());
  return churn;
}

async function holdPresenceLock(t, root) {
  const holder = await holdWriterLock(writerLockPath(root, '.presence.lock'), { tool: resolveMutationFlock() });
  t.after(() => holder.release());
  return holder;
}

test('the backoff window stays inside the presence TTL on the production defaults', t => {
  const root = makeRoot(t, 'invariant');
  const reg = new SessionRegistry(root, { autoHeartbeat: false });
  try {
    // The counter stops growing at 8 × tick; jitter only shortens a window, and
    // recovery lands within two more ticks after the last one.
    assert.equal(reg.heartbeatBackoffCapMs(), H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS * 8);
    assert.equal(reg.heartbeatBackoffMaxWaitMs(), H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS * 8);
    const window = reg.heartbeatBackoffMaxWaitMs() + 2 * H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS;
    assert.ok(window < H2A_SESSION_DEFAULT_EXPIRY_MS,
      `backoff window ${window}ms must stay inside the ${H2A_SESSION_DEFAULT_EXPIRY_MS}ms TTL`);
  } finally {
    reg.closeAll();
  }
});

test('the backoff cap stays inside a reduced TTL or enlarged tick by construction', t => {
  const root = makeRoot(t, 'ttl-bound');
  for (const [heartbeatIntervalMs, expiryMs] of [[5_000, 30_000], [15_000, 90_000]]) {
    const reg = new SessionRegistry(root, { autoHeartbeat: false, heartbeatIntervalMs, expiryMs });
    try {
      const budget = reg.heartbeatBackoffMaxWaitMs() + 2 * heartbeatIntervalMs + reg.heartbeatLockWait();
      assert.ok(budget < expiryMs,
        `tick=${heartbeatIntervalMs}ms expiry=${expiryMs}ms: worst window ${budget}ms must stay below TTL`);
      assert.ok(reg.heartbeatBackoffCapMs() >= heartbeatIntervalMs);
    } finally {
      reg.closeAll();
    }
  }
});

test('a freerunning heartbeat on a clean store is never throttled', { timeout: 15_000 }, async t => {
  const root = makeRoot(t, 'clean');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    // The default wait is tick/4 (10 ms at this compressed tick), and that
    // budget bounds the WHOLE acquisition including the flock spawn
    // (mutation.js: the flock child only gets what is left of the deadline).
    // Spawn latency does not compress with the tick, so on a loaded runner
    // a free lock still refuses and arms a spurious backoff window. 250 ms
    // is the production wait at the real 5 s tick (see the lock-budget
    // test below); on a clean store acquisition is immediate either way,
    // so the never-throttled property asserted here is unchanged.
    heartbeatLockWaitMs: 250,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:clean:111111111111', sessionId: 'sess:clean' });
  // Wait for EVIDENCE, not for a wall-clock guess: on a loaded host an interval
  // that should fire 8 times in 320ms can fire twice. What this test owes is
  // "nothing was ever deferred", which the absence of reports already states.
  const deadline = Date.now() + EXPIRY_MS;
  while (Date.now() < deadline && touches.filter(attempt => attempt.ok).length < 3) await delay(TICK_MS / 2);
  assert.deepEqual(reports, []);
  // A successful attempt has no refusing lock, so `lock` is undefined here by
  // design; what this pins is that nothing was ever deferred.
  const successes = touches.filter(attempt => attempt.ok).length;
  assert.ok(successes >= 3, `an uncontended store must be attempted on every tick, saw ${successes}`);
});

test('a contended heartbeat backs off, logs one line per window, and keeps presence alive', { timeout: 60_000 }, async t => {
  const root = makeRoot(t, 'contended');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    heartbeatLockWaitMs: LOCK_WAIT_MS,
    onHeartbeatError: report => reports.push(report)
  });
  const opened = reg.open({ instance: 'claude:contended:222222222222', sessionId: 'sess:contended' });
  const churn = await churnPresenceLock(t, root, { holdMs: 180, gapMs: 30 });
  t.after(async () => { await churn.stop(); reg.closeAll(); });

  const startedAt = Date.now();
  const contendedUntil = startedAt + EXPIRY_MS;
  while (Date.now() < contendedUntil && reports.filter(r => r.code === 'mutation_lock_unavailable').length < 2) {
    await delay(TICK_MS / 2);
  }
  await delay(EXPIRY_MS + TICK_MS * 5);
  const elapsedMs = Date.now() - startedAt;

  const failures = reports.filter(report => report.code === 'mutation_lock_unavailable');
  const suppressed = failures.reduce((sum, report) => sum + (report.suppressed ?? 1), 0);
  assert.ok(failures.length >= 1, 'expected the contended heartbeat to report a backoff window');
  assert.ok(suppressed > failures.length,
    `expected missing ticks to be coalesced (${suppressed} attempts across ${failures.length} lines)`);
  const naiveTicks = Math.floor(elapsedMs / TICK_MS);
  assert.ok(failures.length < Math.ceil(naiveTicks / 2),
    `expected coalesced backoff windows, saw ${failures.length} lines over ${naiveTicks} ticks`);
  assert.equal(failures[0].code, 'mutation_lock_unavailable');
  const live = readPresence(root, 'sess:contended');
  assert.ok(live, 'a contended heartbeat must never drop the presence row');
  // The heartbeats that did land during the contention are what keeps the row
  // alive: a heartbeat that never wins a slot would leave the row at the time
  // `open()` wrote it and expire on the next scan.
  assert.ok(Date.parse(live.heartbeatAt) > Date.parse(opened.heartbeatAt),
    'the heartbeat must land between two handovers while the lock churns');
  const age = Date.now() - Date.parse(live.heartbeatAt);
  assert.ok(age < EXPIRY_MS, `presence aged ${age}ms past the ${EXPIRY_MS}ms TTL under contention`);

  await churn.stop();
  const deadline = Date.now() + EXPIRY_MS;
  let recovered = readPresence(root, 'sess:contended');
  while (Date.now() < deadline && Date.parse(recovered.heartbeatAt) <= Date.parse(live.heartbeatAt)) {
    await delay(TICK_MS);
    recovered = readPresence(root, 'sess:contended');
  }
  assert.ok(Date.parse(recovered.heartbeatAt) > Date.parse(live.heartbeatAt),
    'the heartbeat must land as soon as the lock is free');
});

/**
 * The product regressions the reset test exists to catch, injected on the
 * INSTANCE so no product file changes and the module-wide prototype stays
 * pristine for the other tests in this file (`recordAttempt` is a plain
 * prototype method at runtime; only `private` in TypeScript).
 *
 * These are the two "backoff that is not reset on recovery" shapes that
 * actually reach an assertion, measured rather than assumed:
 *
 * - `stale nextAttemptAt` keeps the expired window armed across the success, so
 *   the heartbeat never recovers: the round's recovery assertion must fail.
 *   (Dropping `lockFailures = 0` alone does NOT reach the rhythm assertion —
 *   the half-TTL clamp in `recordAttempt` caps every later window at one tick,
 *   so the three post-recovery ticks still land. That shape is not covered here
 *   because no honest assertion distinguishes it from the fixed product.)
 * - `no ttl clamp` drops the clamp that bounds a window to one tick, so a
 *   contended round produces no backoff windows at all and recovery itself is
 *   starved: the window-count assertion must fail.
 *
 * A regression must be reported through the ASSERTION it belongs to, never
 * through the sleep detector: that is what keeps voiding a stalled window from
 * turning the test into a no-op.
 */
const BACKOFF_REGRESSIONS = {
  'stale nextAttemptAt': {
    recordAttempt(original, registry, entry, attempt, error) {
      if (!attempt.ok) return original.call(registry, entry, attempt, error);
      // The success is recorded but the expired window is left armed.
      entry.lockFailures = 0;
      entry.suppressedSinceReport = 0;
      return undefined;
    }
  },
  'no ttl clamp': {
    recordAttempt(original, registry, entry, attempt, error) {
      if (attempt.ok) return original.call(registry, entry, attempt, error);
      // The window is armed without being bounded to one tick.
      entry.lockFailures = (entry.lockFailures ?? 0) + 1;
      entry.nextAttemptAt = Date.now() + registry.heartbeatBackoffMs(entry.lockFailures);
      return undefined;
    }
  }
};

function injectBackoffRegression(registry, name) {
  const regression = BACKOFF_REGRESSIONS[name];
  if (!regression) throw new Error(`unknown backoff regression: ${name}`);
  const original = Object.getPrototypeOf(registry).recordAttempt;
  registry.recordAttempt = (entry, attempt, error) => regression.recordAttempt(original, registry, entry, attempt, error);
}

/**
 * Judge one contended round of the reset test: hold the lock, release it, then
 * return the verdict instead of asserting, so the red test can feed it a
 * deliberately broken registry.
 *
 * `rhythmDeadline` is anchored on the product's own settle timestamp and spans
 * six ticks, which is one capped window: a reset heartbeat lands three ticks
 * after recovery, a regressed one cannot. A window the process slept through is
 * reported as `slept` and must be re-judged rather than charged to the product
 * — the caller does that, and its bound keeps the re-judging from turning a
 * pathological host into a no-op.
 */
async function judgeResetRound(t, registry, root, touches, reports, label) {
  const beforeWindows = reports.filter(report => report.code === 'mutation_lock_unavailable').length;
  const holder = await holdPresenceLock(t, root);
  const windowsProbe = sleepProbe();
  let windowsSlept;
  try {
    // Hold continuously long enough to hit the 8-tick cap (320 ms) without resetting.
    await delay(TICK_MS * 15);
    windowsSlept = windowsProbe.state.slept;
  } finally {
    windowsProbe.stop();
  }
  const windows = reports.filter(report => report.code === 'mutation_lock_unavailable').length - beforeWindows;
  await holder.release();
  const afterRelease = touches.length;

  const recoverDeadline = Date.now() + registry.heartbeatBackoffMaxWaitMs() + TICK_MS * 4;
  while (Date.now() < recoverDeadline && !touches.slice(afterRelease).some(attempt => attempt.ok)) {
    await delay(TICK_MS / 4);
  }
  const recoveredAt = touches.findIndex((attempt, index) => index >= afterRelease && attempt.ok);
  if (recoveredAt === -1 || recoveredAt < afterRelease) {
    return { verdict: 'never-recovered', label, windows, windowsSlept };
  }

  const rhythmDeadline = touches[recoveredAt].at + TICK_MS * 6;
  const unslowed = () => touches.slice(recoveredAt + 1).filter(attempt => attempt.ok);
  const probe = sleepProbe();
  try {
    while (unslowed().length < 3 && !probe.state.slept && !unslowed().some(attempt => attempt.at > rhythmDeadline)) {
      await delay(TICK_MS / 4);
    }
  } finally {
    probe.stop();
  }
  const inWindow = unslowed().filter(attempt => attempt.at <= rhythmDeadline);
  return {
    verdict: 'judged',
    label,
    windows,
    windowsSlept,
    slept: probe.state.slept,
    inWindow: inWindow.length,
    overall: unslowed().length,
    spanMs: Math.round((unslowed().at(-1)?.at ?? touches[recoveredAt].at) - touches[recoveredAt].at)
  };
}

test('the backoff resets on the first success', { timeout: 60_000 }, async t => {
  const root = makeRoot(t, 'reset');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    heartbeatLockWaitMs: LOCK_WAIT_MS,
    touchAttempted: attempt => touches.push({ at: Date.now(), ...attempt }),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:reset:333333333333', sessionId: 'sess:reset' });

  // A round whose judged window the process slept through proves nothing about
  // the product, so it is VOID and re-judged, not passed and not failed. The
  // bound is what keeps the rule honest: a host where every attempt sleeps must
  // surface as a stall, never as a silent pass. Only the ~200 ms judged window
  // is probed, not the whole round, so the probability of voiding a genuine run
  // is the probability of a >30 ms stall inside that window.
  const MAX_VOIDS = 3;
  for (const round of [1, 2]) {
    let verdict;
    for (let attempt = 1; attempt <= MAX_VOIDS + 1; attempt += 1) {
      verdict = await judgeResetRound(t, reg, root, touches, reports, `round ${round}`);
      // Loud on regression, silent on a stall: the lock is held for the whole
      // contention phase, so a coherent process opens one window per capped
      // wait. Fewer than one means no window was armed at all (the clamp that
      // bounds it to a tick has gone); more than six means one per tick (the
      // backoff is not arming). Both are product defects, not stalls.
      if (!verdict.windowsSlept && verdict.windows < 1) {
        assert.fail(`round ${round}: expected at least one backoff window over 15 contended ticks, saw ${verdict.windows}`);
      }
      assert.ok(verdict.windows <= 6,
        `round ${round}: expected at most 6 backoff windows over 15 contended ticks, saw ${verdict.windows}`);
      if (verdict.verdict !== 'judged' || !verdict.slept) break;
    }
    // -1 is the "never recovered" case, stated separately from a broken rhythm.
    assert.ok(verdict.verdict === 'judged',
      `round ${round}: the heartbeat must recover once contention stops (still sleeping after ${MAX_VOIDS} re-judged attempts)`);
    assert.ok(!verdict.slept,
      `round ${round}: the process was descheduled through ${MAX_VOIDS + 1} judged windows (last saw ${verdict.inWindow} in the window, ${verdict.overall} overall in ${verdict.spanMs}ms); the rhythm cannot be measured on this host`);
    // Judge the WINDOW, not the total. `unslowed()` keeps growing for as long as
    // the loop waits, so `length >= 3` on the whole slice is satisfied by three
    // late ticks as well: on a slow round the test would pass on exactly the
    // regression it exists to catch, and round 1 is the round where a carried
    // `lockFailures` shows up first. Three successful ticks at tick rhythm must
    // sit inside the 6-tick window, counted from the product's own recovery
    // timestamp. The window is only judged once the sleep detector above says
    // the process was awake for it.
    assert.ok(verdict.inWindow >= 3,
      `round ${round}: expected 3 successful ticks within 6 ticks after recovery (one backoff window, not a capped one), saw ${verdict.inWindow}` +
      ` in the window and ${verdict.overall} overall in ${verdict.spanMs}ms`);
  }
});

test('the reset assertion still bites on a backoff that is not reset on recovery', { timeout: 120_000 }, async t => {
  // The guard for the sleep detector above: voiding a stalled window is only
  // honest if a window the process DID run through still fails on the defect
  // the test exists for. Same fixture, same judgement, one product regression
  // injected per iteration. A regression must be reported as a broken rhythm —
  // never as a stall, never as a pass.
  for (const regression of Object.keys(BACKOFF_REGRESSIONS)) {
    const root = makeRoot(t, `red-${regression.replace(/\W+/g, '-')}`);
    createLocalStore({ root });
    armWriterControl(root);
    const reports = [];
    const touches = [];
    const reg = new SessionRegistry(root, {
      heartbeatIntervalMs: TICK_MS,
      expiryMs: EXPIRY_MS,
      heartbeatLockWaitMs: LOCK_WAIT_MS,
      touchAttempted: attempt => touches.push({ at: Date.now(), ...attempt }),
      onHeartbeatError: report => reports.push(report)
    });
    injectBackoffRegression(reg, regression);
    t.after(() => reg.closeAll());
    reg.open({ instance: 'claude:red:cccccccccccc', sessionId: 'sess:red' });

    const verdict = await judgeResetRound(t, reg, root, touches, reports, regression);
    // The regression must be reported through the assertion it belongs to.
    // A stale window leaves the heartbeat permanently unable to recover.
    if (regression === 'stale nextAttemptAt') {
      assert.equal(verdict.verdict, 'never-recovered',
        `${regression}: the recovery assertion must FAIL on a backoff that is not reset on recovery, but the round recovered`);
      continue;
    }
    // A window with no tick bound produces no backoff window at all, and the
    // recovery itself is starved past the product's own budget.
    assert.ok(verdict.windows < 1,
      `${regression}: the window-count assertion must FAIL on a backoff that is not reset on recovery, but it saw ${verdict.windows}`);
  }
});

test('five concurrent participants keep presence fresh with bounded log volume', { timeout: 60_000 }, async t => {
  const root = makeRoot(t, 'concurrent');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const registries = [];
  const instances = Array.from({ length: 5 }, (_, index) => `claude:concurrent-${index}:44444444444${index}`);
  for (const [index, instance] of instances.entries()) {
    const reg = new SessionRegistry(root, {
      heartbeatIntervalMs: TICK_MS,
      expiryMs: EXPIRY_MS,
      heartbeatLockWaitMs: LOCK_WAIT_MS,
      onHeartbeatError: report => reports.push({ index, ...report })
    });
    registries.push(reg);
    reg.open({ instance, sessionId: `sess:concurrent-${index}` });
  }
  const opened = new Map(listPresence(root).map(session => [session.sessionId, session.heartbeatAt]));
  const churn = await churnPresenceLock(t, root, { holdMs: 140, gapMs: 55 });
  t.after(async () => {
    // Stop the churn FIRST: `closeAll()` writes presence synchronously.
    await churn.stop();
    for (const reg of registries) reg.closeAll();
  });
  // Longer than one TTL, so a row that only held its `open()` write is gone.
  const ticks = Math.ceil((EXPIRY_MS + TICK_MS * 5) / TICK_MS);
  await delay(TICK_MS * ticks);

  const live = listPresence(root, { expiryMs: EXPIRY_MS });
  assert.equal(live.length, instances.length, 'every contended heartbeat must keep its presence row');
  for (const session of live) {
    const age = Date.now() - Date.parse(session.heartbeatAt);
    assert.ok(age < EXPIRY_MS, `${session.sessionId} aged ${age}ms past the ${EXPIRY_MS}ms TTL under contention`);
    assert.ok(Date.parse(session.heartbeatAt) > Date.parse(opened.get(session.sessionId)),
      `${session.sessionId} must be republished while the lock churns`);
  }
  const failures = reports.filter(report => report.code === 'mutation_lock_unavailable');
  const suppressed = failures.reduce((sum, report) => sum + (report.suppressed ?? 1), 0);
  assert.ok(failures.length >= 1, 'expected contention to exercise backoff');
  assert.ok(suppressed > failures.length,
    `expected coalesced ticks (${suppressed} attempts across ${failures.length} lines)`);
  assert.ok(failures.length <= Math.ceil((instances.length * ticks) / 3),
    `expected bounded failure lines, saw ${failures.length} across ${instances.length * ticks} ticks`);
});

test('bounded lock wait enforces waitMs, reports queue/budget refusals, and caps the default wait', { timeout: 15_000 }, async t => {
  const root = makeRoot(t, 'lock-budget');
  createLocalStore({ root });
  armWriterControl(root);
  const reg = new SessionRegistry(root, { autoHeartbeat: false });
  t.after(() => reg.closeAll());
  assert.ok(reg.heartbeatLockWait() <= 250,
    `default heartbeatLockWaitMs must stay short (<=250ms), saw ${reg.heartbeatLockWait()}ms`);

  const dir = writerDirectory(root);
  const tool = resolveMutationFlock();
  const holder = await holdWriterLock(writerLockPath(root, '.mutation.lock'), { tool });
  t.after(() => holder.release());

  // A bounded wait must refuse on the deadline the caller asked for, never on
  // the 50ms floor the unbounded path applies. Wall-clock elapsed measures
  // `flock` process startup on a shared runner, not that decision: assert the
  // decision itself. The product reports `['mutation','refused']` only from the
  // waitMs deadline (a spawn failure would throw a different error), so this
  // pair is what "no blind timeout bump" means.
  const floorEvents = [];
  await assert.rejects(
    mutationLockAsync(dir, () => {}, {
      nonBlocking: true,
      waitMs: 15,
      lockFile: '.mutation.lock',
      onLockAttempt: (lock, outcome) => floorEvents.push([lock, outcome])
    }),
    MutationLockUnavailableError
  );
  assert.deepEqual(floorEvents, [['mutation', 'refused']],
    'a bounded wait on a held lock reports a deadline refusal, not a spawn failure');

  // A second bounded waiter must be turned away with the same deadline refusal
  // while another waiter is in flight, never queued behind it until the default
  // 50ms/5s floor: that is the blind bump this test exists to prevent.
  const firstWaiter = mutationLockAsync(dir, () => {}, { timeoutMs: 150, lockFile: '.mutation.lock' }).catch(() => {});
  await delay(10);
  const queueEvents = [];
  await assert.rejects(
    mutationLockAsync(dir, () => {}, {
      nonBlocking: true,
      waitMs: 15,
      lockFile: '.mutation.lock',
      onLockAttempt: (lock, outcome) => queueEvents.push([lock, outcome])
    }),
    MutationLockUnavailableError
  );
  assert.deepEqual(queueEvents, [['mutation', 'refused']],
    'a queued bounded waiter reports a deadline refusal, not a bumped default timeout');
  await firstWaiter;
  await holder.release();

  // An expired budget before the second lock in bothLocks must throw instead of
  // spawning flock --timeout 0.050. The product reports 'taken' for the first
  // lock only once its child exited 0, so the pair pins the sequence: the budget
  // ran out before the presence lock was attempted.
  const pHolder = await holdPresenceLock(t, root);
  const dualEvents = [];
  await assert.rejects(
    mutationLockAsync(dir, () => {}, {
      nonBlocking: true,
      waitMs: 1,
      bothLocks: true,
      onLockAttempt: (lock, outcome) => dualEvents.push([lock, outcome])
    }),
    MutationLockUnavailableError
  );
  await pHolder.release();
  assert.deepEqual(dualEvents, [['mutation', 'taken'], ['presence', 'refused']]);
});

test('bounded wait on a contended writer lock keeps the event loop responsive (<50ms lag)', { timeout: 15_000 }, async t => {
  const root = makeRoot(t, 'event-loop');
  createLocalStore({ root });
  armWriterControl(root);
  const reg = new SessionRegistry(root, { autoHeartbeat: false });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:evloop:555555555555', sessionId: 'sess:evloop' });

  const holder = await holdPresenceLock(t, root);
  let last = performance.now();
  let maxLag = 0;
  let ticks = 0;
  const probe = setInterval(() => {
    const now = performance.now();
    maxLag = Math.max(maxLag, now - last - 10);
    last = now;
    ticks += 1;
  }, 10);
  t.after(() => clearInterval(probe));

  const t0 = performance.now();
  await assert.rejects(
    reg.touchAsync('sess:evloop', { nonBlocking: true, waitMs: 250 }),
    MutationLockUnavailableError
  );
  const elapsed = performance.now() - t0;
  clearInterval(probe);
  await holder.release();

  assert.ok(elapsed >= 200, `expected bounded wait of ~250ms, finished in ${Math.round(elapsed)}ms`);
  assert.ok(ticks >= 10, `expected event-loop timer probe to keep firing during wait, saw ${ticks} ticks`);
  assert.ok(maxLag < 50, `event loop blocked during writer-lock wait: max lag ${maxLag.toFixed(1)}ms >= 50ms`);
});

test('non-lock heartbeat errors preserve their real code/message and leave lock undefined', async t => {
  const root = makeRoot(t, 'non-lock-err');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    autoHeartbeat: false,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:nonlock:666666666666', sessionId: 'sess:nonlock' });
  updateWriterControl(root, { gate: 'CLOSED' });

  await assert.rejects(
    reg.touchAsync('sess:nonlock', { nonBlocking: true, waitMs: 20 }),
    /store_admission_closed/
  );
  assert.equal(reports.length, 1);
  assert.equal(reports[0].code, 'store_admission_closed');
  assert.equal(reports[0].message, 'store_admission_closed');
  assert.equal(touches.length, 1);
  assert.equal(touches[0].ok, false);
  assert.equal(touches[0].lock, undefined);
});

test('writePresenceAsync fallback failures in touchAsync are recorded once with no duplicate report', async t => {
  const root = makeRoot(t, 'rewrite-fail');
  createLocalStore({ root });
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    autoHeartbeat: false,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:rewrite:777777777777', sessionId: 'sess:rewrite' });
  // Replace the presence file with a directory: readPresence returns undefined,
  // so updatePresenceAsync returns undefined and writePresenceAsync fails on rename.
  const presenceDir = join(root, 'presence');
  const [file] = readdirSync(presenceDir).filter(name => name.endsWith('.json'));
  const target = join(presenceDir, file);
  rmSync(target);
  mkdirSync(target);

  await assert.rejects(reg.touchAsync('sess:rewrite'), err => {
    assert.equal(err.heartbeatRecorded, true);
    return true;
  });
  assert.equal(touches.length, 1);
  assert.equal(touches[0].ok, false);
  assert.equal(touches[0].lock, undefined);
  assert.equal(reports.length, 1);
  assert.notEqual(reports[0].code, 'mutation_lock_unavailable');

  // Scheduled heartbeat must also emit exactly one report per failed attempt (no double stderr).
  reports.length = 0;
  touches.length = 0;
  const reg2 = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    autoHeartbeat: true,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg2.closeAll());
  reg2.open({ instance: 'claude:rewrite2:888888888888', sessionId: 'sess:rewrite2' });
  const [file2] = readdirSync(presenceDir).filter(name => name.includes('rewrite2') && name.endsWith('.json'));
  rmSync(join(presenceDir, file2));
  mkdirSync(join(presenceDir, file2));
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline && touches.length < 1) await delay(10);
  reg2.suspend();
  assert.equal(touches.length, 1);
  assert.equal(touches[0].lock, undefined);
  assert.equal(reports.length, 1, `expected exactly one onHeartbeatError report, saw ${reports.length}`);
});

test('suppressed ticks do not inflate lockFailures or skip backoff exponent steps', { timeout: 15_000 }, async t => {
  const root = makeRoot(t, 'suppressed-count');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    heartbeatLockWaitMs: 10,
    touchAttempted: attempt => touches.push(attempt),
    onHeartbeatError: report => reports.push(report)
  });
  t.after(() => reg.closeAll());
  reg.open({ instance: 'claude:suppressed:999999999999', sessionId: 'sess:suppressed' });

  const holder = await holdPresenceLock(t, root);
  const waitDeadline = Date.now() + 2_000;
  while (Date.now() < waitDeadline && reports.filter(r => r.code === 'mutation_lock_unavailable').length < 3) {
    await delay(10);
  }
  await holder.release();
  const recoverDeadline = Date.now() + 1_500;
  while (Date.now() < recoverDeadline && !reports.some(r => r.code === HEARTBEAT_RECOVERED)) {
    await delay(10);
  }
  reg.suspend();

  const failedReports = reports.filter(r => r.code === 'mutation_lock_unavailable');
  const recovered = reports.find(r => r.code === HEARTBEAT_RECOVERED);
  assert.ok(failedReports.length >= 3, `expected >= 3 real failed attempts, saw ${failedReports.length}`);
  assert.ok(recovered, 'expected HEARTBEAT_RECOVERED report after lock release');
  assert.ok(failedReports[0].windowMs <= TICK_MS, `1st failure window ${failedReports[0].windowMs}ms > 1 tick`);
  assert.ok(failedReports[1].windowMs <= TICK_MS * 2, `2nd failure window ${failedReports[1].windowMs}ms > 2 ticks`);
  assert.ok(failedReports[2].windowMs <= TICK_MS * 4, `3rd failure window ${failedReports[2].windowMs}ms > 4 ticks`);
  const realFailures = touches.filter(a => !a.ok).length;
  assert.equal(recovered.failures, realFailures,
    `recovered.failures (${recovered.failures}) must equal actual failed attempts (${realFailures}), not suppressed ticks`);
});

test('past half TTL, heartbeat escalates to a bounded blocking wait and clamps backoff inside TTL', { timeout: 30_000 }, async t => {
  const root = makeRoot(t, 'ttl-escalation');
  createLocalStore({ root });
  armWriterControl(root);
  const reports = [];
  const touches = [];
  const reg = new SessionRegistry(root, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    heartbeatLockWaitMs: 5,
    touchAttempted: attempt => touches.push({ at: Date.now(), ...attempt }),
    onHeartbeatError: report => reports.push({ at: Date.now(), ...report })
  });
  const opened = reg.open({ instance: 'claude:escalate:aaaaaaaaaaaa', sessionId: 'sess:escalate' });
  // Tight churn (180ms hold, 10ms gap) where a 5ms probe almost always misses,
  // but urgent lock wait (expiryMs / 4 = 500ms) queues on the lock and wins on release.
  const churn = await churnPresenceLock(t, root, { holdMs: 180, gapMs: 10 });
  t.after(async () => { await churn.stop(); reg.closeAll(); });

  assert.equal(reg.heartbeatUrgentLockWait(), Math.floor(EXPIRY_MS / 4));

  let maxAge = 0;
  let lastHeartbeatMs = Date.parse(opened.heartbeatAt);
  const sampleUntil = Date.now() + EXPIRY_MS + TICK_MS * 10;
  while (Date.now() < sampleUntil) {
    await delay(TICK_MS);
    const live = readPresence(root, 'sess:escalate');
    assert.ok(live, 'presence row must remain on disk');
    const hb = Date.parse(live.heartbeatAt);
    if (hb > lastHeartbeatMs) lastHeartbeatMs = hb;
    maxAge = Math.max(maxAge, Date.now() - lastHeartbeatMs);
  }
  await churn.stop();

  assert.ok(lastHeartbeatMs > Date.parse(opened.heartbeatAt),
    'presence heartbeatAt must advance under tight churn');
  assert.ok(maxAge < EXPIRY_MS,
    `presence aged ${maxAge}ms >= ${EXPIRY_MS}ms TTL despite urgent escalation`);
  const failures = reports.filter(r => r.code === 'mutation_lock_unavailable');
  assert.ok(failures.length >= 1, 'expected normal backoff failures before urgent escalation');

  // Under a continuous hold past half TTL, backoff windows clamp to TICK_MS so
  // urgent retries keep firing across the second half of the TTL.
  const clampRoot = makeRoot(t, 'ttl-clamp');
  createLocalStore({ root: clampRoot });
  armWriterControl(clampRoot);
  const clampReports = [];
  const clampReg = new SessionRegistry(clampRoot, {
    heartbeatIntervalMs: TICK_MS,
    expiryMs: EXPIRY_MS,
    heartbeatLockWaitMs: 10,
    onHeartbeatError: report => clampReports.push({ at: Date.now(), ...report })
  });
  t.after(() => clampReg.closeAll());
  const clampOpened = clampReg.open({ instance: 'claude:clamp:bbbbbbbbbbbb', sessionId: 'sess:clamp' });
  clampReg.suspend();
  const holder = await holdPresenceLock(t, clampRoot);
  const heldHeartbeatMs = Date.parse(clampOpened.heartbeatAt);
  clampReg.resume();
  try {
    const deadline = heldHeartbeatMs + EXPIRY_MS + 500;
    while (Date.now() < deadline && !clampReports.some(r => r.at - heldHeartbeatMs >= Math.floor(EXPIRY_MS / 2) + TICK_MS)) {
      await delay(TICK_MS / 2);
    }
  } finally {
    await holder.release();
    clampReg.suspend();
  }
  const halfPlusTick = Math.floor(EXPIRY_MS / 2) + TICK_MS;
  const lateReports = clampReports.filter(r => r.code === 'mutation_lock_unavailable' && r.at - heldHeartbeatMs >= halfPlusTick);
  assert.ok(lateReports.length >= 1, 'expected at least one late failure report past half TTL');
  assert.ok(lateReports.every(r => r.windowMs <= TICK_MS),
    `expected late backoff windowMs <= ${TICK_MS}ms past half TTL, saw ${lateReports.map(r => r.windowMs).join(',')}`);
});

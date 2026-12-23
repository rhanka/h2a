import assert from "node:assert/strict";
import test from "node:test";

import {
  CLOCK_READ_GUARD_MS,
  createLeaseDeadlineClock
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §7 "Suspend-aware clock and deadlines"), tests RA-R4-08
// (continuity half) and RA-R4-07 (a suspend spends the lease).
//
// The brief is explicit about how a suspend is found: "Detect suspend using
// boot time itself. Do not use a five-second wall/monotonic divergence
// threshold." So continuity is not a wall-clock-vs-monotonic comparison. The
// boot clock is what keeps counting while the machine sleeps, which means a
// suspend is visible as boot advancing further than the lease can account for,
// and the deadlines that were computed before it are simply spent.
//
// Refusals are one-way: regression, a discontinuity outside the combined
// error/rate bounds, and an unreadable source all invalidate the authority.
// Nothing re-arms it.

const READY = 1_700_000_000_000;

function makeClocks(start = 0) {
  const state = { boot: start, mono: start, wall: READY + start };
  const clock = createLeaseDeadlineClock({
    wallNow: () => state.wall,
    monoNow: () => state.mono,
    bootNow: () => state.boot,
    readyServerTimeMs: READY,
    monoWhenAuthWasSentMs: state.mono,
    bootWhenAuthWasSentMs: state.boot
  });
  return { state, clock };
}

test("RA-R4-08: boottime, not a 5 s wall divergence, decides continuity", () => {
  const { state, clock } = makeClocks();
  assert.equal(clock.observeContinuity().ok, true);
  // A wall clock step with the monotonic and boot clocks steady: the wall clock
  // is not the reference, so this is not a discontinuity of the authority.
  state.wall += 60_000;
  const after = clock.observeContinuity();
  assert.equal(after.ok, true, "a wall step alone no longer invalidates the clock");
  // The boot clock is the reference: when it advances without the monotonic
  // clock, the machine slept, and every deadline computed across the sleep is
  // spent.
  state.boot += 30_000;
  const suspended = clock.observeContinuity();
  assert.equal(suspended.ok, false);
  assert.equal(suspended.reason, "clock-jump");
  assert.ok(suspended.bootDeltaMs >= 30_000);
});

test("RA-R4-08: a suspend is reported even below the old five-second threshold", () => {
  const { state, clock } = makeClocks();
  assert.equal(clock.observeContinuity().ok, true);
  // Four seconds of boot time with no monotonic advance: a short suspend. The
  // brief refuses to tie detection to a five-second divergence, so the same
  // guard must see this one.
  state.boot += 4_000;
  const res = clock.observeContinuity();
  assert.equal(res.ok, false);
  assert.equal(res.reason, "clock-jump");
});

test("RA-R4-08: a boot regression invalidates for good", () => {
  const { state, clock } = makeClocks(100_000);
  assert.equal(clock.observeContinuity().ok, true);
  state.boot -= 1;
  const regressed = clock.observeContinuity();
  assert.equal(regressed.ok, false);
  assert.equal(regressed.reason, "clock-jump");
  clock.invalidate("clock-jump");
  assert.equal(clock.certain(), false);
  // Back to a sane reading: a one-way refusal never revives the authority.
  state.boot += 1;
  assert.equal(clock.certain(), false);
  assert.equal(clock.expired(READY + 600_000), true);
});

test("RA-R4-08: an unreadable boot source is uncertainty, never a pass", () => {
  const state = { boot: 1_000, mono: 1_000, wall: READY + 1_000 };
  const clock = createLeaseDeadlineClock({
    wallNow: () => state.wall,
    monoNow: () => state.mono,
    bootNow: () => Number.NaN,
    readyServerTimeMs: READY,
    monoWhenAuthWasSentMs: state.mono,
    bootWhenAuthWasSentMs: state.boot
  });
  const res = clock.observeContinuity();
  assert.equal(res.ok, false);
  assert.equal(res.reason, "clock-uncertain");
  assert.equal(clock.certain(), false);
});

test("RA-R4-07: monotonic and boot advancing together is not a suspend", () => {
  const { state, clock } = makeClocks();
  assert.equal(clock.observeContinuity().ok, true);
  state.boot += 4_000;
  state.mono += 4_000;
  state.wall += 4_000;
  assert.equal(clock.observeContinuity().ok, true);
  // Sampling the two clocks in sequence lets the boot reading lead by the read
  // guard; that slack is the guard's whole purpose, so it stays a pass.
  state.boot += CLOCK_READ_GUARD_MS;
  state.mono += CLOCK_READ_GUARD_MS - 1;
  assert.equal(clock.observeContinuity().ok, true, "the read guard absorbs sampling skew");
});

test("RA-R4-07: a boot reading beyond the read guard spends the lease", () => {
  // The read guard is the only slack a boot reading gets over the monotonic
  // one: past it, the excess is a suspend the lease never accounted for.
  const { state, clock } = makeClocks();
  assert.equal(clock.observeContinuity().ok, true);
  state.boot += CLOCK_READ_GUARD_MS * 10;
  const res = clock.observeContinuity();
  assert.equal(res.ok, false, "a jump beyond the combined bounds is refused");
  assert.equal(res.reason, "clock-jump");
  // Inside the guard, the same comparison passes: the two clocks are sampled
  // in sequence, not at the same instant.
  const { state: steady, clock: steadyClock } = makeClocks();
  assert.equal(steadyClock.observeContinuity().ok, true);
  steady.boot += CLOCK_READ_GUARD_MS - 1;
  assert.equal(steadyClock.observeContinuity().ok, true);
});

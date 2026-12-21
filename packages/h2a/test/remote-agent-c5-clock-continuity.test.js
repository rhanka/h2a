import assert from "node:assert/strict";
import test from "node:test";

import {
  CLOCK_READ_GUARD_MS,
  CLOCK_RATE_GUARD,
  createLeaseDeadlineClock,
  readProcUptime
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// Condition (5), increment H5 (audit gap G2, ruling Q5):
//
//   "apply symmetric tolerance `CLOCK_READ_GUARD_MS + monoDelta *
//    CLOCK_RATE_GUARD` to `bootDelta - monoDelta`, while keeping raw
//    regressions fatal"
//
// The audit's probe P2 found the OLD check refused 11 of 12 one-second ticks on
// this host's real clocks: `/proc/uptime` has 10 ms resolution and
// `performance.now()` is much finer, so the quantized boot delta lands BELOW the
// monotonic one on most ticks. The check read any lag as uncertainty, so a
// healthy workstation would have released every lease roughly once a second as
// soon as increment H6 connected the clock.
//
// The tolerance is therefore SYMMETRIC and grows with the elapsed interval: the
// flat read guard absorbs the 10 ms quantization plus syscall skew, and the rate
// term absorbs the clocks' relative drift over a long interval. Raw regressions
// stay fatal in both directions, and a boot clock that slept is still a jump.

const READY = 1_700_000_000_000;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** A synthetic pair of clocks whose rates the test controls exactly. */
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

test("C5-CLK-03: 60 real ticks without suspend stay continuous", { timeout: 60_000 }, async () => {
  // The REAL sources: `/proc/uptime` (10 ms resolution) against
  // `performance.now()`. This is the reading pair the audit's probe P2 measured,
  // and the one that produced 11 refusals in 12 ticks before the tolerance was
  // symmetric.
  //
  // The cadence is 250 ms rather than the production 1 s, so the case costs 15 s
  // instead of a full minute. What the tolerance has to absorb does not depend
  // on the cadence: quantization is a fixed 10 ms at any interval, while the
  // guard is a flat 20 ms. The 1 s production cadence, where the rate term has
  // its full 2 ms to work with, is pinned deterministically below.
  const wallNow = () => Date.now();
  const clock = createLeaseDeadlineClock({
    wallNow,
    monoNow: () => performance.now(),
    bootNow: () => {
      const read = readProcUptime();
      assert.notEqual(read, null, "the real suspend-aware source must be readable");
      return read.bootMs;
    },
    readyServerTimeMs: READY,
    monoWhenAuthWasSentMs: performance.now(),
    bootWhenAuthWasSentMs: readProcUptime().bootMs
  });

  const ticks = [];
  for (let i = 0; i < 60; i += 1) {
    const res = clock.observeContinuity();
    ticks.push({ i, ...res });
    assert.equal(
      res.ok,
      true,
      `tick ${i} refused on real clocks: ${JSON.stringify(res)} (monoDelta=${res.monoDeltaMs}, bootDelta=${res.bootDeltaMs})`
    );
    await delay(250);
  }
  // The sources really advanced: a test that passed because both readings were
  // frozen would prove nothing about quantization.
  const last = ticks[ticks.length - 1];
  assert.ok(last.monoDeltaMs >= 200, `the monotonic clock advanced: ${last.monoDeltaMs}`);
  assert.ok(last.bootDeltaMs >= 200, `the boot clock advanced: ${last.bootDeltaMs}`);
});

test("C5-CLK-03: /proc/uptime quantization at the 1 s cadence is not a discontinuity", () => {
  // `/proc/uptime` is published with 10 ms resolution, and a reading is
  // TRUNCATED, so the boot delta over a 1 s tick is 990 or 1000 ms while the
  // monotonic delta is ~1000 ms. The boot clock appearing to lag by the
  // quantization step is normal, not uncertainty.
  const state = { t: 0 };
  const clock = createLeaseDeadlineClock({
    wallNow: () => READY + state.t,
    // Truncation to 10 ms, exactly what `/proc/uptime` reports.
    bootNow: () => Math.floor(state.t / 10) * 10,
    monoNow: () => state.t,
    readyServerTimeMs: READY,
    monoWhenAuthWasSentMs: 0,
    bootWhenAuthWasSentMs: 0
  });
  assert.equal(clock.observeContinuity().ok, true);
  for (let tick = 0; tick < 60; tick += 1) {
    // A tick that lands 3 ms past the second, so the boot reading truncates
    // 10 ms off the same interval. This is the exact shape of the audit's P2.
    state.t += 1_003;
    const res = clock.observeContinuity();
    assert.equal(res.ok, true, `tick ${tick}: ${JSON.stringify(res)}`);
    assert.equal(res.monoDeltaMs, 1_003);
    // Each boot reading is truncated to its own 10 ms step, so the delta is the
    // true interval off by less than one step, in either direction.
    const skew = Math.abs(res.monoDeltaMs - res.bootDeltaMs);
    assert.ok(skew < 10, `the boot delta is within one quantization step: ${skew}`);
  }
});

test("C5-CLK-03: the tolerance grows with the interval, at the documented rate", () => {
  const { state, clock } = makeClocks();
  assert.equal(clock.observeContinuity().ok, true);
  // One minute of both clocks at the same rate: the allowance is
  // `CLOCK_READ_GUARD_MS + monoDelta * CLOCK_RATE_GUARD` = 20 + 120 = 140 ms.
  const minute = 60_000;
  const allowance = CLOCK_READ_GUARD_MS + minute * CLOCK_RATE_GUARD;
  state.mono += minute;
  // Inside the allowance in the LAG direction: the boot clock is behind the
  // monotonic one, which the old check refused outright.
  state.boot += minute - Math.floor(allowance) + 1;
  const lagging = clock.observeContinuity();
  assert.equal(
    lagging.ok,
    true,
    `a boot lag inside the allowance is a pass: ${JSON.stringify(lagging)}`
  );
  // And past it, the same direction is an uncertainty, never a jump: the boot
  // clock lagging cannot buy time, but it is not evidence of a suspend either.
  state.mono += minute;
  state.boot += minute - Math.floor(allowance) - 10;
  const beyond = clock.observeContinuity();
  assert.equal(beyond.ok, false);
  assert.equal(beyond.reason, "clock-uncertain", JSON.stringify(beyond));
});

test("C5-CLK-03: a boot clock that leads the monotonic one inside the allowance is a pass", () => {
  const { state, clock } = makeClocks();
  assert.equal(clock.observeContinuity().ok, true);
  const minute = 60_000;
  const allowance = CLOCK_READ_GUARD_MS + minute * CLOCK_RATE_GUARD;
  state.mono += minute;
  state.boot += minute + Math.floor(allowance) - 1;
  const res = clock.observeContinuity();
  assert.equal(res.ok, true, `inside the rate-aware guard: ${JSON.stringify(res)}`);
});

test("C5-CLK-04: a 4 s suspend is still detected", () => {
  const { state, clock } = makeClocks();
  assert.equal(clock.observeContinuity().ok, true);
  // Four seconds of boot time the monotonic clock did not see: the machine
  // slept. 4 000 ms is far past a 20 ms guard, so this stays a jump.
  state.boot += 4_000;
  const res = clock.observeContinuity();
  assert.equal(res.ok, false);
  assert.equal(res.reason, "clock-jump", JSON.stringify(res));
  assert.ok(res.bootDeltaMs >= 4_000);
});

test("C5-CLK-04: raw regressions are fatal in both directions", () => {
  const negativeBoot = makeClocks(100_000);
  assert.equal(negativeBoot.clock.observeContinuity().ok, true);
  negativeBoot.state.boot -= 1;
  const bootBack = negativeBoot.clock.observeContinuity();
  assert.equal(bootBack.reason, "clock-jump", JSON.stringify(bootBack));

  const negativeMono = makeClocks(100_000);
  assert.equal(negativeMono.clock.observeContinuity().ok, true);
  negativeMono.state.mono -= 1;
  const monoBack = negativeMono.clock.observeContinuity();
  assert.equal(monoBack.reason, "clock-jump", JSON.stringify(monoBack));
});

test("C5-CLK-04: an unreadable source is uncertainty, never a pass", () => {
  const state = { boot: 1_000, mono: 1_000 };
  const clock = createLeaseDeadlineClock({
    wallNow: () => READY + state.mono,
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

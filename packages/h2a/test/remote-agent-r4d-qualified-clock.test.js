import assert from "node:assert/strict";
import test from "node:test";

import {
  CLOCK_RATE_GUARD,
  CLOCK_READ_GUARD_MS,
  MAX_UTC_ERROR_MS,
  checkQualifiedClock,
  localBootDeadline,
  readQualifiedClockSample
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §7 "Suspend-aware clock and deadlines"), test RA-R4-08.
//
// The workstation must sample `CLOCK_BOOTTIME` at the native host and pair it
// with a UTC reading that carries its OWN uncertainty, taken from the operating
// system or a qualified time source. An assumed constant is not evidence, so
// `utcErrorBoundMs` is never defaulted here: a caller that cannot state its
// error bound has no qualified sample.
//
// For an absolute server deadline `D` the native host requires BOTH its UTC
// upper bound and its boot-time reading to stay before their own bound. The
// projection below therefore subtracts the UTC error bound and then shrinks the
// remaining budget by the rate guard and the read guard: a deadline can only
// ever be reached early, never late.

const D = 1_700_000_030_000;

test("RA-R4-08: the qualification limits are the ones the brief fixes", () => {
  assert.equal(MAX_UTC_ERROR_MS, 250);
  assert.equal(CLOCK_RATE_GUARD, 0.002);
  assert.equal(CLOCK_READ_GUARD_MS, 20);
});

test("RA-R4-08: a sample states its own UTC error bound, never an assumed one", () => {
  const sample = readQualifiedClockSample({
    bootTimeMs: () => 5_000,
    utcMs: () => 1_700_000_000_000,
    utcErrorBoundMs: () => 42
  });
  assert.equal(sample.ok, true);
  assert.deepEqual(sample.sample, {
    bootTimeMs: 5_000,
    utcMs: 1_700_000_000_000,
    utcErrorBoundMs: 42
  });
});

test("RA-R4-08: no declared error bound is no qualified sample", () => {
  const missing = readQualifiedClockSample({
    bootTimeMs: () => 5_000,
    utcMs: () => 1_700_000_000_000
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, "clock-unqualified");
});

test("RA-R4-08: an unreadable or non-finite source is an invalid sample", () => {
  for (const [boot, utc] of [
    [() => Number.NaN, () => 1_700_000_000_000],
    [() => 5_000, () => Number.POSITIVE_INFINITY],
    [
      () => {
        throw new Error("clock gone");
      },
      () => 1_700_000_000_000
    ],
    [() => -1, () => 1_700_000_000_000]
  ]) {
    const sample = readQualifiedClockSample({ bootTimeMs: boot, utcMs: utc, utcErrorBoundMs: () => 10 });
    assert.equal(sample.ok, false);
    assert.equal(sample.reason, "clock-invalid");
  }
});

test("RA-R4-08: an uncertainty above the qualification limit is refused", () => {
  const over = readQualifiedClockSample({
    bootTimeMs: () => 5_000,
    utcMs: () => 1_700_000_000_000,
    utcErrorBoundMs: () => MAX_UTC_ERROR_MS + 1
  });
  assert.equal(over.ok, false);
  assert.equal(over.reason, "clock-uncertain");

  const atLimit = readQualifiedClockSample({
    bootTimeMs: () => 5_000,
    utcMs: () => 1_700_000_000_000,
    utcErrorBoundMs: () => MAX_UTC_ERROR_MS
  });
  assert.equal(atLimit.ok, true);
});

test("RA-R4-08: the boot deadline is projected from the UTC upper bound", () => {
  // 30 s of budget, 250 ms of error, 20 ms of read guard and 0.2 % of rate:
  // 29 750 ms shrunk by the guard, then minus the read guard.
  const boot = localBootDeadline(
    { bootTimeMs: 1_000, utcMs: D - 30_000, utcErrorBoundMs: MAX_UTC_ERROR_MS },
    D
  );
  assert.equal(boot, 1_000 + Math.floor(29_750 * (1 - CLOCK_RATE_GUARD)) - CLOCK_READ_GUARD_MS);
  // The error bound is never credit: a wider bound only tightens the deadline.
  const tighter = localBootDeadline({ bootTimeMs: 1_000, utcMs: D - 30_000, utcErrorBoundMs: 0 }, D);
  assert.ok(tighter > boot);
});

test("RA-R4-08: a deadline already behind the UTC upper bound gives no budget", () => {
  assert.equal(localBootDeadline({ bootTimeMs: 1_000, utcMs: D + 1, utcErrorBoundMs: 10 }, D), 1_000);
  // Exactly at the upper bound is not budget either: the guard never adds time.
  assert.equal(localBootDeadline({ bootTimeMs: 1_000, utcMs: D - 10, utcErrorBoundMs: 10 }, D), 1_000);
});

test("RA-R4-08: a malformed deadline is refused rather than projected", () => {
  for (const bad of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5]) {
    assert.equal(
      localBootDeadline({ bootTimeMs: 1_000, utcMs: D - 30_000, utcErrorBoundMs: 10 }, bad),
      null,
      `deadline ${String(bad)}`
    );
  }
});

test("RA-R4-08: checkQualifiedClock answers expired when either bound is crossed", () => {
  const sample = { bootTimeMs: 1_000, utcMs: D - 30_000, utcErrorBoundMs: 10 };
  assert.equal(checkQualifiedClock(sample, D).state, "valid");

  const pastUtc = { bootTimeMs: 1_000, utcMs: D, utcErrorBoundMs: 10 };
  assert.equal(checkQualifiedClock(pastUtc, D).state, "expired");

  // The boot half is the projection made from the ANCHOR sample: once the boot
  // reading reaches it, the UTC half being inside its bound is not enough. The
  // projection is passed in, so a later reading cannot re-derive a later bound
  // from the same stale UTC stamp — that re-derivation is the extension the
  // check exists to refuse.
  const anchor = localBootDeadline(sample, D);
  const pastBoot = { bootTimeMs: anchor, utcMs: D - 30_000, utcErrorBoundMs: 10 };
  assert.equal(checkQualifiedClock(pastBoot, D, anchor).state, "expired");
  // One millisecond short of the anchor is still inside.
  assert.equal(
    checkQualifiedClock({ ...pastBoot, bootTimeMs: anchor - 1 }, D, anchor).state,
    "valid"
  );
  // Re-deriving the bound from a later sample would have answered `valid`.
  assert.equal(checkQualifiedClock(pastBoot, D, localBootDeadline(pastBoot, D)).state, "valid");

  const uncertain = { bootTimeMs: 1_000, utcMs: D - 30_000, utcErrorBoundMs: MAX_UTC_ERROR_MS + 1 };
  const refused = checkQualifiedClock(uncertain, D);
  assert.equal(refused.state, "refused");
  assert.equal(refused.reason, "clock-uncertain");
});

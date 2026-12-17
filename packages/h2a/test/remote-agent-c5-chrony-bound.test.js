import assert from "node:assert/strict";
import test from "node:test";

import {
  CHRONY_TRACKING_COMMAND,
  CHRONY_TRACKING_MAX_REF_AGE_MS,
  CHRONY_TRACKING_TIMEOUT_MS,
  CLOCK_SAMPLE_MAX_CACHE_MS,
  createChronyClockSampler
} from "../dist/runtime/remote-agent/index.js";
import * as qualifiedNativeClock from "../dist/runtime/remote-agent/qualified-native-clock.js";

// Remote activation condition (5), increment H2 (audit gaps G5, G6, G7; Q2).
//
// The workstation's UTC evidence is the live `chronyc -n tracking` report,
// which an ordinary user can run; the privileged `/var/lib/chrony/tracking`
// path the previous adapter read is not evidence this host can obtain. The
// quantity is an ERROR BOUND, not an offset: |offset| + root dispersion + half
// the root delay, never below 1 ms and never above the 250 ms qualification
// limit. Nothing here spawns `chronyc`: every case injects the command output,
// which is the only seam the ruling allows.

const NOW = 1_700_000_000_000;
const BOOT = 1_000_000;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `chronyc -n tracking` prints `Ref time (UTC)` in this exact shape. */
function refTimeText(atMs) {
  const d = new Date(atMs);
  const pad = (value, width = 2) => String(value).padStart(width, " ");
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCDate())} ${pad(
    d.getUTCHours()
  )}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

/** One `chronyc -n tracking` report, field by field. */
function tracking({
  offsetSeconds = 0.004,
  dispersionSeconds = 0.003,
  delaySeconds = 0.012,
  stratum = 3,
  leap = "Normal",
  refAgeMs = 60_000,
  drop = []
} = {}) {
  const lines = [
    ["Reference ID", "A9FEA97B (time.cloudflare.com)"],
    ["Stratum", String(stratum)],
    ["Ref time (UTC)", refTimeText(NOW - refAgeMs)],
    ["System time", `${offsetSeconds.toFixed(9)} seconds fast of NTP time`],
    ["Last offset", "+0.000000268 seconds"],
    ["RMS offset", "0.000001348 seconds"],
    ["Frequency", "1.116 ppm fast"],
    ["Residual freq", "+0.001 ppm"],
    ["Skew", "0.101 ppm"],
    ["Root delay", `${delaySeconds.toFixed(9)} seconds`],
    ["Root dispersion", `${dispersionSeconds.toFixed(9)} seconds`],
    ["Update interval", "1042.9 seconds"],
    ["Leap status", leap]
  ];
  return `${lines
    .filter(([name]) => !drop.includes(name))
    .map(([name, value]) => `${name.padEnd(16)}: ${value}`)
    .join("\n")}\n`;
}

function sampler(text, overrides = {}) {
  return createChronyClockSampler({
    readTracking: async () => text,
    bootTimeMs: () => BOOT,
    utcMs: () => NOW,
    ...overrides
  });
}

test("C5-UTC-01 the bound includes dispersion and half the root delay", async () => {
  // 4 ms of offset + 3 ms of dispersion + 6 ms of half the root delay: an
  // adapter that reported only `System time` would claim 4 ms and authorize
  // 9 ms of effects it cannot justify.
  const read = await sampler(tracking()).sample();
  assert.equal(read.ok, true);
  assert.equal(read.sample.utcErrorBoundMs, 13);
  assert.equal(read.sample.bootTimeMs, BOOT, "the sample carries the boot reading");
  assert.equal(read.sample.utcMs, NOW, "the sample carries the UTC reading");

  // A negative offset is a magnitude, not a credit.
  const behind = await sampler(tracking({ offsetSeconds: -0.004 })).sample();
  assert.equal(behind.ok, true);
  assert.equal(behind.sample.utcErrorBoundMs, 13);
});

test("C5-UTC-02 an unsynchronised source gives no sample", async () => {
  for (const [label, text] of [
    ["leap not synchronised", tracking({ leap: "Not synchronised" })],
    ["stratum zero", tracking({ stratum: 0 })],
    ["stratum sixteen", tracking({ stratum: 16 })],
    ["a reference an hour and a second old", tracking({ refAgeMs: CHRONY_TRACKING_MAX_REF_AGE_MS + 1_000 })],
    ["no leap status at all", tracking({ drop: ["Leap status"] })],
    ["no stratum at all", tracking({ drop: ["Stratum"] })],
    ["no reference time at all", tracking({ drop: ["Ref time (UTC)"] })]
  ]) {
    const read = await sampler(text).sample();
    assert.equal(read.ok, false, `${label}: no qualified sample`);
    assert.equal(read.reason, "clock-unqualified", `${label}: the source cannot be qualified`);
  }
  // A reference time at the limit is still evidence: 3 600 s is allowed.
  const atLimit = await sampler(tracking({ refAgeMs: CHRONY_TRACKING_MAX_REF_AGE_MS })).sample();
  assert.equal(atLimit.ok, true, "an hour-old but in-limit reference stays qualified");
});

test("C5-UTC-03 the bound is never below 1 ms", async () => {
  // A perfect source still cannot claim zero uncertainty: the contract floor is
  // 1 ms, so a sub-millisecond bound is RAISED, never reported as 0 and never
  // refused.
  const zero = await sampler(
    tracking({ offsetSeconds: 0, dispersionSeconds: 0, delaySeconds: 0 })
  ).sample();
  assert.equal(zero.ok, true);
  assert.equal(zero.sample.utcErrorBoundMs, 1);

  const subMillisecond = await sampler(
    tracking({ offsetSeconds: 0.000_2, dispersionSeconds: 0.000_2, delaySeconds: 0.000_2 })
  ).sample();
  assert.equal(subMillisecond.ok, true);
  assert.equal(subMillisecond.sample.utcErrorBoundMs, 1, "0.3 ms rounds up to the 1 ms floor");
});

test("C5-UTC-04 251 ms is refused", async () => {
  const atLimit = await sampler(tracking({ offsetSeconds: 0.25, dispersionSeconds: 0, delaySeconds: 0 })).sample();
  assert.equal(atLimit.ok, true, "250 ms is inside the contract");
  assert.equal(atLimit.sample.utcErrorBoundMs, 250);

  const above = await sampler(tracking({ offsetSeconds: 0.251, dispersionSeconds: 0, delaySeconds: 0 })).sample();
  assert.equal(above.ok, false);
  assert.equal(above.reason, "clock-uncertain");

  // Uncertain by dispersion alone is the same refusal: the sum is what counts.
  const spread = await sampler(
    tracking({ offsetSeconds: 0.1, dispersionSeconds: 0.15, delaySeconds: 0.004 })
  ).sample();
  assert.equal(spread.ok, false);
  assert.equal(spread.reason, "clock-uncertain");
});

test("C5-UTC-05 an ordinary user obtains a bound", async () => {
  // The production source is the unprivileged command, never a root-only file:
  // the privileged adapter the audit probed is gone from this build.
  assert.deepEqual(CHRONY_TRACKING_COMMAND, ["chronyc", "-n", "tracking"]);
  assert.equal(qualifiedNativeClock.readSystemClockErrorBoundMs, undefined);
  assert.equal(qualifiedNativeClock.CHRONY_TRACKING_FILENAMES, undefined);

  let reads = 0;
  const read = await createChronyClockSampler({
    readTracking: async () => {
      reads += 1;
      return tracking();
    },
    bootTimeMs: () => BOOT,
    utcMs: () => NOW
  }).sample();
  assert.equal(reads, 1, "the command output is read once per sample");
  assert.equal(read.ok, true);
  assert.equal(read.sample.utcErrorBoundMs, 13);
});

test("C5-UTC cache: one sample serves every renewal for at most five seconds", async () => {
  let reads = 0;
  let now = NOW;
  const cached = createChronyClockSampler({
    readTracking: async () => {
      reads += 1;
      return tracking();
    },
    bootTimeMs: () => BOOT + (now - NOW),
    utcMs: () => now
  });

  const first = await cached.sample();
  assert.equal(first.ok, true);
  now += CLOCK_SAMPLE_MAX_CACHE_MS - 1;
  const served = await cached.sample();
  assert.equal(reads, 1, "an in-cache sample is reused, never re-read");
  assert.equal(served.sample.utcMs, NOW, "the cached sample is the one that was taken");

  now += 2;
  const fresh = await cached.sample();
  assert.equal(reads, 2, "past the cache age a new sample is taken");
  assert.equal(fresh.sample.utcMs, now);
});

test("C5-UTC timeout: a source that does not answer inside the bound is no sample", async () => {
  const samplerWithTimeout = createChronyClockSampler({
    // `chronyc` never answers: the ruling's 500 ms bound, shortened here so the
    // test is quick. The default is asserted below.
    readTracking: () => new Promise(() => {}),
    bootTimeMs: () => BOOT,
    utcMs: () => NOW,
    timeoutMs: 25
  });
  const started = Date.now();
  const read = await samplerWithTimeout.sample();
  assert.equal(read.ok, false);
  assert.equal(read.reason, "clock-unqualified");
  assert.equal(Date.now() - started < 1_000, true, "the read is bounded, not awaited forever");
  assert.equal(CHRONY_TRACKING_TIMEOUT_MS, 500, "the production bound is 500 ms");

  // A command failure is the same refusal: no evidence is not zero uncertainty.
  const failed = await createChronyClockSampler({
    readTracking: async () => null,
    bootTimeMs: () => BOOT,
    utcMs: () => NOW
  }).sample();
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, "clock-unqualified");
});

test("C5-UTC invalid: an impossible reading is refused, never clamped", async () => {
  const read = await sampler(tracking({ drop: ["System time"] })).sample();
  assert.equal(read.ok, false);
  assert.equal(read.reason, "clock-invalid");

  const negative = await sampler(
    tracking({ drop: ["Root dispersion"] })
  ).sample();
  assert.equal(negative.ok, false);
  assert.equal(negative.reason, "clock-invalid");
});

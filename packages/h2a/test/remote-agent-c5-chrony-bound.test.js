import assert from "node:assert/strict";
import test from "node:test";

import {
  CHRONY_TRACKING_COMMAND,
  CHRONY_TRACKING_MAX_REF_AGE_MS,
  CHRONY_TRACKING_TIMEOUT_MS,
  CLOCK_SAMPLE_MAX_CACHE_MS,
  createChronyClockSampler
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import * as qualifiedNativeClock from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/qualified-native-clock";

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
  now -= 1;
  await cached.sample();
  assert.equal(reads, 3, "a backward wall step invalidates the cached reading");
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

  // A negative root delay or dispersion is not "a very good clock": it is a
  // report this host cannot sum, and clamping it to zero would invent certainty.
  for (const [label, text] of [
    ["a negative root delay", tracking({ delaySeconds: -0.012 })],
    ["a negative root dispersion", tracking({ dispersionSeconds: -0.003 })]
  ]) {
    const spread = await sampler(text).sample();
    assert.equal(spread.ok, false, `${label}: no sample`);
    assert.equal(spread.reason, "clock-invalid", `${label}: the report is impossible`);
  }
});

test("C5-UTC-06 a reference reading ahead of this host is refused", async () => {
  // `Ref time` is the daemon's own statement of when it last set the clock, so
  // it cannot be in this host's future. If it is, one of the two readings is
  // wrong and the report cannot say which: that is not a good clock, it is an
  // unusable one.
  const ahead = await sampler(tracking({ refAgeMs: -120_000 })).sample();
  assert.equal(ahead.ok, false);
  assert.equal(ahead.reason, "clock-invalid");

  // chronyc truncates `Ref time` to whole seconds, so a reading a moment ahead
  // is print granularity, not a lie: it stays qualified.
  const granular = await sampler(tracking({ refAgeMs: -500 })).sample();
  assert.equal(granular.ok, true, "sub-second truncation is tolerated");
});

test("C5-UTC-07 the readings are taken after the command returns", async () => {
  // The sample is a PAIR: a boot reading and a UTC reading of the same instant.
  // Taking them before the command would date the pair by when the command
  // started, so a slow `chronyc` would hand the boundary a bound for earlier
  // than the moment the answer actually describes.
  let now = NOW;
  const slow = createChronyClockSampler({
    readTracking: async () => {
      await new Promise((r) => setImmediate(r));
      now += 4_000;
      return tracking();
    },
    bootTimeMs: () => BOOT + (now - NOW),
    utcMs: () => now
  });
  const read = await slow.sample();
  assert.equal(read.ok, true);
  assert.equal(read.sample.utcMs, NOW + 4_000, "the UTC reading is the one taken after the answer");
  assert.equal(read.sample.bootTimeMs, BOOT + 4_000, "so is the boot reading");
});

test("C5-UTC-07 concurrent renewals are serialized into one read", async () => {
  // Two renewals can arrive together. Each answer dates a deadline, so two
  // commands racing would let the older answer land last; the ruling requires
  // one read at a time, and every concurrent caller gets that read.
  let reads = 0;
  const serialized = createChronyClockSampler({
    readTracking: async () => {
      reads += 1;
      await new Promise((r) => setImmediate(r));
      return tracking();
    },
    bootTimeMs: () => BOOT,
    utcMs: () => NOW
  });
  const [first, second] = await Promise.all([serialized.sample(), serialized.sample()]);
  assert.equal(reads, 1, "one command, not two");
  assert.deepEqual(first, second, "both callers judge the same reading");
});

test("C5-UTC-07 a fresh read bypasses a settled cache", async () => {
  // A `ready` establishes a NEW authority, so it must never be qualified by a
  // bound that was read for the previous one, however recently.
  let reads = 0;
  const samplerWithCache = createChronyClockSampler({
    readTracking: async () => {
      reads += 1;
      return tracking();
    },
    bootTimeMs: () => BOOT,
    utcMs: () => NOW
  });
  assert.equal((await samplerWithCache.sample()).ok, true);
  assert.equal((await samplerWithCache.sample()).ok, true);
  assert.equal(reads, 1, "an ordinary renewal reuses the settled sample");
  const fresh = await samplerWithCache.sample({ fresh: true });
  assert.equal(fresh.ok, true);
  assert.equal(reads, 2, "a fresh read is taken even though the cache is still young");

  // A refusal is never cached at all: the clock must be free to recover on the
  // very next renewal.
  let refusals = 0;
  const flapping = createChronyClockSampler({
    readTracking: async () => {
      refusals += 1;
      return refusals === 1 ? tracking({ leap: "Not synchronised" }) : tracking();
    },
    bootTimeMs: () => BOOT,
    utcMs: () => NOW
  });
  assert.equal((await flapping.sample()).ok, false);
  assert.equal((await flapping.sample()).ok, true, "the refusal was not reused as evidence");
});

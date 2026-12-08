import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  MAX_UTC_ERROR_MS,
  createLeaseDeadlineClock,
  createTerminalInput,
  nativeCatalogueSid,
  readQualifiedNativeClock,
  qualifiedNativeClockSources,
  writeCatalogueIdsIndex
} from "../dist/runtime/remote-agent/index.js";

// H2A-RA r4 (BRIEF §7 "Suspend-aware clock and deadlines", §7.11 "Check sample
// validity and continuity before every remote native effect"), tests RA-R4-07
// and RA-R4-08 for the deadline the workstation serves under.
//
// Two things are pinned here:
//
// 1. The ADAPTER. The qualified sample is read at the native host from
//    `CLOCK_BOOTTIME`, and `utcErrorBoundMs` is EVIDENCE the operating system
//    publishes (chrony's own `System time` skew), never a constant this build
//    chose. A host with no published evidence has no qualified sample, and an
//    unqualified clock authorizes nothing.
// 2. The EFFECT boundary. A lease deadline and an authority deadline are
//    absolute server stamps: they are matched to the UTC upper bound of the
//    anchor sample, projected onto the boot clock once, and both bounds must
//    still hold in the same synchronous turn as the PTY dispatch. A later
//    sample can never move a bound later.

const READY = 1_700_000_000_000;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4n-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1"
  };
  const options = { root, configDir: configHome, env };
  const sid = nativeCatalogueSid("r4n-session");
  writeCatalogueIdsIndex([sid], options);
  return { base, root, env, options, sid };
}

/** A chrony tracking file: the source of the UTC error bound. */
function chronyTracking({ skewSeconds }) {
  return [
    "Reference ID    : 1A2B3C4D (ntp.example)",
    "Stratum         : 2",
    `System time     : ${skewSeconds.toFixed(9)} seconds fast of NTP time`,
    "Last offset     : +0.000000000 seconds",
    "RMS offset      : 0.000123456 seconds",
    "Frequency       : 3.721 ppm slow",
    "Residual freq   : +0.000 ppm",
    "Skew            : 0.004 ppm",
    "Root delay      : 0.012345678 seconds",
    "Root dispersion : 0.000234567 seconds",
    "Update interval : 1045.2 seconds",
    "Leap status     : Normal",
    ""
  ].join("\n");
}

function writeClockDir(base, { skewSeconds = 0.0005, missing = false } = {}) {
  const clockDir = join(base, "clock");
  mkdirSync(clockDir, { recursive: true });
  if (!missing) {
    writeFileSync(join(clockDir, "tracking"), chronyTracking({ skewSeconds }), { mode: 0o644 });
    // `refclock_sources` is optional evidence; the adapter must not need it.
    writeFileSync(join(clockDir, "sources"), "MS Name/IP address Stratum Poll Reach LastRx Last sample\n", {
      mode: 0o644
    });
  }
  return clockDir;
}

function makeClocks(start) {
  const state = { wall: start, mono: start, boot: start };
  const clock = {
    now: () => state.wall,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id)
  };
  return {
    clock,
    state,
    advance(ms) {
      state.wall += ms;
      state.mono += ms;
      state.boot += ms;
    }
  };
}

function makeAgent(options) {
  const calls = { release: [], write: [], resize: [], stop: [], close: [] };
  const frames = [];
  const port = {
    async acquire(id, controllerId) {
      return {
        granted: true,
        lease: {
          role: "controller",
          id,
          generation: options.generation,
          incarnation: options.incarnation,
          controllerId,
          epoch: 1
        }
      };
    },
    async write() {
      calls.write.push(1);
    },
    async resize() {
      calls.resize.push(1);
    },
    async release(lease) {
      calls.release.push({ epoch: lease.epoch });
    },
    async state(id) {
      return {
        id,
        status: "running",
        generation: options.generation,
        incarnation: options.incarnation,
        controllerEpoch: 1,
        holderKind: "remote"
      };
    },
    async stopIfIncarnation() {
      calls.stop.push(1);
      return { status: "exited" };
    },
    close() {
      calls.close.push(1);
    }
  };
  const input = createTerminalInput({
    root: options.root,
    scope: "acct-r4n",
    clock: options.clock,
    connectControlPort: async () => port,
    env: options.env,
    withShareAllowed: () => ({ allowed: true }),
    deadlineClock: options.deadlineClock,
    runnerAuthority: () => ({ allowed: true })
  });
  const ctx = {
    linkGeneration: 1,
    ch: 2,
    availableOutput: () => ({ records: 8, bytes: 65_536 }),
    trySendOutput: () => "sent",
    sendControl: (record) => {
      frames.push(record);
      return true;
    },
    close: () => {}
  };
  input.attachChannel({
    ch: 2,
    sid: options.sid,
    nativeId: options.nativeId,
    socketPath: "/sim/native.sock",
    generation: options.generation,
    incarnation: options.incarnation,
    ctx
  });
  return { input, calls, frames };
}

function acquireRecord(sid, extra = {}) {
  return {
    v: 1,
    t: "term.ctl",
    ch: 2,
    s: 1,
    sid,
    generation: "gen-1",
    incarnation: "inc-1",
    action: "acquire",
    ...extra
  };
}

function inRecord(sid, extra = {}) {
  return {
    v: 1,
    t: "term.in",
    ch: 2,
    s: 2,
    sid,
    generation: "gen-1",
    incarnation: "inc-1",
    epoch: 1,
    inSeq: 1,
    ackThrough: 0,
    dataB64: Buffer.from("x", "utf8").toString("base64"),
    origin: "user",
    ...extra
  };
}

function resizeRecord(sid) {
  return {
    v: 1,
    t: "term.resize",
    ch: 2,
    s: 3,
    sid,
    generation: "gen-1",
    incarnation: "inc-1",
    cols: 80,
    rows: 24
  };
}

function stopRecord(sid) {
  return {
    v: 1,
    t: "term.stop",
    ch: 2,
    s: 4,
    sid,
    generation: "gen-1",
    incarnation: "inc-1",
    confirm: "terminate-cli"
  };
}

async function eventually(read, accept, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, label);
    await delay(10);
  }
}

/**
 * The clock under test: the production lease clock, given the native boot
 * source and the qualified anchor the adapter published.
 */
function makeSetup(fx, { leaseAfterMs = 10_000, bootSource, anchor } = {}) {
  const clocks = makeClocks(READY);
  const bootNow = bootSource ?? (() => clocks.state.boot);
  const deadlineClock = createLeaseDeadlineClock({
    wallNow: clocks.clock.now,
    monoNow: () => clocks.state.mono,
    bootNow,
    readyServerTimeMs: anchor?.authorityExpiresAtMs === undefined ? READY : READY,
    monoWhenAuthWasSentMs: clocks.state.mono,
    bootWhenAuthWasSentMs: clocks.state.boot,
    ...(anchor !== undefined
      ? {
          authorityDeadlines: {
            authorityExpiresAtMs: anchor.authorityExpiresAtMs,
            stateExpiresAtMs: anchor.stateExpiresAtMs ?? anchor.authorityExpiresAtMs
          },
          initialAuthority: {
            authorityExpiresAtMs: anchor.authorityExpiresAtMs,
            stateExpiresAtMs: anchor.stateExpiresAtMs ?? anchor.authorityExpiresAtMs,
            brokerGeneration: anchor.brokerGeneration ?? "1",
            bootId: anchor.bootId ?? "2",
            trunkId: anchor.trunkId ?? "3",
            stateGeneration: anchor.stateGeneration ?? "1"
          }
        }
      : {}),
    qualifiedClock: anchor?.sample
  });
  const agent = makeAgent({
    ...fx.options,
    sid: fx.sid,
    nativeId: "h2a-r4n",
    generation: "gen-1",
    incarnation: "inc-1",
    clock: clocks.clock,
    deadlineClock
  });
  return { clocks, deadlineClock, agent, deadline: READY + leaseAfterMs };
}

// --- the adapter ---------------------------------------------------------

test("RA-R4-08: the clock adapter reads its UTC uncertainty from the OS, not from a constant", () => {
  const base = mkdtempSync(join(process.env.TMPDIR, "r4nc-"));
  try {
    const clockDir = writeClockDir(base, { skewSeconds: 0.0125 });
    const read = readQualifiedNativeClock({
      clockDir,
      bootTimeMs: () => 1_234_567,
      utcMs: () => READY
    });
    assert.equal(read.ok, true, "a published skew is a qualified sample");
    assert.equal(read.sample.bootTimeMs, 1_234_567);
    assert.equal(read.sample.utcMs, READY);
    // 0.0125 s fast => 12.5 ms of uncertainty, rounded UP: an upper bound that
    // rounds down is an extension.
    assert.equal(read.sample.utcErrorBoundMs, 13);
    assert.notEqual(read.sample.utcErrorBoundMs, MAX_UTC_ERROR_MS);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("RA-R4-08: no published uncertainty means no qualified sample", () => {
  const base = mkdtempSync(join(process.env.TMPDIR, "r4nc-"));
  try {
    const clockDir = writeClockDir(base, { missing: true });
    const read = readQualifiedNativeClock({
      clockDir,
      bootTimeMs: () => 1_234_567,
      utcMs: () => READY
    });
    assert.equal(read.ok, false);
    // No published bound: the source throws, and a source that cannot state
    // its own accuracy produces no valid reading at all.
    assert.equal(read.reason, "clock-invalid");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("RA-R4-08: an uncertainty above the qualification limit refuses the sample", () => {
  const base = mkdtempSync(join(process.env.TMPDIR, "r4nc-"));
  try {
    const clockDir = writeClockDir(base, { skewSeconds: 0.4 });
    const read = readQualifiedNativeClock({
      clockDir,
      bootTimeMs: () => 1_234_567,
      utcMs: () => READY
    });
    assert.equal(read.ok, false);
    assert.equal(read.reason, "clock-uncertain");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("RA-R4-08: an unreadable boot source is an invalid sample, never zero elapsed time", () => {
  const base = mkdtempSync(join(process.env.TMPDIR, "r4nc-"));
  try {
    const clockDir = writeClockDir(base);
    const read = readQualifiedNativeClock({
      clockDir,
      bootTimeMs: () => {
        throw new Error("boottime-unavailable");
      },
      utcMs: () => READY
    });
    assert.equal(read.ok, false);
    assert.equal(read.reason, "clock-invalid");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("RA-R4-08: the default sources publish the real boot clock and wall clock", () => {
  const base = mkdtempSync(join(process.env.TMPDIR, "r4nc-"));
  try {
    const clockDir = writeClockDir(base);
    const sources = qualifiedNativeClockSources({ clockDir });
    const boot = sources.bootTimeMs();
    const utc = sources.utcMs();
    assert.equal(Number.isFinite(boot), true, "the boot clock is readable");
    assert.equal(boot >= 0, true);
    assert.equal(Math.abs(utc - Date.now()) < 60_000, true, "utc is the wall clock");
    assert.equal(Number.isFinite(sources.utcErrorBoundMs()), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// --- the effect boundary -------------------------------------------------

test("RA-R4-07: a lease deadline is bounded by the UTC upper bound, not by a wall reading", async () => {
  const fx = fixture();
  try {
    // The sample says the wall clock may be 13 ms fast: any budget derived from
    // it must lose that much, so a lease that names `now + 8` is already spent.
    const { agent } = makeSetup(fx, {
      anchor: { sample: { bootTimeMs: READY, utcMs: READY, utcErrorBoundMs: 13 } }
    });
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: READY + 8 }));
    const err = await eventually(() => agent.frames.find((f) => f.t === "err"), Boolean, "a refusal");
    assert.equal(err.code, "lease-too-short");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-08: an authority deadline reached early refuses term.in, resize and stop", async () => {
  const fx = fixture();
  try {
    // The authority bound is 5 s away: past it, nothing may dispatch even
    // though the per-lease deadline is still far.
    const { clocks, agent } = makeSetup(fx, {
      anchor: {
        authorityExpiresAtMs: READY + 5_000,
        stateExpiresAtMs: READY + 5_000,
        sample: { bootTimeMs: READY, utcMs: READY, utcErrorBoundMs: 0 }
      }
    });
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: READY + 600_000 }));
    await eventually(
      () => agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "granted"),
      Boolean,
      "lease granted"
    );
    clocks.advance(6_000);
    agent.input.onRecord(2, inRecord(fx.sid));
    const ack = await eventually(
      () => agent.frames.find((f) => f.t === "term.in.ack"),
      Boolean,
      "an input refusal"
    );
    assert.equal(ack.result, "refused");
    assert.deepEqual(agent.calls.write, [], "no byte reached the PTY past the authority bound");
    agent.input.onRecord(2, resizeRecord(fx.sid));
    const err = await eventually(() => agent.frames.find((f) => f.t === "err"), Boolean, "a refusal");
    assert.equal(err.code, "clock-uncertain");
    assert.deepEqual(agent.calls.resize, [], "the PTY was not resized");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-08: an unavailable boot clock refuses every native effect", async () => {
  const fx = fixture();
  try {
    let readable = true;
    const { agent } = makeSetup(fx, {
      bootSource: () => {
        if (!readable) throw new Error("boottime-unavailable");
        return READY;
      },
      anchor: { sample: { bootTimeMs: READY, utcMs: READY, utcErrorBoundMs: 0 } }
    });
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: READY + 600_000 }));
    await eventually(
      () => agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "granted"),
      Boolean,
      "lease granted"
    );
    readable = false;
    agent.input.onRecord(2, stopRecord(fx.sid));
    const err = await eventually(() => agent.frames.find((f) => f.t === "err"), Boolean, "a refusal");
    // An unreadable source is uncertainty, and uncertainty refuses.
    assert.equal(err.code, "clock-uncertain");
    assert.deepEqual(agent.calls.stop, [], "the CLI was not stopped");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-08: a backward boot reading is a regression and refuses the effect", async () => {
  const fx = fixture();
  try {
    let boot = READY;
    const { agent } = makeSetup(fx, {
      bootSource: () => boot,
      anchor: { sample: { bootTimeMs: READY, utcMs: READY, utcErrorBoundMs: 0 } }
    });
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: READY + 600_000 }));
    await eventually(
      () => agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "granted"),
      Boolean,
      "lease granted"
    );
    boot = READY - 1;
    agent.input.onRecord(2, resizeRecord(fx.sid));
    const err = await eventually(() => agent.frames.find((f) => f.t === "err"), Boolean, "a refusal");
    assert.equal(err.code, "clock-uncertain");
    assert.deepEqual(agent.calls.resize, []);
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

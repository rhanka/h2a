import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  createLeaseDeadlineClock,
  createTerminalInput,
  nativeCatalogueSid,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// RA-3b (BRIEF §7.1–§7.4, §7.6; RED test 6 + ADDENDUM M5): the workstation
// enforces the per-lease deadline itself, with a suspend-aware clock, and
// fails closed on any clock uncertainty before touching the PTY.
//
// The `leaseExpiresAtMs` a forwarded acquire carries is in SERVER time. The
// workstation maps it onto a clock that never runs slower than real time --
// `CLOCK_BOOTTIME` keeps counting across a suspend while `CLOCK_MONOTONIC`
// stops -- and treats an unreadable, wrapped or unsynchronised clock as
// expired, never as "not yet". A suspend or a clock jump releases every lease.

const READY_SERVER_TIME_MS = 1_700_000_000_000;
const HANDSHAKE_RTT_MS = 1_500;
const MIN_LEASE_MS = 5_000;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "ra3b-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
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
  const sid = nativeCatalogueSid("ra3b-session");
  writeCatalogueIdsIndex([sid], options);
  return { base, root, env, options, sid };
}

/**
 * A clock whose readings can be moved independently on each source: that is
 * what a suspend looks like from inside the process (boottime advances,
 * monotonic does not) and what a clock step looks like (wall jumps).
 */
function makeClocks(start) {
  const state = {
    wall: start,
    mono: start,
    boot: start,
    timers: new Map(),
    nextTimer: 1
  };
  const clock = {
    now: () => state.wall,
    setTimeout: (fn, ms) => {
      const id = state.nextTimer++;
      const timer = setTimeout(fn, ms);
      state.timers.set(id, timer);
      return id;
    },
    clearTimeout: (id) => {
      const timer = state.timers.get(id);
      if (timer) clearTimeout(timer);
      state.timers.delete(id);
    }
  };
  return {
    clock,
    state,
    /** Advance every source by `ms`. */
    advance(ms) {
      state.wall += ms;
      state.mono += ms;
      state.boot += ms;
    },
    /** Sleep for real, then advance every source: the watchdog ticks run. */
    async tick(ms) {
      await delay(ms);
      this.advance(ms);
    }
  };
}

function makeAgent(options) {
  const calls = { release: [], write: [], resize: [], close: [] };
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
    async write(lease, data) {
      calls.write.push({ epoch: lease.epoch, data });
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
      return { status: "exited" };
    },
    close() {
      calls.close.push(1);
    }
  };
  const input = createTerminalInput({
    root: options.root,
    scope: "acct-ra3b",
    clock: options.clock,
    connectControlPort: async () => port,
    env: options.env,
    withShareAllowed: () => ({ allowed: true }),
    // This suite is about the DEADLINE, not the native authority: `term.in`
    // now asks the runner gate (P0-1), so the fixture authorizes explicitly and
    // leaves the deadline as the only thing that can refuse a write.
    runnerAuthority: () => ({ allowed: true }),
    deadlineClock: options.deadlineClock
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
    close: () => calls.close.push(2)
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

function termIn(sid, inSeq, data = "x") {
  return {
    v: 1,
    t: "term.in",
    ch: 2,
    s: inSeq,
    sid,
    generation: "gen-1",
    incarnation: "inc-1",
    epoch: 1,
    inSeq,
    ackThrough: inSeq - 1,
    origin: "user",
    dataB64: Buffer.from(data, "utf8").toString("base64")
  };
}

function acquireRecord(sid, extra = {}) {
  return { v: 1, t: "term.ctl", ch: 2, s: 1, sid, generation: "gen-1", incarnation: "inc-1", action: "acquire", ...extra };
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

// ============================================================================
// §7.2 conservative mapping
// ============================================================================

test("RA-3b clock: estServerNow never runs behind server time, even on a suspend", () => {
  const clocks = makeClocks(READY_SERVER_TIME_MS - HANDSHAKE_RTT_MS);
  const deadlineClock = createLeaseDeadlineClock({
    wallNow: clocks.clock.now,
    monoNow: () => clocks.state.mono,
    bootNow: () => clocks.state.boot,
    readyServerTimeMs: READY_SERVER_TIME_MS,
    monoWhenAuthWasSentMs: clocks.state.mono,
    bootWhenAuthWasSentMs: clocks.state.boot
  });

  // At `ready` the estimate equals the server time the broker stamped.
  assert.equal(deadlineClock.estServerNow(), READY_SERVER_TIME_MS);

  // A real suspend: boottime advances, the monotonic clock stops. The estimate
  // must follow the suspend-aware source, so the lease expires on time rather
  // than up to 4 s late.
  clocks.state.boot += 4_000;
  clocks.state.wall += 4_000;
  assert.equal(deadlineClock.estServerNow(), READY_SERVER_TIME_MS + 4_000);
  assert.equal(deadlineClock.suspendAware, true);

  // A backward clock step must never rewind the estimate.
  const before = deadlineClock.estServerNow();
  clocks.state.boot -= 30_000;
  clocks.state.wall -= 30_000;
  clocks.state.mono -= 30_000;
  assert.ok(deadlineClock.estServerNow() >= before, "the estimate never goes backwards");
});

test("RA-3b clock: an uncertainty fails closed instead of granting time", () => {
  const clocks = makeClocks(READY_SERVER_TIME_MS);
  const flaky = createLeaseDeadlineClock({
    wallNow: clocks.clock.now,
    monoNow: () => clocks.state.mono,
    bootNow: () => {
      throw new Error("boottime-unreadable");
    },
    readyServerTimeMs: READY_SERVER_TIME_MS,
    monoWhenAuthWasSentMs: clocks.state.mono,
    bootWhenAuthWasSentMs: clocks.state.boot
  });
  // A source that cannot be read is uncertainty, never an infinite budget:
  // the clock reports itself as unable to vouch for a reading taken now.
  assert.equal(flaky.certain(), false);
  assert.equal(flaky.expired(READY_SERVER_TIME_MS + 1), true);
});

// ============================================================================
// §7.3 per-lease deadline, §7.4 suspend and clock jumps
// ============================================================================

test("RA-3b deadline: an acquire without leaseExpiresAtMs is refused", async () => {
  const fx = makeFixture();
  try {
    const clocks = makeClocks(READY_SERVER_TIME_MS);
    const deadlineClock = createLeaseDeadlineClock({
      wallNow: clocks.clock.now,
      monoNow: () => clocks.state.mono,
      bootNow: () => clocks.state.boot,
      readyServerTimeMs: READY_SERVER_TIME_MS,
      monoWhenAuthWasSentMs: clocks.state.mono,
      bootWhenAuthWasSentMs: clocks.state.boot
    });
    const agent = makeAgent({
      ...fx.options,
      sid: fx.sid,
      nativeId: "h2a-ra3b",
      generation: "gen-1",
      incarnation: "inc-1",
      clock: clocks.clock,
      deadlineClock
    });
    agent.input.onRecord(2, acquireRecord(fx.sid));
    const err = await eventually(
      () => agent.frames.at(-1),
      Boolean,
      "acquire without a deadline is refused"
    );
    assert.equal(err.t, "err");
    assert.equal(err.code, "lease-deadline-missing");
    assert.deepEqual(agent.calls.release, [], "no lease was taken");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-3b deadline: less than MIN_LEASE_MS left is refused as lease-too-short", async () => {
  const fx = makeFixture();
  try {
    const clocks = makeClocks(READY_SERVER_TIME_MS);
    const deadlineClock = createLeaseDeadlineClock({
      wallNow: clocks.clock.now,
      monoNow: () => clocks.state.mono,
      bootNow: () => clocks.state.boot,
      readyServerTimeMs: READY_SERVER_TIME_MS,
      monoWhenAuthWasSentMs: clocks.state.mono,
      bootWhenAuthWasSentMs: clocks.state.boot
    });
    const agent = makeAgent({
      ...fx.options,
      sid: fx.sid,
      nativeId: "h2a-ra3b",
      generation: "gen-1",
      incarnation: "inc-1",
      clock: clocks.clock,
      deadlineClock
    });
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: READY_SERVER_TIME_MS + MIN_LEASE_MS - 1 }));
    const err = await eventually(
      () => agent.frames.at(-1),
      Boolean,
      "a too short lease is refused"
    );
    assert.equal(err.code, "lease-too-short");

    // Exactly MIN_LEASE_MS is still accepted.
    agent.frames.length = 0;
    agent.calls.release.length = 0;
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: READY_SERVER_TIME_MS + MIN_LEASE_MS }));
    // The first acquire never reached the host, so this one takes the lease
    // and the grant is reported on the channel.
    const granted = await eventually(
      () => agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "granted"),
      Boolean,
      "the minimum lease is granted"
    );
    assert.equal(granted.epoch, 1);
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-3b deadline: no PTY write past the deadline, released without the broker", async () => {
  const fx = makeFixture();
  try {
    const clocks = makeClocks(READY_SERVER_TIME_MS);
    const deadlineClock = createLeaseDeadlineClock({
      wallNow: clocks.clock.now,
      monoNow: () => clocks.state.mono,
      bootNow: () => clocks.state.boot,
      readyServerTimeMs: READY_SERVER_TIME_MS,
      monoWhenAuthWasSentMs: clocks.state.mono,
      bootWhenAuthWasSentMs: clocks.state.boot
    });
    const agent = makeAgent({
      ...fx.options,
      sid: fx.sid,
      nativeId: "h2a-ra3b",
      generation: "gen-1",
      incarnation: "inc-1",
      clock: clocks.clock,
      deadlineClock,
      // Deliberately no broker: the deadline is a local decision.
      graceTimeoutMs: 1
    });
    const deadline = READY_SERVER_TIME_MS + 10_000;
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: deadline }));
    await eventually(
      () => agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "granted"),
      Boolean,
      "lease granted"
    );

    // Just before the deadline a write goes through.
    clocks.advance(9_000);
    agent.input.onRecord(2, termIn(fx.sid, 1, "a"));
    await eventually(() => agent.calls.write.length, (n) => n === 1, "a write inside the lease is applied");

    // At the deadline the write is refused and the lease released locally.
    clocks.advance(1_000);
    agent.input.onRecord(2, termIn(fx.sid, 2, "b"));
    const ack = await eventually(
      () => agent.frames.find((f) => f.t === "term.in.ack" && f.inSeq === 2),
      Boolean,
      "the past-deadline write is acknowledged as refused"
    );
    assert.equal(ack.result, "refused");
    assert.equal(ack.reason, "lease-expired");
    assert.equal(agent.calls.write.length, 1, "zero bytes past the deadline");
    await eventually(() => agent.calls.release.length, (n) => n >= 1, "the lease is released at the deadline");
    const state = agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "lease-expired");
    assert.ok(state, "term.ctl.state carries lease-expired");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-3b suspend (M5): a 4 s suspend under the 5 s threshold still cannot escape the deadline", async () => {
  const fx = makeFixture();
  try {
    const clocks = makeClocks(READY_SERVER_TIME_MS);
    const deadlineClock = createLeaseDeadlineClock({
      wallNow: clocks.clock.now,
      monoNow: () => clocks.state.mono,
      bootNow: () => clocks.state.boot,
      readyServerTimeMs: READY_SERVER_TIME_MS,
      monoWhenAuthWasSentMs: clocks.state.mono,
      bootWhenAuthWasSentMs: clocks.state.boot
    });
    const agent = makeAgent({
      ...fx.options,
      sid: fx.sid,
      nativeId: "h2a-ra3b",
      generation: "gen-1",
      incarnation: "inc-1",
      clock: clocks.clock,
      deadlineClock
    });
    // The deadline is 6 s out, but 2 s of it are handed to us by a suspend that
    // the monotonic clock does not see: after 2 s of real time and a 4 s
    // suspend the lease is dead, while monotonic still believes 4 s remain.
    const deadline = READY_SERVER_TIME_MS + 6_000;
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: deadline }));
    await eventually(
      () => agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "granted"),
      Boolean,
      "lease granted"
    );

    clocks.advance(2_000);
    clocks.state.boot += 4_000;
    clocks.state.wall += 4_000;
    assert.ok(
      clocks.state.mono - READY_SERVER_TIME_MS < 6_000,
      "the monotonic clock alone would still allow the write"
    );
    assert.ok(
      clocks.state.boot - READY_SERVER_TIME_MS >= 6_000,
      "the suspend-aware clock has passed the deadline"
    );

    agent.input.onRecord(2, termIn(fx.sid, 1, "late"));
    const ack = await eventually(
      () => agent.frames.find((f) => f.t === "term.in.ack" && f.inSeq === 1),
      Boolean,
      "the post-suspend write is decided"
    );
    assert.equal(ack.result, "refused");
    assert.equal(ack.reason, "lease-expired");
    assert.deepEqual(agent.calls.write, [], "the suspend did not buy a PTY write");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-3b clock jump: a suspend shown by boottime releases every lease", async () => {
  const fx = makeFixture();
  try {
    const clocks = makeClocks(READY_SERVER_TIME_MS);
    const deadlineClock = createLeaseDeadlineClock({
      wallNow: clocks.clock.now,
      monoNow: () => clocks.state.mono,
      bootNow: () => clocks.state.boot,
      readyServerTimeMs: READY_SERVER_TIME_MS,
      monoWhenAuthWasSentMs: clocks.state.mono,
      bootWhenAuthWasSentMs: clocks.state.boot
    });
    const agent = makeAgent({
      ...fx.options,
      sid: fx.sid,
      nativeId: "h2a-ra3b",
      generation: "gen-1",
      incarnation: "inc-1",
      clock: clocks.clock,
      deadlineClock
    });
    agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: READY_SERVER_TIME_MS + 600_000 }));
    await eventually(
      () => agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "granted"),
      Boolean,
      "lease granted"
    );

    // The tick arms its baseline on the first observation, so a steady second
    // passes without a jump.
    agent.input.checkClockContinuity();
    assert.deepEqual(agent.calls.release, [], "a steady clock releases nothing");

    // A wall-clock step is NOT evidence of anything: no deadline is computed on
    // the wall clock, so a one-hour step must not release a lease.
    clocks.state.wall += 3_600_000;
    agent.input.checkClockContinuity();
    assert.deepEqual(agent.calls.release, [], "a wall step alone releases nothing");

    // A suspend is boottime advancing while the monotonic clock does not. No
    // threshold enters this: any difference is the suspend, however small.
    clocks.state.boot += 6_000;
    agent.input.checkClockContinuity();
    assert.ok(agent.calls.release.length >= 1, "every lease is released on a clock jump");
    assert.ok(
      agent.frames.some((f) => f.t === "term.ctl.state" && f.state === "clock-jump"),
      "the reason is reported"
    );
    const released = deadlineClock.releasedOnClockJump();
    assert.equal(released, 1);
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

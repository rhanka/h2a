import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  createLeaseDeadlineClock,
  createTerminalInput,
  nativeCatalogueSid,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §8 "For `term.in`, `term.resize` and `term.stop`,
// additionally require … a valid controller lease", §7 "Timers accelerate
// cleanup when scheduled. The synchronous native check guarantees safety when
// a timer was delayed by suspend or scheduling"), tests RA-R4-07 and RA-R4-15
// (boundary half).
//
// The lease deadline is a bound on the AUTHORITY, not on one operation. A
// stopped controller whose lease has run out must not be able to dispatch the
// one operation that ends a CLI process: the 1 s continuity tick is a cleaner,
// not the guarantee, and a suspend can delay it past the deadline.

const READY = 1_700_000_000_000;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4e-"));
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
  const sid = nativeCatalogueSid("r4e-session");
  writeCatalogueIdsIndex([sid], options);
  return { base, root, env, options, sid };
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
    async write() {},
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
    scope: "acct-r4e",
    clock: options.clock,
    connectControlPort: async () => port,
    env: options.env,
    withShareAllowed: () => ({ allowed: true }),
    deadlineClock: options.deadlineClock,
    runnerAuthority: options.runnerAuthority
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
  return { v: 1, t: "term.ctl", ch: 2, s: 1, sid, generation: "gen-1", incarnation: "inc-1", action: "acquire", ...extra };
}

function resizeRecord(sid, extra = {}) {
  return { v: 1, t: "term.resize", ch: 2, s: 2, sid, generation: "gen-1", incarnation: "inc-1", cols: 80, rows: 24, ...extra };
}

function stopRecord(sid) {
  return {
    v: 1,
    t: "term.stop",
    ch: 2,
    s: 3,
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

// A fixture agent that authorizes: the native authority check is exercised on
// its own in R4-e's unit test, and here it must not mask the deadline guard.
const ALLOW_ALL = () => ({ allowed: true });

function makeSetup(fx, { deadlineAfterMs = 10_000, runnerAuthority = ALLOW_ALL } = {}) {
  const clocks = makeClocks(READY);
  const deadlineClock = createLeaseDeadlineClock({
    wallNow: clocks.clock.now,
    monoNow: () => clocks.state.mono,
    bootNow: () => clocks.state.boot,
    readyServerTimeMs: READY,
    monoWhenAuthWasSentMs: clocks.state.mono,
    bootWhenAuthWasSentMs: clocks.state.boot
  });
  const agent = makeAgent({
    ...fx.options,
    sid: fx.sid,
    nativeId: "h2a-r4e",
    generation: "gen-1",
    incarnation: "inc-1",
    clock: clocks.clock,
    deadlineClock,
    runnerAuthority
  });
  return { clocks, deadlineClock, agent, deadline: READY + deadlineAfterMs };
}

async function grant(agent, fx, deadline) {
  agent.input.onRecord(2, acquireRecord(fx.sid, { leaseExpiresAtMs: deadline }));
  await eventually(
    () => agent.frames.find((f) => f.t === "term.ctl.state" && f.state === "granted"),
    Boolean,
    "lease granted"
  );
}

test("RA-R4-07: term.stop past the lease deadline dispatches nothing", async () => {
  const fx = makeFixture();
  try {
    const { clocks, agent } = makeSetup(fx);
    await grant(agent, fx, READY + 10_000);
    // The lease runs out before the stop arrives: the synchronous check must
    // refuse it, even though the 1 s tick never fired.
    clocks.advance(10_000);
    agent.input.onRecord(2, stopRecord(fx.sid));
    const err = await eventually(
      () => agent.frames.find((f) => f.t === "err"),
      Boolean,
      "a refusal"
    );
    assert.equal(err.code, "lease-expired");
    assert.deepEqual(agent.calls.stop, [], "the CLI was not stopped");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-07: term.stop inside the lease still dispatches", async () => {
  const fx = makeFixture();
  try {
    const { clocks, agent } = makeSetup(fx);
    await grant(agent, fx, READY + 10_000);
    clocks.advance(9_000);
    agent.input.onRecord(2, stopRecord(fx.sid));
    await eventually(() => agent.calls.stop.length, (n) => n === 1, "the CLI is stopped inside the lease");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-07: term.resize past the lease deadline dispatches nothing", async () => {
  const fx = makeFixture();
  try {
    const { clocks, agent } = makeSetup(fx);
    await grant(agent, fx, READY + 10_000);
    clocks.advance(10_000);
    agent.input.onRecord(2, resizeRecord(fx.sid));
    const err = await eventually(
      () => agent.frames.find((f) => f.t === "err"),
      Boolean,
      "a refusal"
    );
    assert.equal(err.code, "lease-expired");
    assert.deepEqual(agent.calls.resize, [], "the PTY was not resized");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("RA-R4-15: a runner-authority denial stops the dispatch, not the lease", async () => {
  const fx = makeFixture();
  try {
    // `acquire` is itself a gated effect (P1-1), so the authority must allow the
    // lease to exist before it withdraws: the question this test asks is what a
    // denial does to an operation, not to the lease that was already granted.
    let deny = false;
    const { agent } = makeSetup(fx, {
      runnerAuthority: () =>
        deny ? { allowed: false, reason: "runner-authority-denied" } : { allowed: true }
    });
    await grant(agent, fx, READY + 600_000);
    deny = true;
    agent.input.onRecord(2, stopRecord(fx.sid));
    const err = await eventually(
      () => agent.frames.find((f) => f.t === "err"),
      Boolean,
      "a refusal"
    );
    assert.equal(err.code, "runner-authority-denied");
    assert.deepEqual(agent.calls.stop, [], "the CLI was not stopped");
    agent.input.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  acquireRunnerLock,
  clearShareOptIn,
  createRemoteUpNativeEffects,
  disableRemoteControlServing,
  nativeCatalogueSid,
  publishQualifiedClockAnchor,
  publishRunnerAuthority,
  runRemoteControlVerb,
  setShareOptIn,
  localBootDeadline,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { readBootMs } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-authority-store";

// REVUE PR #691, P0-1 and P2-2:
//
// "`processTermIn` enchaîne `authorityExpired()`, puis `leaseExpired()`, puis
// `lease.port.write()`. Entre le début de la fonction et l'écriture, aucun appel
// à `askRunnerAuthority`."
//
// So the most frequent native effect of all -- bytes into a shell -- never asked
// the gate. A revoked share, an expired runner authority, a latched runner or a
// stale revision all left a valid local controller lease able to type. `term.in`
// and `term.in.sync` are exercised here through the boundary `up` builds, and
// the assertion is about the PTY: not one byte arrives.

const NOW = 1_700_000_000_000;
const NATIVE_ID = "r4l-session";
const IDS = { brokerGeneration: "11", bootId: "12", trunkId: "13" };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The boot reading this host actually holds. The qualified anchor is projected
 * onto the LIVE boot clock at the effect boundary now (Q4/G9), so a fixture
 * sample taken at an invented uptime would read as an expired anchor instead of
 * the current one it means to describe.
 */
function liveBootMs() {
  const bootMs = readBootMs({});
  assert.ok(bootMs !== null, "publishRunnerAuthority needs CLOCK_BOOTTIME too");
  return bootMs;
}

function fixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4l-"));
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
    H2A_REMOTE_SHARE_MODE: "opt-in",
    H2A_REMOTE_MESH_ID: "r4l-mesh",
    H2A_REMOTE_TENANT_ID: "r4l-tenant",
    H2A_REMOTE_ENDPOINT: "wss://r4l.example/trunk/v1",
    H2A_REMOTE_ENROLMENT_REF: "r4l-enrolment"
  };
  const sid = nativeCatalogueSid(NATIVE_ID);
  writeCatalogueIdsIndex([sid], { root, configDir: configHome, env });
  return { base, root, configHome, env, sid, options: { root, configDir: configHome, env } };
}

/**
 * Give the runner a current authority, a qualified anchor and a shared session.
 *
 * The runner LOCK is claimed first: the gate re-reads the lock owner on every
 * check (BRIEF §3, "a runner crash invalidates its native-host authority"), so
 * an authority whose incarnation owns no slot describes a runner that is
 * already gone and would be refused for a reason this test is not about.
 */
function makeAuthoritative(fx) {
  const claim = acquireRunnerLock({ ...fx.options, waitMs: 0 });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  fx.lock = claim.handle;
  const published = publishRunnerAuthority({
    ...IDS,
    ...fx.options,
    runnerIncarnation: claim.handle.owner.token,
    authorityExpiresAtMs: NOW + 600_000,
    serverNowMs: NOW
  });
  assert.equal(published.state, "valid", JSON.stringify(published));
  const anchorSample = { bootTimeMs: liveBootMs(), utcMs: NOW, utcErrorBoundMs: 5 };
  // REVUE Q4: one atomic record pairing the sample with the deadline it was
  // taken for, the boot bound projected from it, and the identity it belongs to.
  publishQualifiedClockAnchor({
    root: fx.root,
    anchor: {
      sample: anchorSample,
      boundExpiresAtMs: NOW + 600_000,
      bootDeadlineMs: localBootDeadline(anchorSample, NOW + 600_000),
      ...IDS
    },
    replace: true
  });
  const opted = setShareOptIn({
    sid: fx.sid,
    hostGeneration: "gen-1",
    incarnation: "inc-1",
    ...fx.options
  });
  assert.equal(opted.ok, true, JSON.stringify(opted));
}

function makeNativeHost() {
  const calls = { attach: [], write: [], resize: [], stop: [] };
  const state = () => ({
    id: NATIVE_ID,
    generation: "gen-1",
    incarnation: "inc-1",
    status: "running",
    latestSeq: 0,
    exit: null,
    stopSignal: null,
    controlled: true,
    holderKind: "remote",
    controllerEpoch: 1,
    cols: 80,
    rows: 24
  });
  return {
    calls,
    observer: async () => ({
      async attachObserver(id) {
        calls.attach.push(id);
        return { role: "observer", id, generation: "gen-1", incarnation: "inc-1", controllerEpoch: 1 };
      },
      async state() {
        return state();
      },
      async readOutput(_id, afterSeq) {
        await delay(2);
        return { generation: "gen-1", incarnation: "inc-1", chunks: [], gap: null, latestSeq: afterSeq };
      },
      close() {}
    }),
    control: async () => ({
      async acquire(id, controllerId) {
        return {
          granted: true,
          lease: {
            role: "controller",
            id,
            generation: "gen-1",
            incarnation: "inc-1",
            controllerId,
            epoch: 1
          }
        };
      },
      async write(_lease, data) {
        calls.write.push(data);
      },
      async resize() {
        calls.resize.push(1);
      },
      async release() {},
      async state() {
        return state();
      },
      async stopIfIncarnation() {
        calls.stop.push(1);
        return { status: "exited" };
      },
      close() {}
    })
  };
}

/** Run the real `up` verb and return the boundary it built. */
function runUp(fx, host) {
  const built = { effects: null };
  const result = runRemoteControlVerb("up", {
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env,
    confirm: "up",
    isInteractive: true,
    startRunner: () => {
      built.effects = createRemoteUpNativeEffects({
        ...fx.options,
        catalogue: {
          resolveOpen: async () => ({
            ok: true,
            nativeId: NATIVE_ID,
            socketPath: "/sim/native.sock",
            generation: "gen-1",
            incarnation: "inc-1"
          }),
          withShareAllowed: (_sid, enqueue) => {
            enqueue();
            return { allowed: true };
          },
          onUnavailable: () => () => {}
        },
        scope: "acct-r4l",
        bridge: { connectNativeClient: host.observer, readTimeoutMs: 20, pollIntervalMs: 5 },
        input: { connectControlPort: host.control }
      });
      return { ok: true, pid: process.pid };
    }
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.notEqual(built.effects, null, "`up` built the boundary");
  return built.effects;
}

function makeCtx(frames) {
  return {
    linkGeneration: 1,
    ch: 2,
    availableOutput: () => ({ records: 8, bytes: 65_536 }),
    trySendOutput: () => "sent",
    sendControl: (record) => void frames.push(record),
    close: () => {}
  };
}

const ACQUIRE = (fx) => ({
  v: 1,
  t: "term.ctl",
  ch: 2,
  s: 1,
  sid: fx.sid,
  generation: "gen-1",
  incarnation: "inc-1",
  action: "acquire",
  leaseExpiresAtMs: NOW + 600_000
});

const TERM_IN = (fx, seq = 1) => ({
  v: 1,
  t: "term.in",
  ch: 2,
  s: 2,
  sid: fx.sid,
  generation: "gen-1",
  incarnation: "inc-1",
  epoch: 1,
  inSeq: seq,
  ackThrough: seq - 1,
  origin: "user",
  dataB64: Buffer.from("id\r", "utf8").toString("base64")
});

const TERM_IN_SYNC = (fx) => ({
  v: 1,
  t: "term.in.sync",
  ch: 2,
  s: 3,
  sid: fx.sid,
  generation: "gen-1",
  incarnation: "inc-1",
  epoch: 1,
  lastAckedInSeq: 0
});

async function eventually(read, accept, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, label);
    await delay(10);
  }
}

/** Open a channel on the real consumer and take the controller lease. */
async function openAndAcquire(fx, effects, host, frames) {
  effects.terminalConsumer.onOpen(
    { v: 1, t: "term.open", ch: 2, s: 1, sid: fx.sid, mode: "control", afterSeq: null, receivedSegBytes: 0 },
    makeCtx(frames)
  );
  await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
  effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
  return eventually(
    () => frames.find((f) => f.t === "term.ctl.state"),
    (v) => v !== undefined,
    "acquire answered"
  );
}

test("P0-1: a `term.in` asks the gate in the same turn as the PTY write", async () => {
  const fx = fixture();
  try {
    // A current authority, a shared session, a valid controller lease: the ONLY
    // thing missing is the gate's consent, which this test removes by revoking
    // the opt-in after the lease is held.
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openAndAcquire(fx, effects, host, frames);

    // The lease is valid and local; the share is gone on disk. The synchronous
    // gate is the only thing that can catch this, and it must catch it before
    // the write, not at the next timer tick.
    setShareOptInRevoked(fx);

    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "refused", "a revoked share refuses the keystroke");
    assert.deepEqual(host.calls.write, [], "not one byte reached the PTY");
    effects.dispose();
  } finally {
    fx.lock?.release();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("P0-1: a latched runner refuses `term.in` while the lease is still valid", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    const acquired = await openAndAcquire(fx, effects, host, frames);
    assert.equal(acquired.state, "granted", "the lease is held before the latch goes up");

    disableServing(fx);

    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "refused");
    assert.deepEqual(host.calls.write, [], "a latched runner writes nothing");
    effects.dispose();
  } finally {
    fx.lock?.release();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("P0-1: with everything current the same keystroke is applied", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openAndAcquire(fx, effects, host, frames);
    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "applied", `refusal reason: ${ack.reason}`);
    assert.deepEqual(host.calls.write, ["id\r"]);
    effects.dispose();
  } finally {
    fx.lock?.release();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("P2-2: `term.in.sync` cannot replay input once the share is gone", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openAndAcquire(fx, effects, host, frames);
    setShareOptInRevoked(fx);

    effects.terminalConsumer.onRecord(2, TERM_IN_SYNC(fx));
    // A refusal is an `err` on the channel: the peer is told the sync did not
    // happen, so it cannot conclude the prefix was accepted and replay it.
    //
    // REVUE DELTA PR #691 C: the CODE is deliberately not asserted. Which layer
    // answers depends on what this fixture wires -- the stub catalogue allows
    // everything, so the refusal comes from the gate and not from the
    // allowlist -- and pinning the code made the test describe the wiring
    // rather than the guarantee. What must hold whatever the layer: the peer is
    // never told the prefix synced, and the PTY gains nothing.
    await eventually(
      () => frames.find((f) => f.t === "err"),
      (v) => v !== undefined,
      "term.in.sync refused"
    );
    assert.equal(
      frames.some((f) => f.t === "term.in.synced"),
      false,
      "no synced answer: that answer is what tells the peer to replay"
    );
    assert.deepEqual(host.calls.write, [], "no replay reached the PTY");
    effects.dispose();
  } finally {
    fx.lock?.release();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

/** The share is gone on disk; the lease in memory is untouched. */
function setShareOptInRevoked(fx) {
  const cleared = clearShareOptIn(fx.sid, fx.options);
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
}

function disableServing(fx) {
  disableRemoteControlServing(fx.root, NOW);
}

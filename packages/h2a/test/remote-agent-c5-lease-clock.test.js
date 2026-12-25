import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  createRemoteUpNativeEffects,
  createRemoteUpRunner,
  generateNodeKey,
  nativeCatalogueSid,
  readPublishedQualifiedClock,
  readRunnerAuthority,
  setShareOptIn,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// Condition (5), increments H6 (audit gaps G1 and G12, ruling Q4) and H7 (gaps
// G3, G15 and G16, ruling Q6).
//
// H6 — "Bind/rebind `LeaseDeadlineClock` dynamically at each `ready` (drop on
// disconnect/stop) so real `up` judges lease expiry and never rebinds expired
// leases across grace".
//
//   The audit's probe P4 found the clock built ONCE, before the link opened, so
//   there was no authority to read, `undefined` was handed to the PTY boundary,
//   and it stayed `undefined` after `ready`. Lease expiry, the minimum-lease
//   check and the one-second suspend check were all inactive on the production
//   path; the existing "a lease that runs out while held types nothing" test
//   passed only because it published the authority BEFORE building the boundary.
//
// H7 — "on `clock-jump`/`clock-uncertain`: fence + release leases + close the
// old link + `CLOCK_BOOTTIME` hold-off (0 ms on clean peer close, else
// `lastBrokerPongSentBootMs + 47 000 ms`) + fresh handshake".
//
//   The audit's probe P10/G3: detection marked the clock invalid for good and
//   nothing asked the trunk client for a new handshake, so a resumed workstation
//   was permanently unserviceable. G16: a reconnect inside the broker's 45 s
//   pong window triggers durable quarantine, which needs the owner to recover.
//
// Every case here drives a REAL runner: the handshake, the published authority
// record, the qualified anchor, the terminal bridge and the lease port are the
// production wiring. Only the transport (a fake broker peer) and the PTY host
// are doubles, and the clocks are injected so "the machine slept" is a fact the
// test states rather than a sleep of unknown length.

const MESH = "c5-mesh";
const TENANT = "c5-tenant";
const ENDPOINT = "wss://c5.example/trunk/v1";
const NATIVE_ID = "c5-session";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function eventually(read, accept, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
    await delay(10);
  }
}

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5-lease-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const configDir = join(configHome, "sentropic", "h2a");
  for (const dir of [root, configHome, configDir, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1",
    H2A_REMOTE_MESH_ID: MESH,
    H2A_REMOTE_TENANT_ID: TENANT,
    H2A_REMOTE_ENDPOINT: ENDPOINT,
    H2A_REMOTE_ENROLMENT_REF: "c5-enrolment"
  };
  const sid = nativeCatalogueSid(NATIVE_ID);
  writeCatalogueIdsIndex([sid], { root, configDir, env });
  return { base, root, configDir, configHome, env, sid, options: { root, configDir, env } };
}

/**
 * The native PTY host the bridge talks to. A granted lease is remembered so the
 * harness can tell "released" from "never held", and every byte that reaches the
 * PTY is recorded: the assertions are about the PTY, not about a return value.
 */
function makeNativeHost() {
  const calls = { attach: [], write: [], released: [], acquires: [] };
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
        await delay(1);
        return { generation: "gen-1", incarnation: "inc-1", chunks: [], gap: null, latestSeq: afterSeq };
      },
      close() {}
    }),
    control: async () => ({
      async acquire(id, controllerId) {
        calls.acquires.push(id);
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
      async resize() {},
      async release(lease) {
        calls.released.push(lease.id);
      },
      async state() {
        return state();
      },
      async stopIfIncarnation() {
        return { status: "exited" };
      },
      close() {}
    })
  };
}

function alwaysAllowedCatalogue() {
  return {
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
  };
}

/**
 * A REAL `up`: the runner opens the handshake, `ready` publishes the authority
 * record and the qualified anchor, and the boundary is built the way
 * `cli-up-runner` builds it — handed a reader that answers the LIVE runner.
 *
 * Two clocks, both injected and both advanced by the test: the trunk's timers
 * (backoff, ping, hold-off re-checks) and the terminal input's one-second
 * continuity tick.
 */
async function startUp(fx, ready) {
  const contract = createSimulatedTrunkContractProvider();
  const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
  assert.equal(key.state, "present", JSON.stringify(key));
  const peerClock = new FakeClock();
  const trunkClock = new FakeClock();
  const inputClock = new FakeClock();
  const peer = new FakeBinaryTrunkPeer({
    meshId: MESH,
    tenantId: TENANT,
    endpoint: ENDPOINT,
    contract,
    clock: peerClock,
    env: fx.env
  });
  if (ready) peer.setReadyGeneration({ ...ready, authorityExpiresAtMs: peerClock.now() + 5_800 });
  peer.registerEnrolment({
    nodeId: key.nodeId,
    enrolmentRef: "c5-enrolment",
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint
  });
  const host = makeNativeHost();
  const boot = { ms: 1_000_000 };
  const built = { runner: null };
  const effects = createRemoteUpNativeEffects({
    ...fx.options,
    catalogue: alwaysAllowedCatalogue(),
    scope: "acct-c5",
    readBootMs: () => boot.ms,
    readRunnerAuthority: () => built.runner?.effectGate,
    bridge: { connectNativeClient: host.observer, readTimeoutMs: 20, pollIntervalMs: 5 },
    input: { connectControlPort: host.control, clock: inputClock }
  });
  const runner = createRemoteUpRunner({
    ...fx.options,
    connector: peer.createConnector("c5"),
    contract,
    terminalConsumer: effects.terminalConsumer,
    runnerAuthority: effects.runnerAuthority,
    clock: trunkClock,
    readBootMs: () => boot.ms,
    // The qualified sample `ready` publishes. In production this is
    // `chronyc -n tracking`; a host without it has no anchor, and the lease
    // clock honestly refuses to exist — which is the state H6 must replace with
    // a live binding, not with a stale one.
    qualifiedClockSources: {
      bootTimeMs: () => boot.ms,
      utcMs: () => peerClock.now(),
      utcErrorBoundMs: () => 5
    }
  });
  built.runner = runner;
  const started = runner.start();
  assert.equal(started.ok, true, JSON.stringify(started));
  // A fresh `up` starts with zero shared entries: the runner lock claim revokes
  // every opt-in. The effect gate refuses an `acquire` for a session that is not
  // shared, so the opt-in a real `on` would have written goes in AFTER `start`.
  assert.equal(
    setShareOptIn({ sid: fx.sid, hostGeneration: "gen-1", incarnation: "inc-1", configDir: fx.configDir, env: fx.env }).ok,
    true
  );
  return { peer, peerClock, trunkClock, inputClock, host, boot, runner, effects, contract };
}

const ctx = (frames) => ({
  linkGeneration: 1,
  ch: 2,
  availableOutput: () => ({ records: 8, bytes: 65_536 }),
  trySendOutput: () => "sent",
  sendControl: (record) => void frames.push(record),
  close: () => {}
});

const OPEN = (fx) => ({
  v: 1,
  t: "term.open",
  ch: 2,
  s: 1,
  sid: fx.sid,
  mode: "control",
  afterSeq: null,
  receivedSegBytes: 0
});

const ACQUIRE = (fx, leaseExpiresAtMs) => ({
  v: 1,
  t: "term.ctl",
  ch: 2,
  s: 2,
  sid: fx.sid,
  generation: "gen-1",
  incarnation: "inc-1",
  action: "acquire",
  leaseExpiresAtMs
});

const TERM_IN = (fx) => ({
  v: 1,
  t: "term.in",
  ch: 2,
  s: 3,
  sid: fx.sid,
  generation: "gen-1",
  incarnation: "inc-1",
  epoch: 1,
  inSeq: 1,
  ackThrough: 0,
  origin: "user",
  dataB64: Buffer.from("id\r", "utf8").toString("base64")
});

/** Open a channel and take a lease through the boundary, as the broker would. */
async function openAndAcquire(up, fx, leaseMs) {
  const frames = [];
  up.effects.terminalConsumer.onOpen(OPEN(fx), ctx(frames));
  await eventually(() => up.host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
  up.effects.terminalConsumer.onRecord(2, ACQUIRE(fx, up.peerClock.now() + leaseMs));
  const granted = await eventually(
    () => frames.find((f) => f.t === "term.ctl.state" || f.t === "err"),
    (v) => v !== undefined,
    "the lease was answered"
  );
  assert.equal(granted.state, "granted", `the lease was refused: ${JSON.stringify(granted)}`);
  return frames;
}

test("C5-CLK-05: a real `up` judges lease expiry after `ready`", { timeout: 40_000 }, async () => {
  const fx = makeFixture();
  let up;
  try {
    up = await startUp(fx);
    const conn = await eventually(() => up.peer.allConnections()[0], Boolean, "the runner opened one link");
    await eventually(() => conn.phase, (p) => p === "ready", "the runner reached ready");

    // The clock the boundary judges leases with exists only because `ready`
    // published an authority record and a qualified anchor. Before H6 it was
    // built before the link and stayed `undefined` for the life of the process.
    const clock = up.effects.deadlineClock;
    assert.notEqual(clock, undefined, "a real `up` binds the lease clock at `ready`");
    assert.equal(clock.certain(), true, "the bound clock can vouch for its readings");

    const frames = await openAndAcquire(up, fx, 60_000);
    assert.equal(up.effects.heldLeaseCount(), 1, "the lease is held");

    // The machine sleeps past the lease deadline. The monotonic clock stops,
    // `CLOCK_BOOTTIME` keeps counting, and the deadline is judged on it.
    up.boot.ms += 120_000;
    up.effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in was answered"
    );
    assert.equal(ack.result, "refused", "an expired lease does not type");
    assert.equal(ack.reason, "lease-expired", "the lease deadline is what refused it");
    assert.deepEqual(up.host.calls.write, [], "not one byte reached the PTY");
  } finally {
    up?.runner.stop("test-done");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-EXP-05: a lease past its deadline is not rebound after a reconnect", { timeout: 40_000 }, async () => {
  const fx = makeFixture();
  let up;
  try {
    up = await startUp(fx);
    const first = await eventually(() => up.peer.allConnections()[0], Boolean, "the runner opened one link");
    await eventually(() => first.phase, (p) => p === "ready", "the runner reached ready");
    const firstClock = up.effects.deadlineClock;
    assert.notEqual(firstClock, undefined, "the first `ready` bound a clock");
    await openAndAcquire(up, fx, 20_000);
    const leaseDeadlineMs = up.peerClock.now() + 20_000;

    // The broker closes cleanly, so its link is already gone and there is no
    // hold-off. The lease outlives the link by its 30 s grace, and its deadline
    // passes during the gap: the machine sleeps 60 s while the BROKER's clock
    // keeps counting, so the absolute deadline is 40 s behind by the time the
    // fresh handshake completes.
    up.peer.dropConnection(first, "ws-close-1000");
    assert.equal(up.effects.deadlineClock, undefined, "a dropped link leaves no clock to judge with");
    up.boot.ms += 60_000;
    up.peerClock.advance(60_000);

    up.trunkClock.advance(120_000);
    const second = await eventually(
      () => up.peer.allConnections().find((c) => c !== first && c.phase === "ready"),
      Boolean,
      "the runner re-handshook"
    );
    assert.notEqual(second, first);
    const rebound = up.effects.deadlineClock;
    assert.notEqual(rebound, undefined, "the fresh `ready` bound a fresh clock");
    assert.notEqual(rebound, firstClock, "a reconnect never keeps the clock it judged the old leases with");

    // The one-second continuity tick is what re-judges what is still held. A
    // lease the new clock already shows as spent is closed, never revived: the
    // broker dropped it with the link, and grace is not an extension.
    up.inputClock.advance(1_000);
    assert.equal(up.effects.heldLeaseCount(), 0, "the expired lease was closed on rebind, not revived");
    assert.equal(rebound.expired(leaseDeadlineMs), true, "the deadline it passed is spent");
  } finally {
    up?.runner.stop("test-done");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-HB-01: resume forces a new handshake before any effect", { timeout: 40_000 }, async () => {
  const fx = makeFixture();
  let up;
  try {
    up = await startUp(fx);
    const first = await eventually(() => up.peer.allConnections()[0], Boolean, "the runner opened one link");
    await eventually(() => first.phase, (p) => p === "ready", "the runner reached ready");
    assert.equal(up.peer.attemptsFor("c5"), 1);
    await openAndAcquire(up, fx, 600_000);

    // Baseline the continuity check, then sleep past the guard.
    up.inputClock.advance(1_000);
    assert.equal(up.effects.heldLeaseCount(), 1, "the lease survived a steady tick");
    up.boot.ms += 60_000;
    up.inputClock.advance(1_000);

    // Detection is not the deliverable: recovery is. The lease is released, the
    // durable authority is fenced, and the old link is closed -- so between the
    // discontinuity and the next `ready` there is nothing that can authorize an
    // effect.
    await eventually(() => up.peer.liveLinkCount(), (n) => n === 0, "the old link was closed");
    assert.equal(up.effects.heldLeaseCount(), 0, "a resume releases every lease");
    assert.equal(up.effects.deadlineClock, undefined, "no clock survives the fence");
    const fenced = readRunnerAuthority(fx.options);
    assert.notEqual(fenced.state, "valid", `the durable authority was fenced: ${JSON.stringify(fenced)}`);
    assert.equal(up.peer.attemptsFor("c5"), 1, "the client did not dial inside the hold-off");

    // The suspend lasted longer than the broker's pong window, so the hold-off
    // has already passed and the fresh handshake goes out on the next tick.
    up.trunkClock.advance(120_000);
    const second = await eventually(
      () => up.peer.allConnections().find((c) => c !== first && c.phase === "ready"),
      Boolean,
      "a fresh handshake completed after the resume"
    );
    assert.notEqual(second, first);
    const fresh = up.effects.deadlineClock;
    assert.notEqual(fresh, undefined, "the fresh `ready` bound a fresh clock");
    assert.equal(fresh.certain(), true);
  } finally {
    up?.runner.stop("test-done");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-HB-01b: a buffered renewal cannot hide a 100 ms suspend", { timeout: 40_000 }, async (t) => {
  const fx = makeFixture();
  const ids = { brokerGeneration: "7", bootId: "boot-a", stateGeneration: "9", trunkId: "link-a" };
  let up;
  try {
    up = await startUp(fx, ids);
    const first = await eventually(() => up.peer.allConnections()[0], Boolean, "first link");
    await eventually(() => first.phase, (p) => p === "ready", "ready");
    t.mock.method(performance, "now", () => up.inputClock.now());
    await openAndAcquire(up, fx, 60_000);
    const clock = up.effects.deadlineClock;

    // The renewal arrives just before each even tick. The first interval is
    // healthy, the second includes a short sleep while monotonic time stops.
    for (const sleepMs of [0, 100]) {
      up.boot.ms += 1_000;
      up.inputClock.advance(1_000);
      up.boot.ms += 1_000 + sleepMs;
      up.peerClock.advance(2_000 + sleepMs);
      up.trunkClock.advance(2_000);
      const authorityExpiresAtMs = up.peerClock.now() + 5_800;
      up.peer.sendRecord(first, { t: "authority.renew", ch: 0, ...ids, authorityExpiresAtMs });
      await eventually(
        () => readRunnerAuthority(fx.options).record?.authorityExpiresAtMs,
        (deadline) => deadline === authorityExpiresAtMs,
        "the renewed authority was published before the continuity tick"
      );
      assert.equal(readPublishedQualifiedClock(fx.options).anchor.sample.bootTimeMs, up.boot.ms);
      up.inputClock.advance(1_000);
      if (!sleepMs) assert.equal(up.effects.heldLeaseCount(), 1, "a steady renewal keeps the lease");
    }

    assert.equal(up.effects.heldLeaseCount(), 0, "the renewal did not erase the pre-sleep baseline");
    assert.deepEqual(up.host.calls.released, [NATIVE_ID]);
    assert.equal(clock.releasedOnClockJump(), 1);
    assert.equal(readRunnerAuthority(fx.options).state, "invalid");
    assert.equal(readPublishedQualifiedClock(fx.options).state, "absent");
    assert.ok(first.decodedClientRecords.some((r) => r.t === "bye" && r.ch === 0));
    assert.equal(first.closed, true);
    // The site answered the `bye` with a clean close, so it holds nothing: the
    // link may return, but the old lease and the old link do not.
    up.trunkClock.advance(60_000);
    assert.equal(up.peer.attemptsFor("c5"), 2, "a confirmed close needs no hold-off");
    assert.equal(first.closed, true);
    assert.equal(up.effects.heldLeaseCount(), 0, "reconnecting does not give the lease back");
    assert.deepEqual(up.host.calls.released, [NATIVE_ID]);
  } finally {
    up?.runner.stop("test-done");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-HB-02: a reconnect after an unclean loss waits out the broker's pong window", { timeout: 40_000 }, async () => {
  const fx = makeFixture();
  let up;
  try {
    up = await startUp(fx);
    const first = await eventually(() => up.peer.allConnections()[0], Boolean, "the runner opened one link");
    await eventually(() => first.phase, (p) => p === "ready", "the runner reached ready");
    assert.equal(up.peer.attemptsFor("c5"), 1);

    // A silent network loss: `transport-closed` is the reason the connector
    // reports when the socket dies without a close frame, so the broker may still
    // hold this link until its 45 s pong timeout. Dialling now is what gets the
    // workstation durably quarantined (G16).
    up.peer.dropConnection(first, "transport-closed");
    const sleepMs = 5_000;
    up.boot.ms += sleepMs;
    up.trunkClock.advance(120_000);
    assert.equal(
      up.peer.attemptsFor("c5"),
      1,
      "no second authenticated link while the broker can still hold the first"
    );

    // Past `lastBrokerPongSentBootMs + 47 000`, the broker has dropped the old
    // link on its own, so the fresh handshake is safe.
    up.boot.ms += 47_000;
    up.trunkClock.advance(5_000);
    await eventually(() => up.peer.attemptsFor("c5"), (n) => n === 2, "the client dialled once the window closed");
  } finally {
    up?.runner.stop("test-done");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-HB-02g: error before close 1006 waits 47 boot seconds from the last pong", async () => {
  const fx = makeFixture();
  let up;
  try {
    up = await startUp(fx);
    const first = await eventually(() => up.peer.allConnections()[0], Boolean, "first link");
    await eventually(() => first.phase, (p) => p === "ready", "ready");
    up.boot.ms += 15_000;
    up.peer.sendPing(first);
    assert.ok(first.decodedClientRecords.some((r) => r.t === "pong"));
    up.peer.deliverErrorAndClose(first, "ws-close-1006");

    // Timer time alone cannot prove that the broker's pong window elapsed.
    up.boot.ms += 46_999;
    up.trunkClock.advance(60_000);
    assert.equal(up.peer.attemptsFor("c5"), 1, "transport-error is not a peer acknowledgement");
    up.boot.ms += 1;
    up.trunkClock.advance(1_000);
    assert.equal(up.peer.attemptsFor("c5"), 2, "dial once the boot deadline is reached");
  } finally {
    up?.runner.stop("test-done");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("C5-HB-02: a clean peer close reconnects with no hold-off", { timeout: 40_000 }, async () => {
  const fx = makeFixture();
  let up;
  try {
    up = await startUp(fx);
    const first = await eventually(() => up.peer.allConnections()[0], Boolean, "the runner opened one link");
    await eventually(() => first.phase, (p) => p === "ready", "the runner reached ready");
    // 1008 is the broker's terminal refusal code; it has already removed the
    // link, so waiting 47 s would only delay a legitimate reconnect.
    up.peer.dropConnection(first, "ws-close-1008");
    up.trunkClock.advance(120_000);
    await eventually(() => up.peer.attemptsFor("c5"), (n) => n === 2, "a clean peer close reconnects at once");
  } finally {
    up?.runner.stop("test-done");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

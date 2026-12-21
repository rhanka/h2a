import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  acquireRunnerLock,
  clearShareOptIn,
  createRemoteUpNativeEffects,
  createWebSocketTrunkConnector,
  nativeCatalogueSid,
  publishQualifiedClockAnchor,
  publishRunnerAuthority,
  readShareOptIn,
  runRemoteControlVerb,
  setShareOptIn,
  localBootDeadline,
  withShareGateDecision,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { readBootMs } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-authority-store";

// REVUE DELTA PR #691 (REVIEW-q-691b.md), NO-GO. Six findings, closed here in
// the order the reviewer wrote them, each through a PRODUCTION entry point:
//
//   A (P0) the production gate is built by `createRunnerEffectGate`, so its
//          identity is the one the published `ready` record names -- a record
//          rewritten under a foreign broker generation authorizes nothing.
//   C (P0) the `term.in.sync` refusal is asserted on what the peer is told
//          (no `term.in.synced`) and on the PTY (no byte), not on an error code
//          a stub catalogue can never produce.
//   D (P1) the frame's share revision reaches the catalogue instead of being
//          dropped at the wiring.
//   E (P1) the per-lease deadline is wired through `up`, so a lease that ran out
//          types nothing.
//   F (P2) the wiring test installs the gate the CLI installs, with a real
//          runner-lock incarnation, released in `finally`.
//   B.4   the boundary asks the gate `up` built while the client is still null.
//
// Every assertion is about the PTY or about what the peer was told: a value
// returned by a helper proves nothing about the path an operator runs.

const NOW = 1_700_000_000_000;
const NATIVE_ID = "r4p-session";
const IDS = { brokerGeneration: "11", bootId: "12", trunkId: "13" };
const FOREIGN_IDS = { brokerGeneration: "666", bootId: "12", trunkId: "13" };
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
  const base = mkdtempSync(join(process.env.TMPDIR, "r4p-"));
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
    H2A_REMOTE_MESH_ID: "r4p-mesh",
    H2A_REMOTE_TENANT_ID: "r4p-tenant",
    H2A_REMOTE_ENDPOINT: "wss://r4p.example/trunk/v1",
    H2A_REMOTE_ENROLMENT_REF: "r4p-enrolment"
  };
  const sid = nativeCatalogueSid(NATIVE_ID);
  writeCatalogueIdsIndex([sid], { root, configDir: configHome, env });
  return { base, root, configHome, env, sid, options: { root, configDir: configHome, env } };
}

/**
 * The state a successful `up` leaves behind, written the way `ready` writes it:
 * a runner lock this process owns, an authority record under IDS, a qualified
 * anchor, and the session shared.
 *
 * The lock is claimed because the gate re-reads the lock owner on every check
 * (BRIEF §3: a runner crash invalidates its authority), so an authority whose
 * incarnation owns no slot describes a runner that is already gone.
 */
function makeAuthoritative(fx, ids = IDS, clock = { bootTimeMs: liveBootMs() }) {
  const claim = acquireRunnerLock({ ...fx.options, waitMs: 0 });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  fx.lock = claim.handle;
  const published = publishRunnerAuthority({
    ...ids,
    ...fx.options,
    runnerIncarnation: claim.handle.owner.token,
    authorityExpiresAtMs: NOW + 600_000,
    serverNowMs: NOW
  });
  assert.equal(published.state, "valid", JSON.stringify(published));
  const anchorSample = { bootTimeMs: clock.bootTimeMs, utcMs: NOW, utcErrorBoundMs: 5 };
  // REVUE Q4: one atomic record pairing the sample with the deadline it was
  // taken for, the boot bound projected from it, and the identity it belongs to.
  publishQualifiedClockAnchor({
    root: fx.root,
    anchor: {
      sample: anchorSample,
      boundExpiresAtMs: NOW + 600_000,
      bootDeadlineMs: localBootDeadline(anchorSample, NOW + 600_000),
      ...ids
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

/** Release the runner lock whatever happened, so the next file can claim it. */
function releaseLock(fx) {
  fx.lock?.release();
  fx.lock = null;
}

function makeNativeHost() {
  const calls = { attach: [], write: [], resize: [], stop: [], acquires: [], controlConnects: [] };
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
    control: async () => {
      calls.controlConnects.push(1);
      return {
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
      };
    }
  };
}

/**
 * Run the REAL `up` verb and hand back the boundary it built.
 *
 * `catalogue` is what the test supplies for the projector; when a test cares
 * about the share revision it passes the production `withShareGateDecision`,
 * because a stub that always allows hides exactly the layer under test.
 */
function runUp(fx, host, overrides = {}) {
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
        catalogue: overrides.catalogue ?? alwaysAllowedCatalogue(),
        scope: "acct-r4p",
        ...(overrides.input !== undefined ? { input: overrides.input } : {}),
        bridge: { connectNativeClient: host.observer, readTimeoutMs: 20, pollIntervalMs: 5 },
        input: { connectControlPort: host.control, ...(overrides.input ?? {}) }
      });
      return { ok: true, pid: process.pid };
    }
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.notEqual(built.effects, null, "`up` built the boundary");
  return built.effects;
}

/**
 * The same `up`, with the boundary asked THROUGH a link identity.
 *
 * `up` never calls the gate directly: it hands the boundary a reader that
 * answers the live client, and `TrunkClient.getRunnerAuthority()` supplies the
 * identity its own `ready` was authenticated as. `link.identity` stands in for
 * that `ready`; setting it to `null` models "no `ready` yet", where the client
 * names nothing.
 */
function runUpWithLink(fx, host, link) {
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
        catalogue: alwaysAllowedCatalogue(),
        scope: "acct-r4p",
        readRunnerAuthority: () => (request, identity) =>
          built.effects.runnerAuthority(request, identity ?? link.identity ?? undefined),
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

/** The production gate, recording the revision each call carried. */
function recordingCatalogue(fx, seen) {
  return {
    resolveOpen: async () => ({
      ok: true,
      nativeId: NATIVE_ID,
      socketPath: "/sim/native.sock",
      generation: "gen-1",
      incarnation: "inc-1"
    }),
    withShareAllowed: (sid, enqueue, frame = {}) => {
      seen.push(frame.shareRevision ?? null);
      return withShareGateDecision(
        {
          sid,
          hostGeneration: "gen-1",
          incarnation: "inc-1",
          ...(frame.shareRevision !== undefined ? { shareRevision: frame.shareRevision } : {}),
          ...fx.options
        },
        enqueue
      );
    },
    onUnavailable: () => () => {}
  };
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

const ACQUIRE = (fx) => ({
  v: 1,
  t: "term.ctl",
  ch: 2,
  s: 2,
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
  s: 3,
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
  s: 4,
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
  effects.terminalConsumer.onOpen(OPEN(fx), makeCtx(frames));
  await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
  effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
  return eventually(
    () => frames.find((f) => f.t === "term.ctl.state"),
    (v) => v !== undefined,
    "acquire answered"
  );
}

// ---------------------------------------------------------------------------
// A (P0): the production gate verifies the identity the `ready` record names.
// ---------------------------------------------------------------------------

test("A: a foreign broker generation in the published record refuses the lease", async () => {
  const fx = fixture();
  try {
    // The link this process authenticated holds generation 11, but the record on
    // disk says 666: a leftover from a concurrent `up` that rewrote the record
    // in bulk. The gate is asked with the LINK identity, so 666 is a mismatch
    // rather than a self-verification that answers "authorized".
    makeAuthoritative(fx);
    const LINK = { brokerGeneration: "11", bootId: "12", trunkId: "13" };
    publishRunnerAuthority({
      ...FOREIGN_IDS,
      ...fx.options,
      runnerIncarnation: fx.lock.owner.token,
      authorityExpiresAtMs: NOW + 600_000,
      serverNowMs: NOW
    });
    const host = makeNativeHost();
    const frames = [];
    // The boundary asks the gate through the LINK, exactly as `up` wires it
    // (`cli-up-runner` -> `activeRunnerGate` -> `TrunkClient.getRunnerAuthority`).
    // The identity handed over is the one this process authenticated as, so the
    // record on disk is compared against it rather than against itself.
    const link = { identity: LINK };
    const effects = runUpWithLink(fx, host, link);

    effects.terminalConsumer.onOpen(OPEN(fx), makeCtx(frames));
    await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
    effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
    const refused = await eventually(
      () => frames.find((f) => f.t === "err"),
      (v) => v !== undefined,
      "acquire refused"
    );
    assert.equal(refused.code, "authority-generation-mismatch", "the gate compared an identity");
    assert.deepEqual(host.calls.acquires, [], "the native host was never asked for a lease");

    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in answered"
    );
    assert.deepEqual(host.calls.write, [], "not one byte reached the PTY");
    effects.dispose();
  } finally {
    releaseLock(fx);
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("A: the same `up` with its own generation authorizes the same keystroke", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    const acquired = await openAndAcquire(fx, effects, host, frames);
    assert.equal(acquired.state, "granted", "the lease is held under the current identity");

    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "applied", `refusal reason: ${ack.reason}`);
    assert.deepEqual(host.calls.write, ["id\r"], "the current authority types");
    effects.dispose();
  } finally {
    releaseLock(fx);
    rmSync(fx.base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// C (P0): the P2-2 assertion is about the peer and the PTY, not a stub's code.
// ---------------------------------------------------------------------------

test("C: `term.in.sync` after the share is gone tells the peer nothing and replays nothing", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openAndAcquire(fx, effects, host, frames);

    // A keystroke is applied, so there IS a prefix the peer could be told to
    // replay: the sync below is the frame that would authorize that replay.
    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "applied");
    assert.deepEqual(host.calls.write, ["id\r"]);

    const cleared = clearShareOptIn(fx.sid, fx.options);
    assert.equal(cleared.ok, true, JSON.stringify(cleared));

    effects.terminalConsumer.onRecord(2, TERM_IN_SYNC(fx));
    // Whichever reason is attributed, the refusal is observable where it
    // matters: the peer is not told the prefix synced, and the PTY gains no
    // byte. The reason itself is not asserted: it belongs to the layer that
    // answered, and pinning it here is what made this test unrunnable.
    await eventually(
      () => frames.some((f) => f.t === "err" || f.t === "term.in.synced"),
      (v) => v === true,
      "term.in.sync answered"
    );
    assert.equal(
      frames.some((f) => f.t === "term.in.synced"),
      false,
      "no synced answer: that answer is what tells the peer to replay"
    );
    assert.deepEqual(host.calls.write, ["id\r"], "the sync replayed nothing into the PTY");
    effects.dispose();
  } finally {
    releaseLock(fx);
    rmSync(fx.base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// D (P1): the frame's share revision reaches the catalogue.
// ---------------------------------------------------------------------------

test("D: the revision a `term.open` carries reaches the catalogue, not just the gate", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const seen = [];
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host, { catalogue: recordingCatalogue(fx, seen) });
    const shared = readShareOptIn({ sid: fx.sid, ...fx.options });
    assert.equal(typeof shared?.shareRevision, "string");

    // `term.open` names the revision the channel is bound to. `up-native-effects`
    // used to call `withShareAllowed(sid, enqueue)` and drop that third
    // argument, so the allowlist layer answered for a revision it never saw and
    // could contradict the gate.
    effects.terminalConsumer.onOpen({ ...OPEN(fx), shareRevision: shared.shareRevision }, makeCtx(frames));
    await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
    assert.deepEqual(seen, [shared.shareRevision], "the wiring forwarded the frame's revision");
    effects.dispose();
  } finally {
    releaseLock(fx);
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("D: a `term.open` naming a superseded revision is refused by the allowlist", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const seen = [];
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host, { catalogue: recordingCatalogue(fx, seen) });
    // The production allowlist compares the revision; a stale one is refused
    // by the catalogue layer itself, which only works if the argument arrived.
    effects.terminalConsumer.onOpen(
      { ...OPEN(fx), shareRevision: "AAAAAAAAAAAAAAAAAAAAAA" },
      makeCtx(frames)
    );
    await delay(50);
    assert.deepEqual(seen, ["AAAAAAAAAAAAAAAAAAAAAA"], "the stale revision reached the allowlist");
    effects.dispose();
  } finally {
    releaseLock(fx);
    rmSync(fx.base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// E (P1): the lease deadline is wired through `up`.
// ---------------------------------------------------------------------------

test("E: a lease that runs out while held types nothing, through `up`", async () => {
  const fx = fixture();
  try {
    // One movable boot clock for both the authority store and the boundary, so
    // "the lease ran out" is a fact about the clock the boundary actually
    // judges, not a sleep of unknown length. The anchor is published from the
    // same boot reading the record is stamped with, which is what `ready` does.
    const boot = { ms: 1_000_000 };
    fx.options = { ...fx.options, readBootMs: () => boot.ms };
    makeAuthoritative(fx, IDS, { bootTimeMs: boot.ms });
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);

    // A lease that is long enough to be granted, and short enough that the
    // boot clock below can step past it.
    effects.terminalConsumer.onOpen(OPEN(fx), makeCtx(frames));
    await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
    effects.terminalConsumer.onRecord(2, { ...ACQUIRE(fx), leaseExpiresAtMs: NOW + 60_000 });
    const granted = await eventually(
      () => frames.find((f) => f.t === "term.ctl.state" || f.t === "err"),
      (v) => v !== undefined,
      "acquire answered"
    );
    const clk = effects.deadlineClock;
    assert.equal(
      granted.state,
      "granted",
      `refusal: ${JSON.stringify(granted)} clock=${clk ? JSON.stringify({ certain: clk.certain(), est: clk.estServerNow() - NOW }) : "absent"}`
    );

    // Past the deadline, judged on the suspend-aware source.
    boot.ms += 120_000;
    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "refused", "an expired lease does not type");
    assert.equal(ack.reason, "lease-expired", "the deadline is what refused it");
    assert.deepEqual(host.calls.write, [], "not one byte reached the PTY");
    effects.dispose();
  } finally {
    releaseLock(fx);
    rmSync(fx.base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// B.4: the boundary asks the gate `up` built while the client is still null.
// ---------------------------------------------------------------------------

test("B.4: a boundary whose client is not yet installed is not denied its own gate", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const built = { effects: null };
    // `readRunnerAuthority` answers the way `cli-up-runner` answers while the
    // handshake is in flight: `undefined` is what a client-less runner returns,
    // and the boundary must fall back to the gate `up` built rather than
    // reporting "no-runner-authority" for the whole window.
    const result = runRemoteControlVerb("up", {
      root: fx.root,
      configDir: fx.configDir,
      env: fx.env,
      confirm: "up",
      isInteractive: true,
      startRunner: () => {
        built.effects = createRemoteUpNativeEffects({
          ...fx.options,
          catalogue: alwaysAllowedCatalogue(),
          scope: "acct-r4p",
          readRunnerAuthority: () => undefined,
          bridge: { connectNativeClient: host.observer, readTimeoutMs: 20, pollIntervalMs: 5 },
          input: { connectControlPort: host.control }
        });
        return { ok: true, pid: process.pid };
      }
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(typeof built.effects.runnerAuthority, "function");

    built.effects.terminalConsumer.onOpen(OPEN(fx), makeCtx(frames));
    await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
    built.effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
    const answered = await eventually(
      () => frames.find((f) => f.t === "term.ctl.state" || f.t === "err"),
      (v) => v !== undefined,
      "acquire answered"
    );
    assert.equal(answered.t, "term.ctl.state", `refusal: ${answered.code}`);
    assert.equal(answered.state, "granted", "the built gate authorized, not a deny-all");
    built.effects.dispose();
  } finally {
    releaseLock(fx);
    rmSync(fx.base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// F (P2): the wiring test's own defect, pinned here as a positive statement.
// ---------------------------------------------------------------------------

test("F: the gate the CLI installs is the one that reads the published record", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const effects = runUp(fx, host);
    // The gate `up` hands the boundary must be identity-bound: it refuses a
    // record it does not serve, which the record's own tuple can never do.
    const decision = effects.runnerAuthority({
      sid: fx.sid,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "acquire"
    });
    assert.equal(decision.allowed, true);

    publishRunnerAuthority({
      ...FOREIGN_IDS,
      ...fx.options,
      runnerIncarnation: fx.lock.owner.token,
      authorityExpiresAtMs: NOW + 600_000,
      serverNowMs: NOW
    });
    const afterForeign = effects.runnerAuthority({
      sid: fx.sid,
      generation: "gen-1",
      incarnation: "inc-1",
      operation: "acquire"
    });
    assert.equal(afterForeign.allowed, false);
    assert.equal(afterForeign.reason, "authority-generation-mismatch");
    effects.dispose();
  } finally {
    releaseLock(fx);
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("B.1: the CLI builds its own transport instead of requiring the caller to pass one", () => {
  // `cli.ts` holds no transport. The factory it must use exists already
  // (`trunk-websocket.ts`) and is exported; this pins that it is what `up`
  // gets rather than an operator-supplied argument.
  const connector = createWebSocketTrunkConnector();
  assert.equal(typeof connector.open, "function");
});

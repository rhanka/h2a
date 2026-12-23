import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  acquireRunnerLock,
  createRemoteUpNativeEffects,
  nativeCatalogueSid,
  publishQualifiedClockAnchor,
  publishRunnerAuthority,
  readShareOptIn,
  runRemoteControlVerb,
  setShareOptIn,
  localBootDeadline,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { withShareGateDecision } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { readBootMs } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-authority-store";

// REVUE PR #691, P1-2:
//
//   "`withShareGateDecision` n'applique `stale-share-revision` que si
//   `input.shareRevision` est défini. Or aucun appel de
//   `catalogue.withShareAllowed(...)` ni de `terminal-input` ne passe de
//   révision [...]. Un `off` suivi d'un `on` frappe une nouvelle révision ; les
//   canaux et leases existants restent acceptés parce que le `sid` et
//   l'incarnation n'ont pas changé et que personne ne présente l'ancienne
//   révision pour qu'elle soit comparée."
//
// So the guarantee lived in the store, never on the `term.*` path. The scenario
// below is exactly the one the reviewer names: the share is revoked and
// re-granted, which mints a NEW revision while the `(sid, generation,
// incarnation)` triple stays identical. The channel opened under the old
// revision must be refused IMMEDIATELY -- not at the next share poll
// (`TERMINAL_BRIDGE_SHARE_CHECK_INTERVAL_MS`) -- and a `term.in` on it must
// reach no PTY.

const NOW = 1_700_000_000_000;
const NATIVE_ID = "r4n-session";
const IDS = { brokerGeneration: "21", bootId: "22", trunkId: "23" };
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
  const base = mkdtempSync(join(process.env.TMPDIR, "r4n-"));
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
    H2A_REMOTE_MESH_ID: "r4n-mesh",
    H2A_REMOTE_TENANT_ID: "r4n-tenant",
    H2A_REMOTE_ENDPOINT: "wss://r4n.example/trunk/v1",
    H2A_REMOTE_ENROLMENT_REF: "r4n-enrolment"
  };
  const sid = nativeCatalogueSid(NATIVE_ID);
  writeCatalogueIdsIndex([sid], { root, configDir: configHome, env });
  return { base, root, configDir: configHome, env, sid, options: { root, configDir: configHome, env } };
}

function makeAuthoritative(fx) {
  const claim = acquireRunnerLock({ ...fx.options, waitMs: 0 });
  assert.equal(claim.ok, true, JSON.stringify(claim));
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
  return opted.entry.shareRevision;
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

/**
 * Run the REAL `up` verb and hand back the boundary it built.
 *
 * The catalogue is the production `withShareGateDecision`, not a stub: the
 * whole point of P1-2 is that the revision must reach that function from a
 * `term.*` frame, and a stubbed allowlist would hide exactly the gap.
 */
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
          withShareAllowed: (sid, enqueue, frame = {}) =>
            withShareGateDecision(
              {
                sid,
                hostGeneration: "gen-1",
                incarnation: "inc-1",
                ...(frame.shareRevision !== undefined ? { shareRevision: frame.shareRevision } : {}),
                ...fx.options
              },
              enqueue
            ),
          onUnavailable: () => () => {}
        },
        scope: "acct-r4n",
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

const OPEN = (fx, shareRevision) => ({
  v: 1,
  t: "term.open",
  ch: 2,
  s: 1,
  sid: fx.sid,
  mode: "control",
  afterSeq: null,
  receivedSegBytes: 0,
  ...(shareRevision !== undefined ? { shareRevision } : {})
});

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

const TERM_RESIZE = (fx) => ({
  v: 1,
  t: "term.resize",
  ch: 2,
  s: 3,
  sid: fx.sid,
  cols: 100,
  rows: 40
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

/**
 * Take the lease while BOTH sides still agree on the revision: the channel
 * names it on `term.open` and the frames that follow carry it too.
 */
async function openAndAcquire(fx, effects, host, frames, revision) {
  effects.terminalConsumer.onOpen(OPEN(fx, revision), makeCtx(frames));
  await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
  effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
  const granted = await eventually(
    () => frames.find((f) => f.t === "term.ctl.state"),
    (v) => v !== undefined,
    "acquire answered"
  );
  assert.equal(granted.state, "granted", `the lease is held under its own revision: ${granted.reason ?? ""}`);
  return granted;
}

/** `off` then `on`: the triple is unchanged, the revision is not. */
function bumpRevision(fx, first) {
  const regranted = setShareOptIn({
    sid: fx.sid,
    hostGeneration: "gen-1",
    incarnation: "inc-1",
    ...fx.options
  });
  assert.equal(regranted.ok, true, JSON.stringify(regranted));
  assert.notEqual(
    regranted.entry.shareRevision,
    first,
    "an explicit opt-in mints a new share revision"
  );
  assert.equal(readShareOptIn({ sid: fx.sid, ...fx.options })?.shareRevision, regranted.entry.shareRevision);
  return regranted.entry.shareRevision;
}

test("P1-2: a channel opened under a superseded revision is refused at once", async () => {
  const fx = fixture();
  try {
    const opened = makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openAndAcquire(fx, effects, host, frames, opened);
    // Snapshot the frames so the assertion below is about what the REVOCATION
    // produces, not about the `term.opened` of the open itself.
    const before = frames.length;
    bumpRevision(fx, opened);

    // No timer has fired and the poll interval has not elapsed: the channel is
    // refused because the frame it is served under names a revision that no
    // longer exists, and the channel remembers it from `term.open`.
    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const after = await eventually(
      () => frames.slice(before),
      (slice) => slice.some((f) => f.t === "term.in.ack" || f.t === "err" || f.t === "term.close"),
      "the superseded channel answered"
    );
    const refusal = after.find((f) => f.t === "term.in.ack" || f.t === "err");
    assert.ok(refusal !== undefined, `no answer: ${JSON.stringify(after)}`);
    if (refusal.t === "term.in.ack") {
      assert.equal(refusal.result, "refused", "the keystroke is refused");
      assert.equal(refusal.reason, "stale-share-revision", `reason: ${refusal.reason}`);
    } else {
      assert.equal(refusal.code, "stale-share-revision", `code: ${refusal.code}`);
    }
    assert.deepEqual(host.calls.write, [], "not one byte reached a channel of the old revision");
    effects.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("P1-2: a `term.resize` on the superseded channel is refused before the host", async () => {
  const fx = fixture();
  try {
    const opened = makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openAndAcquire(fx, effects, host, frames, opened);
    const before = frames.length;
    bumpRevision(fx, opened);

    effects.terminalConsumer.onRecord(2, TERM_RESIZE(fx));
    const after = await eventually(
      () => frames.slice(before),
      (slice) => slice.some((f) => f.t === "err" || f.t === "term.close"),
      "the superseded channel answered the resize"
    );
    const refusal = after.find((f) => f.t === "err");
    assert.ok(refusal !== undefined, `no err: ${JSON.stringify(after)}`);
    assert.equal(refusal.code, "stale-share-revision", `code: ${refusal.code}`);
    assert.deepEqual(host.calls.resize, [], "the native host was never resized");
    effects.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("P1-2: re-opened on the CURRENT revision, the same input is applied", async () => {
  const fx = fixture();
  try {
    const opened = makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openAndAcquire(fx, effects, host, frames, opened);
    const current = bumpRevision(fx, opened);

    // A new channel that names the revision in force. This is the control case:
    // it proves the refusal above is the revision comparison and not a blanket
    // deny of every `term.in`.
    effects.terminalConsumer.onOpen(OPEN(fx, current), makeCtx(frames));
    await eventually(() => host.calls.attach.length, (n) => n === 2, "the new channel attached");
    effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
    await eventually(
      () => frames.filter((f) => f.t === "term.ctl.state").length,
      (n) => n === 2,
      "the new channel holds the lease"
    );
    effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "applied", `reason: ${ack.reason}`);
    assert.deepEqual(host.calls.write, ["id\r"]);
    effects.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

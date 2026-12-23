import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  acquireRunnerLock,
  createRemoteUpNativeEffects,
  disableRemoteControlServing,
  localBootDeadline,
  nativeCatalogueSid,
  publishQualifiedClockAnchor,
  publishRunnerAuthority,
  runRemoteControlVerb,
  setShareOptIn,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { readBootMs } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-authority-store";

// REVUE PR #691, P0-2 "la porte n'est câblée sur aucun chemin de production".
//
// `createRemoteUpRunner` had no caller under `packages/h2a/src`, `up` only ever
// called `options.startAgent?.()`, and `TrunkClient.getRunnerAuthority()` was
// never read. So in production `runnerAuthority` stayed `undefined`, the PTY
// boundary fell back to `denyAllRunnerAuthority`, and every remote effect was
// refused -- the gate existed, was unit-tested, and authorised nothing.
//
// These tests take the PRODUCTION route: the `up` verb, with the wiring the CLI
// supplies, and then the real terminal bridge it built, driven through the
// terminal records that reach the PTY. The assertion is about the PTY: "refused"
// means not one byte arrived at the host, not that a function returned false.

const NOW = 1_700_000_000_000;
const NATIVE_ID = "r4k-session";
const IDS = { brokerGeneration: "11", bootId: "12", trunkId: "13" };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The boot reading this host actually holds. The boundary projects the anchor
 * onto the LIVE boot clock, so a fixture sample taken at an invented uptime
 * describes an expired anchor.
 */
function liveBootMs() {
  const bootMs = readBootMs({});
  assert.ok(bootMs !== null, "publishRunnerAuthority needs CLOCK_BOOTTIME too");
  return bootMs;
}

function fixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4k-"));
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
    H2A_REMOTE_MESH_ID: "r4k-mesh",
    H2A_REMOTE_TENANT_ID: "r4k-tenant",
    H2A_REMOTE_ENDPOINT: "wss://r4k.example/trunk/v1",
    H2A_REMOTE_ENROLMENT_REF: "r4k-enrolment"
  };
  const sid = nativeCatalogueSid(NATIVE_ID);
  writeCatalogueIdsIndex([sid], { root, configDir: configHome, env });
  return { base, root, configHome, env, sid, options: { root, configDir: configHome, env } };
}

function makeAuthoritative(fx) {
  // REVUE DELTA PR #691 F: the incarnation must be the token of the runner
  // lock THIS process holds. `publishRunnerAuthority` accepts any string, but
  // the gate re-reads the lock owner on every check (BRIEF §3: a runner crash
  // invalidates its authority), so a made-up token describes a runner that is
  // already gone and every refusal in this file would be `authority-runner-gone`
  // instead of the layer under test.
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

/** The native PTY host. Every effect that reaches it is recorded. */
function makeNativeHost() {
  const calls = { attach: [], write: [], resize: [], stop: [], close: 0 };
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
      close() {
        calls.close += 1;
      }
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
 * Run the REAL `up` verb. `wiring` is what the CLI hands it: the production
 * factory plus the transport-facing knobs. The verb owns the call; the test only
 * supplies the fakes the boundary talks to.
 */
function runUp(fx, host, { scope = "acct-r4k" } = {}) {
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
        scope,
        bridge: { connectNativeClient: host.observer, readTimeoutMs: 20, pollIntervalMs: 5 },
        input: { connectControlPort: host.control }
      });
      return { ok: true, pid: process.pid };
    }
  });
  return { result, built };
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

const TERM_IN = (fx) => ({
  v: 1,
  t: "term.in",
  ch: 2,
  s: 2,
  sid: fx.sid,
  generation: "gen-1",
  incarnation: "inc-1",
  epoch: 1,
  inSeq: 0,
  ackThrough: -1,
  origin: "user",
  dataB64: Buffer.from("rm -rf /\r", "utf8").toString("base64")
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

async function eventually(read, accept, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, label);
    await delay(10);
  }
}

test("P0-2: `up` builds the runner wiring, and a term.in with no authority never reaches the PTY", async () => {
  const fx = fixture();
  try {
    const host = makeNativeHost();
    const frames = [];
    const { result, built } = runUp(fx, host);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.notEqual(built.effects, null, "`up` ran the runner wiring");
    assert.equal(typeof built.effects.runnerAuthority, "function", "up installs ONE effect gate");

    const ctx = makeCtx(frames);
    built.effects.terminalConsumer.onOpen(
      { v: 1, t: "term.open", ch: 2, s: 1, sid: fx.sid, mode: "control", afterSeq: null, receivedSegBytes: 0 },
      ctx
    );
    await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");

    // `acquire` is gated too (P1-1), so with no authority the lease is refused
    // before the native host is contacted. Typing is then refused for the same
    // missing authority: both effects stop at the one gate `up` installed.
    built.effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
    const refused = await eventually(
      () => frames.find((f) => f.t === "err"),
      (v) => v !== undefined,
      "acquire refused"
    );
    assert.equal(refused.code, "authority-absent", "the gate refused the lease itself");

    built.effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "refused", "no published authority: the effect is refused");
    assert.deepEqual(host.calls.write, [], "not one byte reached the PTY");
    built.effects.dispose();
  } finally {
    fx.lock?.release();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("P0-2: the latch denies the same path, and `up` is the only way back", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    disableRemoteControlServing(fx.root, NOW);
    const host = makeNativeHost();
    const frames = [];
    const { result, built } = runUp(fx, host);
    assert.equal(result.ok, true, JSON.stringify(result));
    const ctx = makeCtx(frames);
    built.effects.terminalConsumer.onOpen(
      { v: 1, t: "term.open", ch: 2, s: 1, sid: fx.sid, mode: "control", afterSeq: null, receivedSegBytes: 0 },
      ctx
    );
    await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
    built.effects.terminalConsumer.onRecord(2, TERM_IN(fx));
    const ack = await eventually(
      () => frames.find((f) => f.t === "term.in.ack"),
      (v) => v !== undefined,
      "term.in acknowledged"
    );
    assert.equal(ack.result, "refused");
    assert.deepEqual(host.calls.write, [], "a latched runner writes nothing");
    built.effects.dispose();
  } finally {
    fx.lock?.release();
    rmSync(fx.base, { recursive: true, force: true });
  }
});

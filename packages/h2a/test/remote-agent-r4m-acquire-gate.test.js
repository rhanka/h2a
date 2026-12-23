import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  acquireRunnerLock,
  clearShareOptIn,
  createRemoteUpNativeEffects,
  nativeCatalogueSid,
  publishQualifiedClockAnchor,
  publishRunnerAuthority,
  runRemoteControlVerb,
  setShareOptIn,
  localBootDeadline,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { readBootMs } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-authority-store";

// REVUE PR #691, P1-1:
//
// "`handleCtlAcquire` vérifie l'identité, le drapeau kill et `withShareAllowed`,
// puis poursuit vers `validateLeaseDeadline`. La spec §8 liste pourtant `acquire`
// parmi les opérations soumises à la porte."
//
// The consequence the review names: a remote controller can take the shell
// while the runner authority is expired or the serving latch is up, then obtain
// no effect -- but keep the lease, blocking everyone else and telling the broker
// the session is driven. The refusal must come BEFORE `connectControlPort`, so
// the native host is never contacted for a lease nobody may hold.

const NOW = 1_700_000_000_000;
const NATIVE_ID = "r4m-session";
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
  const base = mkdtempSync(join(process.env.TMPDIR, "r4m-"));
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
    H2A_REMOTE_MESH_ID: "r4m-mesh",
    H2A_REMOTE_TENANT_ID: "r4m-tenant",
    H2A_REMOTE_ENDPOINT: "wss://r4m.example/trunk/v1",
    H2A_REMOTE_ENROLMENT_REF: "r4m-enrolment"
  };
  const sid = nativeCatalogueSid(NATIVE_ID);
  writeCatalogueIdsIndex([sid], { root, configDir: configHome, env });
  return { base, root, configHome, env, sid, options: { root, configDir: configHome, env } };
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
}

/** The native host counts every contact, so "refused before contact" is provable. */
function makeNativeHost() {
  const calls = { attach: [], controlConnects: [], acquires: [], write: [] };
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
      calls.controlConnects.push(Date.now());
      return {
        async acquire(id, controllerId) {
          calls.acquires.push(controllerId);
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
        async release() {},
        async state() {
          return state();
        },
        async stopIfIncarnation() {
          return { status: "exited" };
        },
        close() {}
      };
    }
  };
}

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
        scope: "acct-r4m",
        bridge: { connectNativeClient: host.observer, readTimeoutMs: 20, pollIntervalMs: 5 },
        input: { connectControlPort: host.control }
      });
      return { ok: true, pid: process.pid };
    }
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return built.effects;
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

async function eventually(read, accept, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, label);
    await delay(10);
  }
}

async function openChannel(fx, effects, host, frames) {
  effects.terminalConsumer.onOpen(
    { v: 1, t: "term.open", ch: 2, s: 1, sid: fx.sid, mode: "control", afterSeq: null, receivedSegBytes: 0 },
    {
      linkGeneration: 1,
      ch: 2,
      availableOutput: () => ({ records: 8, bytes: 65_536 }),
      trySendOutput: () => "sent",
      sendControl: (record) => void frames.push(record),
      close: () => {}
    }
  );
  await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
}

test("P1-1: a revoked share refuses `acquire` before the native host is contacted", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openChannel(fx, effects, host, frames);

    // The share goes away while no lease is held: the controller must not be
    // able to TAKE the shell, not merely be unable to type in it.
    const cleared = clearShareOptIn(fx.sid, fx.options);
    assert.equal(cleared.ok, true, JSON.stringify(cleared));

    effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
    await eventually(
      () => frames.find((f) => f.t === "err" || f.t === "term.ctl.state"),
      (v) => v !== undefined,
      "acquire answered"
    );
    assert.deepEqual(host.calls.acquires, [], "the native host was never asked for a lease");
    assert.deepEqual(host.calls.controlConnects, [], "the control port was never even connected");
    assert.equal(
      frames.some((f) => f.t === "term.ctl.state" && f.state === "granted"),
      false,
      "no lease was granted"
    );
    effects.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("P1-1: with everything current the same acquire is granted", async () => {
  const fx = fixture();
  try {
    makeAuthoritative(fx);
    const host = makeNativeHost();
    const frames = [];
    const effects = runUp(fx, host);
    await openChannel(fx, effects, host, frames);
    effects.terminalConsumer.onRecord(2, ACQUIRE(fx));
    const granted = await eventually(
      () => frames.find((f) => f.t === "term.ctl.state"),
      (v) => v !== undefined,
      "acquire answered"
    );
    assert.equal(granted.state, "granted");
    assert.equal(host.calls.acquires.length, 1, "the lease came from the native host");
    effects.dispose();
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  TrunkClient,
  buildAuthorityRenewRecord,
  createEmptyCatalogueSource,
  createRemoteUpRunner,
  generateNodeKey,
  isRunnerAuthorityCurrent,
  isTrunkRecord,
  publishRunnerAuthority,
  readRunnerAuthority,
  resolveExclusionsDir
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// H2A-RA r4 (BRIEF §4 "Required `ready` fields", §8 native authorization, §11
// RED test RA-R4-16): a `ready` is only usable when it carries a live
// generation authority, and a link that becomes ready republishes the DURABLE
// runner authority with exactly that identity, so the native effect boundary
// checks the trunk the broker actually opened. A refused start publishes
// nothing at all.

const NOW = 1_700_000_000_000;
const MESH = "remote-preprod";
const TENANT = "sentropic";
const ENDPOINT = "wss://remote-preprod.example.invalid/trunk";
const ENROLMENT_REF = "enr-r4ready";

// A complete, live `ready`. It is a FACTORY: the peer helper spreads it into the
// record it sends, and `s` is the stream counter there, so a shared object would
// carry one test's sequence number into the next connection.
const readyRecord = (overrides = {}) => ({
  v: 1,
  t: "ready",
  ch: 0,
  s: 1,
  linkGeneration: 1,
  serverTime: "2023-11-14T22:13:20.000Z",
  bindNonce: "A".repeat(22),
  syncGeneration: 1,
  stateSync: "full",
  brokerGeneration: "18446744073709551617",
  bootId: "7",
  stateGeneration: "9",
  trunkId: "42",
  authorityExpiresAtMs: NOW + 900_000,
  hardExpiresAt: new Date(NOW + 7_200_000).toISOString(),
  ...overrides
});

/**
 * The authority the fake peer stamps on its `ready`. It carries an ABSOLUTE
 * deadline, so it must be measured against the peer's virtual clock: the
 * workstation extrapolates server time from `hello`/`ready`, and a deadline
 * built from the wall clock would land hours past it.
 */
function liveAuthority(overrides = {}) {
  return {
    ...readyRecord(),
    serverTime: new Date(NOW).toISOString(),
    authorityExpiresAtMs: NOW + 900_000,
    hardExpiresAt: new Date(NOW + 7_200_000).toISOString(),
    ...overrides
  };
}

/** A `ready` with fields dropped (`undefined` deletes) or corrupted. */
function withReady(patch) {
  const rec = readyRecord(patch);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete rec[key];
  }
  return rec;
}

/** The runner's clock shape: `Date` alone is not a TrunkClock. */
function wallClock() {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    },
    clearTimeout: (handle) => clearTimeout(handle)
  };
}

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4ready-"));
  const root = join(base, "store");
  const configDir = join(base, "config");
  for (const dir of [root, configDir, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configDir,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1",
    H2A_REMOTE_SHARE_MODE: "opt-in",
    H2A_REMOTE_MESH_ID: MESH,
    H2A_REMOTE_TENANT_ID: TENANT,
    H2A_REMOTE_ENDPOINT: ENDPOINT,
    H2A_REMOTE_ENROLMENT_REF: ENROLMENT_REF
  };
  // The clock the RUNNER is built with. It is the wall clock, not `NOW`: the
  // trunk client judges the `ready` deadlines against its own clock and the peer
  // stamps them against the wall clock, so a runner pinned to `NOW` would refuse
  // every live `ready` as already expired. The authority therefore records a
  // wall-clock `issuedAtMs`, and `readyRecord()` carries the virtual `NOW`.
  const readBootMs = () => 1_000_000; // Inject the server-time calibration as well as the UTC sample.
  const qualifiedClockSources = { bootTimeMs: readBootMs, utcMs: () => NOW, utcErrorBoundMs: () => 40 };
  return { base, root, configDir, env, options: { root, configDir, env, now: () => Date.now(), readBootMs, qualifiedClockSources } };
}

function makePeer(fx, contract, key, readyGeneration = liveAuthority()) {
  const peer = new FakeBinaryTrunkPeer({
    meshId: MESH,
    tenantId: TENANT,
    endpoint: ENDPOINT,
    contract,
    env: fx.env
  });
  peer.registerEnrolment({
    nodeId: key.nodeId,
    enrolmentRef: ENROLMENT_REF,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint
  });
  peer.setReadyGeneration(readyGeneration);
  return peer;
}

function eventually(get, predicate, label, timeoutMs = 2_000) {
  return new Promise((resolvePromise, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      const value = get();
      if (predicate(value)) return resolvePromise(value);
      if (Date.now() > deadline) return reject(new Error(`timeout: ${label}`));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test("a ready without a live generation authority is not a wire record", () => {
  assert.equal(isTrunkRecord(readyRecord()), true, "the complete record is accepted");
  for (const field of [
    "brokerGeneration",
    "bootId",
    "stateGeneration",
    "trunkId",
    "authorityExpiresAtMs",
    "hardExpiresAt"
  ]) {
    assert.equal(
      isTrunkRecord(withReady({ [field]: undefined })),
      false,
      `a ready without ${field} must be refused at framing`
    );
  }
  for (const [field, value] of [
    ["brokerGeneration", 18446744073709551617],
    ["bootId", "0 7"],
    ["stateGeneration", "-9"],
    ["trunkId", "4 e2"],
    ["authorityExpiresAtMs", "1700000900000"],
    ["authorityExpiresAtMs", 0],
    ["hardExpiresAt", 1.5]
  ]) {
    assert.equal(isTrunkRecord(withReady({ [field]: value })), false, `${field}=${String(value)} must be refused`);
  }
});

test("up binds the durable runner authority to the ready identity, not a placeholder", { timeout: 30_000 }, async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  let runner = null;
  try {
    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    const peer = makePeer(fx, contract, key);
    runner = createRemoteUpRunner({
      ...fx.options,
      // The handshake is held open so the pre-`ready` state is observable: a
      // local fake peer completes `hello` synchronously, and a race would let
      // `ready` land before the placeholder is read.
      connector: peer.createConnector("r4ready-runner", { holdHandshake: true }),
      contract,
      readNativeInventory: async () => ({ complete: true, sessions: [] })
    });
    const started = runner.start();
    assert.equal(started.ok, true, JSON.stringify(started));
    const conn = await eventually(() => peer.allConnections()[0], Boolean, "the runner opened a link");
    // Until `ready` arrives no authority is readable on disk: there is no
    // unauthenticated `"0"/"0"/"0"` placeholder that a partial query could treat
    // as valid.
    const expectedIds = {
      brokerGeneration: readyRecord().brokerGeneration,
      bootId: readyRecord().bootId,
      trunkId: readyRecord().trunkId
    };
    assert.deepEqual(
      readRunnerAuthority(fx.options),
      { state: "invalid", reason: "authority-absent" },
      "no authority record is published before ready succeeds"
    );
    assert.deepEqual(
      isRunnerAuthorityCurrent(expectedIds, fx.options),
      { valid: false, reason: "authority-absent" },
      "before ready nothing is authorized"
    );
    peer.releaseHandshakes();
    await eventually(() => conn.phase, (phase) => phase === "ready", "the runner reached ready");
    const bound = readRunnerAuthority(fx.options);
    assert.equal(bound.state, "valid");
    assert.equal(bound.record.trunkId, readyRecord().trunkId);
    assert.equal(bound.record.bootId, readyRecord().bootId);
    assert.equal(bound.record.brokerGeneration, readyRecord().brokerGeneration);
    // The record carries the absolute deadline the broker stamped, never a
    // locally invented horizon: `ready`'s authority is the earliest of the
    // three deadlines, so the record holds exactly that.
    assert.equal(
      bound.record.authorityExpiresAtMs,
      liveAuthority().authorityExpiresAtMs,
      "the generation authority bounds the record"
    );
    // The deadline is a SERVER stamp carried with the boot uptime that anchored
    // it, so expiry is measured on that anchor -- not on a wall clock the test
    // gets to pick. The record is live right now, and past it one ms later.
    assert.equal(
      isRunnerAuthorityCurrent(expectedIds, fx.options).valid,
      true,
      "the record the runner just published is live"
    );
    const expired = isRunnerAuthorityCurrent(
      expectedIds,
      {
        ...fx.options,
        readBootMs: () => bound.record.serverBootMs + (bound.record.authorityExpiresAtMs - bound.record.serverNowMs)
      }
    );
    assert.deepEqual(expired, { valid: false, reason: "authority-expired" });
    // Nothing written by this path is group/world accessible.
    const dir = resolveExclusionsDir(fx.options);
    for (const name of readdirSync(dir)) {
      assert.equal(statSync(join(dir, name)).mode & 0o077, 0, `${name} must not be group/world accessible`);
    }
    // `down` fences the authority: the bound generation stops authorizing.
    runner.stop("down");
    assert.equal(readRunnerAuthority(fx.options).state, "invalid");
    runner = null;
  } finally {
    runner?.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a refused ready leaves no authority readable behind it", { timeout: 30_000 }, async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  let runner = null;
  try {
    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    // A `ready` whose generation authority has already passed is a refusal, so
    // the link must never become ready and must never republish an authority.
    const peer = makePeer(fx, contract, key, {
      brokerGeneration: "18446744073709551617",
      bootId: "7",
      stateGeneration: "9",
      trunkId: "42",
      authorityExpiresAtMs: 1,
      hardExpiresAt: new Date(2).toISOString()
    });
    runner = createRemoteUpRunner({
      ...fx.options,
      connector: peer.createConnector("r4ready-refused"),
      contract,
      readNativeInventory: async () => ({ complete: true, sessions: [] })
    });
    // Seed a prior authority on disk: a refused `ready` must leave NOTHING
    // readable behind it, neither the prior record nor the refused identity.
    assert.equal(
      publishRunnerAuthority({
        ...fx.options,
        brokerGeneration: "1",
        bootId: "1",
        trunkId: "1",
        authorityExpiresAtMs: NOW + 60_000,
        serverNowMs: NOW
      }).state,
      "valid"
    );
    assert.equal(runner.start().ok, true);
    await eventually(() => runner.status().state, (state) => state !== "syncing" && state !== "idle", "link settled");
    assert.notEqual(runner.status().state, "ready", "an expired authority never becomes a live link");
    // Neither a placeholder nor the broker identity a refused `ready` named may
    // be readable after refusal.
    assert.deepEqual(
      readRunnerAuthority(fx.options),
      { state: "invalid", reason: "authority-absent" },
      "a refused ready leaves no authority readable behind it"
    );
    assert.deepEqual(
      isRunnerAuthorityCurrent(
        {
          brokerGeneration: readyRecord().brokerGeneration,
          bootId: readyRecord().bootId,
          trunkId: readyRecord().trunkId
        },
        fx.options
      ),
      { valid: false, reason: "authority-absent" },
      "the refused generation authorizes nothing"
    );
    runner.stop("down");
    runner = null;
  } finally {
    runner?.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a superseded link invalidates the durable authority it was serving", { timeout: 30_000 }, async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  try {
    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    const peer = makePeer(fx, contract, key);
    const client = (tag, root) =>
      new TrunkClient({
        qualifiedClockSources: fx.options.qualifiedClockSources,
        root,
        env: fx.env,
        enrolment: {
          meshId: MESH,
          tenantId: TENANT,
          endpoint: ENDPOINT,
          enrolmentRef: ENROLMENT_REF,
          nodeId: key.nodeId
        },
        nodeKeyOptions: { configDir: fx.configDir, env: fx.env },
        connector: peer.createConnector(tag),
        contract,
        clock: wallClock(),
        catalogue: createEmptyCatalogueSource(),
        authorityStore: { ...fx.options }
      });
    const first = client("r4ready-supersede-1", join(fx.base, "root-1"));
    first.start();
    await eventually(() => first.getState(), (state) => state === "ready", "the first link is ready");
    const firstRecord = readRunnerAuthority(fx.options);
    assert.equal(firstRecord.state, "valid", "a ready link publishes its authority");
    const firstIncarnation = firstRecord.record.runnerIncarnation;

    // A second link for the same enrolment supersedes the first: the first must
    // not leave an authority readable for a trunk it no longer serves.
    const second = client("r4ready-supersede-2", join(fx.base, "root-2"));
    second.start();
    await eventually(() => first.getState(), (state) => state === "superseded", "the first link is superseded");
    // The FIRST link must fence what it published. The second link republishes
    // its own authority right after, so the surviving record must be the second
    // link's -- never one the superseded client left readable.
    const surviving = readRunnerAuthority(fx.options);
    assert.equal(surviving.state, "valid", "the surviving link serves under its own authority");
    assert.notEqual(
      surviving.record.runnerIncarnation,
      firstIncarnation,
      "the superseded client's authority is gone, not merely overwritten by itself"
    );
    // Fence the survivor too: nothing may be left readable at the end.
    second.stop("test-teardown");
    assert.deepEqual(
      readRunnerAuthority(fx.options),
      { state: "invalid", reason: "authority-absent" },
      "a stopped link leaves no authority readable"
    );
    first.stop("test-teardown");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("the trunk client writes its authority where its node key lives, not in the host config", { timeout: 30_000 }, async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  try {
    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    const peer = makePeer(fx, contract, key);
    // No `authorityStore`: the client must fall back to its NODE KEY location,
    // never to a bare `{}` -- which resolves to the developer's real
    // ~/.config/h2a/remote-control and would fence a live runner there.
    const client = new TrunkClient({
      qualifiedClockSources: fx.options.qualifiedClockSources,
      root: join(fx.base, "root-store"),
      env: fx.env,
      enrolment: {
        meshId: MESH,
        tenantId: TENANT,
        endpoint: ENDPOINT,
        enrolmentRef: ENROLMENT_REF,
        nodeId: key.nodeId
      },
      nodeKeyOptions: { configDir: fx.configDir, env: fx.env },
      connector: peer.createConnector("r4ready-store"),
      contract,
      clock: wallClock(),
      catalogue: createEmptyCatalogueSource()
    });
    client.start();
    await eventually(() => client.getState(), (state) => state === "ready", "the link is ready");
    const bound = readRunnerAuthority({ configDir: fx.configDir, env: fx.env });
    assert.equal(bound.state, "valid", "the authority lands beside the node key");
    assert.equal(bound.record.trunkId, readyRecord().trunkId);
    client.stop("test-teardown");
    assert.equal(
      readRunnerAuthority({ configDir: fx.configDir, env: fx.env }).state,
      "invalid",
      "and the same place is fenced on stop"
    );
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a link whose authority expires is closed and fenced, not served indefinitely", { timeout: 30_000 }, async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  let runner = null;
  try {
    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    // An authority that lands a second away IN SERVER TIME (the peer stamps
    // `serverTime` at the virtual NOW): the link may become ready, but it must
    // not outlive its own deadline.
    const soon = NOW + 1_500;
    const peer = makePeer(fx, contract, key, liveAuthority({ authorityExpiresAtMs: soon, hardExpiresAt: new Date(soon + 60_000).toISOString() }));
    runner = createRemoteUpRunner({
      ...fx.options,
      connector: peer.createConnector("r4ready-expiry"),
      contract,
      readNativeInventory: async () => ({ complete: true, sessions: [] })
    });
    assert.equal(runner.start().ok, true);
    await eventually(() => runner.status().state, (state) => state === "ready", "the link is ready");
    assert.equal(readRunnerAuthority(fx.options).state, "valid");
    // Past the deadline the workstation stops serving and stops authorizing.
    await eventually(() => runner.status().state, (state) => state !== "ready", "the link left ready");
    assert.equal(
      readRunnerAuthority(fx.options).state,
      "invalid",
      "an expired authority is fenced, not left readable"
    );
  } finally {
    runner?.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a server clock that jumps backwards never extends an authority", async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  // One virtual clock for the peer AND the client, so a rewind is exact and
  // observable rather than a race against the wall clock.
  const clock = new FakeClock(NOW);
  try {
    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    const peer = new FakeBinaryTrunkPeer({
      meshId: MESH,
      tenantId: TENANT,
      endpoint: ENDPOINT,
      contract,
      env: fx.env,
      clock
    });
    peer.registerEnrolment({
      nodeId: key.nodeId,
      enrolmentRef: ENROLMENT_REF,
      publicKeyPem: key.publicKeyPem,
      fingerprint: key.fingerprint
    });
    // An authority 10 minutes out, in the shared virtual time.
    peer.setReadyGeneration(liveAuthority({ authorityExpiresAtMs: NOW + 600_000, hardExpiresAt: new Date(NOW + 3_600_000).toISOString() }));
    const client = new TrunkClient({
      qualifiedClockSources: fx.options.qualifiedClockSources,
      root: join(fx.base, "root-rewind"),
      env: fx.env,
      enrolment: {
        meshId: MESH,
        tenantId: TENANT,
        endpoint: ENDPOINT,
        enrolmentRef: ENROLMENT_REF,
        nodeId: key.nodeId
      },
      nodeKeyOptions: { configDir: fx.configDir, env: fx.env },
      connector: peer.createConnector("r4ready-rewind"),
      contract,
      clock,
      catalogue: createEmptyCatalogueSource(),
      authorityStore: fx.options
    });
    client.start();
    assert.equal(client.getState(), "ready", "the link is ready");
    await new Promise(setImmediate);
    const first = readRunnerAuthority({ configDir: fx.configDir, env: fx.env });
    assert.equal(first.state, "valid");
    const deadline = first.record.authorityExpiresAtMs;
    assert.equal(deadline, NOW + 600_000);

    // Move 5 minutes forward: the authority now has 5 of its 10 minutes left.
    clock.advance(300_000);
    assert.equal(readRunnerAuthority({ configDir: fx.configDir, env: fx.env }).state, "valid");
    // The broker restarts and stamps a serverTime an HOUR in the past on the
    // next connection. Re-anchoring on it would hand the link a fresh 10
    // minutes; the reading must never move backwards instead.
    peer.setReadyGeneration(
      liveAuthority({
        authorityExpiresAtMs: NOW + 600_000,
        hardExpiresAt: new Date(NOW + 3_600_000).toISOString(),
        serverTime: new Date(NOW - 3_600_000).toISOString()
      })
    );
    const conn = peer.allConnections()[0];
    peer.dropConnection(conn, "peer-restart");
    assert.equal(client.getState(), "disconnected", "the drop is observed");
    // Reconnect runs on the virtual clock's backoff timer.
    clock.advance(60_000);
    assert.equal(client.getState(), "ready", "the link reconnected");
    await new Promise(setImmediate);
    const second = readRunnerAuthority({ configDir: fx.configDir, env: fx.env });
    assert.equal(second.state, "valid");
    assert.equal(
      second.record.authorityExpiresAtMs,
      deadline,
      "a rewound server stamp does not move the recorded deadline"
    );
    // The real proof lives in the timer: the link is bound to the ORIGINAL
    // remaining 5 minutes of authority, not a fresh 10 handed out by the
    // rewound stamp. Past that horizon it must stop serving.
    clock.advance(300_001);
    assert.notEqual(client.getState(), "ready", "the link does not outlive the original deadline");
    assert.equal(
      readRunnerAuthority({ configDir: fx.configDir, env: fx.env }).state,
      "invalid",
      "and its authority is fenced at that deadline"
    );
    client.stop("test-teardown");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("authority.renew updates the live authority and timer up to hardExpiresAt and refuses past it", async () => {
  const fx = makeFixture();
  const contract = createSimulatedTrunkContractProvider();
  const clock = new FakeClock(NOW);
  try {
    const baseAuth = {
      brokerGeneration: "18446744073709551617",
      bootId: "7",
      stateGeneration: "9",
      trunkId: "42",
      authorityExpiresAtMs: NOW + 60_000
    };
    const validWire = buildAuthorityRenewRecord(baseAuth, 2, NOW + 150_000);
    assert.equal(isTrunkRecord(validWire), true, "authority.renew is a valid wire record");
    assert.equal(isTrunkRecord({ ...validWire, ch: 1 }), false, "authority.renew is channel 0 only");
    assert.equal(isTrunkRecord({ ...validWire, bootId: "0 7" }), false, "non-opaque ids are rejected");

    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    const peer = new FakeBinaryTrunkPeer({
      meshId: MESH,
      tenantId: TENANT,
      endpoint: ENDPOINT,
      contract,
      env: fx.env,
      clock
    });
    peer.registerEnrolment({
      nodeId: key.nodeId,
      enrolmentRef: ENROLMENT_REF,
      publicKeyPem: key.publicKeyPem,
      fingerprint: key.fingerprint
    });
    const hard = NOW + 180_000;
    peer.setReadyGeneration(liveAuthority({ authorityExpiresAtMs: NOW + 60_000, hardExpiresAt: new Date(hard).toISOString() }));
    const client = new TrunkClient({
      qualifiedClockSources: fx.options.qualifiedClockSources,
      root: join(fx.base, "root-renew"),
      env: fx.env,
      enrolment: {
        meshId: MESH,
        tenantId: TENANT,
        endpoint: ENDPOINT,
        enrolmentRef: ENROLMENT_REF,
        nodeId: key.nodeId
      },
      nodeKeyOptions: { configDir: fx.configDir, env: fx.env },
      connector: peer.createConnector("r4ready-renew"),
      contract,
      clock,
      catalogue: createEmptyCatalogueSource(),
      authorityStore: fx.options
    });
    client.start();
    assert.equal(client.getState(), "ready");
    const conn = peer.allConnections()[0];

    // Renew within hardExpiresAt: durable authority and expiry timer both move out.
    clock.advance(30_000);
    peer.sendRecord(conn, {
      t: "authority.renew",
      ch: 0,
      brokerGeneration: baseAuth.brokerGeneration,
      bootId: baseAuth.bootId,
      stateGeneration: baseAuth.stateGeneration,
      trunkId: baseAuth.trunkId,
      authorityExpiresAtMs: NOW + 150_000
    });
    await new Promise(setImmediate);
    const renewed = readRunnerAuthority({ configDir: fx.configDir, env: fx.env });
    assert.equal(renewed.state, "valid");
    assert.equal(renewed.record.authorityExpiresAtMs, NOW + 150_000);

    // Past the ORIGINAL 60 s deadline, the renewed link is still serving.
    clock.advance(40_000);
    assert.equal(client.getState(), "ready", "renewal extended the live expiry timer");

    // Attempting to renew BEYOND hardExpiresAt must fail closed and fence the authority.
    peer.sendRecord(conn, {
      t: "authority.renew",
      ch: 0,
      brokerGeneration: baseAuth.brokerGeneration,
      bootId: baseAuth.bootId,
      stateGeneration: baseAuth.stateGeneration,
      trunkId: baseAuth.trunkId,
      authorityExpiresAtMs: hard + 1
    });
    assert.notEqual(client.getState(), "ready", "renewal exceeding hardExpiresAt closes the link");
    assert.deepEqual(
      readRunnerAuthority({ configDir: fx.configDir, env: fx.env }),
      { state: "invalid", reason: "authority-absent" },
      "refused renewal fences the durable authority"
    );
    client.stop("test-teardown");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

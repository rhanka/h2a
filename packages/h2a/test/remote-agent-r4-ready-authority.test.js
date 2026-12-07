import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  createRemoteUpRunner,
  generateNodeKey,
  isRunnerAuthorityCurrent,
  isTrunkRecord,
  publishRunnerAuthority,
  readRunnerAuthority,
  resolveExclusionsDir
} from "../dist/runtime/remote-agent/index.js";
import {
  FakeBinaryTrunkPeer,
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
  hardExpiresAt: NOW + 7_200_000,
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
    hardExpiresAt: NOW + 7_200_000,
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
  return { base, root, configDir, env, options: { root, configDir, env, now: () => Date.now() } };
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
    ["bootId", "07"],
    ["stateGeneration", "-9"],
    ["trunkId", "4e2"],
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
    // Until `ready` arrives the record only names the pending placeholder (the
    // zero generation/boot/trunk tuple), so it can never authorize an effect on
    // a real trunk.
    assert.equal(
      isRunnerAuthorityCurrent({ nowMs: Date.now(), trunkId: readyRecord().trunkId }, fx.options).valid,
      false,
      "the pending placeholder never authorizes the broker's trunk"
    );
    assert.equal(
      readRunnerAuthority(fx.options).record.trunkId,
      "0",
      "the placeholder is the zero tuple until the broker names the trunk"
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
    const expiry = bound.record.authorityExpiresAtMs;
    assert.equal(isRunnerAuthorityCurrent({ nowMs: expiry - 1, trunkId: readyRecord().trunkId }, fx.options).valid, true);
    assert.deepEqual(
      isRunnerAuthorityCurrent({ nowMs: expiry, trunkId: readyRecord().trunkId }, fx.options),
      { valid: false, reason: "authority-expired" }
    );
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
      hardExpiresAt: 2
    });
    runner = createRemoteUpRunner({
      ...fx.options,
      connector: peer.createConnector("r4ready-refused"),
      contract,
      readNativeInventory: async () => ({ complete: true, sessions: [] })
    });
    assert.equal(runner.start().ok, true);
    await eventually(() => runner.status().state, (state) => state !== "syncing" && state !== "idle", "link settled");
    assert.notEqual(runner.status().state, "ready", "an expired authority never becomes a live link");
    // The durable authority this runner serves under is its own: the pending
    // placeholder, never the broker identity a refused `ready` named.
    const after = readRunnerAuthority(fx.options);
    assert.equal(after.state, "valid");
    assert.equal(
      after.record.trunkId,
      "0",
      "a refused ready must not publish the broker identity"
    );
    assert.equal(
      isRunnerAuthorityCurrent({ nowMs: Date.now(), trunkId: readyRecord().trunkId }, fx.options).valid,
      false,
      "the refused generation authorizes nothing"
    );
    runner.stop("down");
    runner = null;
  } finally {
    runner?.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

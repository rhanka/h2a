import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  createEmptyCatalogueSource,
  createRemoteUpRunner,
  generateNodeKey,
  invalidateRunnerAuthority,
  isRunnerAuthorityCurrent,
  publishRunnerAuthority,
  readRunnerAuthority,
  resolveRunnerAuthorityPath,
  resolveNodeKeyDir
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// H2A-RA r4 (BRIEF §4 `ready` fields, §8 native authorization, §10
// non-resurrection): the runner authority is one exact tuple with a deadline,
// and the check lane A calls at the native effect boundary answers from the
// durable record every time -- absent, unreadable, malformed, mismatched or
// expired all refuse.

const NOW = 1_700_000_000_000;

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4auth-"));
  let bootMs = 1_000_000;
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
    H2A_REMOTE_MESH_ID: "remote-preprod",
    H2A_REMOTE_TENANT_ID: "sentropic",
    H2A_REMOTE_ENDPOINT: "wss://remote-preprod.example.invalid/trunk",
    H2A_REMOTE_ENROLMENT_REF: "enrol-test"
  };
  // The deadline is a SERVER stamp carried next to the boot uptime that was
  // current when it was read; `bootMs` lets a test move that anchor forward.
  const options = { root, configDir: configHome, env, now: () => NOW, readBootMs: () => bootMs };
  return { base, root, configHome, env, options, setBootMs: (value) => void (bootMs = value) };
}

const LIVE_IDS = {
  brokerGeneration: "18446744073709551617",
  bootId: "7",
  trunkId: "42"
};

/**
 * The runner that published an authority must still own the runner slot: the
 * lock record is what makes "this incarnation is the live one" durable. A test
 * that expects a valid answer therefore writes the lock the incarnation holds.
 */
function ownRunnerSlot(fx, token) {
  const dir = resolveNodeKeyDir({ configDir: fx.configHome, env: fx.env });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, ".runner.lock"),
    `${JSON.stringify({
      pid: 4242,
      hostname: "workstation",
      startedAt: "2026-12-08T00:00:00.000Z",
      token
    })}\n`,
    { mode: 0o600 }
  );
  return token;
}

function publish(options, overrides = {}) {
  return publishRunnerAuthority({
    // Every `ready` anchors the deadline to a server reading; here the server
    // and the host agree, at NOW.
    serverNowMs: NOW,
    ...LIVE_IDS,
    authorityExpiresAtMs: NOW + 60_000,
    ...options,
    ...overrides
  });
}

test("a published authority is current until its deadline", () => {
  const fx = makeFixture();
  try {
    const published = publish(fx.options, { runnerIncarnation: ownRunnerSlot(fx, "runner-live") });
    assert.equal(published.state, "valid");
    const ok = isRunnerAuthorityCurrent(LIVE_IDS, fx.options);
    assert.equal(ok.valid, true);
    assert.equal(ok.record.brokerGeneration, "18446744073709551617");
    // The record is 0600: identity and deadline, never a key.
    assert.equal(statSync(resolveRunnerAuthorityPath(fx.options)).mode & 0o777, 0o600);
    // Time is measured on the boot anchor, which is what makes the SERVER
    // deadline comparable without trusting the local wall clock.
    fx.setBootMs(1_059_999);
    assert.equal(
      isRunnerAuthorityCurrent(LIVE_IDS, fx.options).valid,
      true,
      "one millisecond before the deadline is still authorized"
    );
    fx.setBootMs(1_060_000);
    const expired = isRunnerAuthorityCurrent(LIVE_IDS, fx.options);
    assert.equal(expired.valid, false);
    assert.equal(expired.reason, "authority-expired");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("an absent, unreadable or malformed record refuses instead of granting", () => {
  const fx = makeFixture();
  try {
    assert.deepEqual(isRunnerAuthorityCurrent(LIVE_IDS, fx.options), {
      valid: false,
      reason: "authority-absent"
    });
    const path = resolveRunnerAuthorityPath(fx.options);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, "{not json\n");
    assert.deepEqual(isRunnerAuthorityCurrent(LIVE_IDS, fx.options), {
      valid: false,
      reason: "authority-invalid"
    });
    // A padded generation is not a generation: the shared predicate refuses it.
    writeFileSync(
      path,
      `${JSON.stringify({
        version: 1,
        brokerGeneration: "018446744073709551617",
        bootId: "7",
        trunkId: "42",
        runnerIncarnation: "inc",
        issuedAtMs: NOW,
        authorityExpiresAtMs: NOW + 1_000,
        serverNowMs: NOW,
        serverBootMs: 1_000_000
      })}\n`
    );
    assert.deepEqual(isRunnerAuthorityCurrent(LIVE_IDS, fx.options), {
      valid: false,
      reason: "authority-invalid"
    });
    // A record with a field this build does not know is not silently trimmed.
    writeFileSync(
      path,
      `${JSON.stringify({
        version: 1,
        brokerGeneration: "1",
        bootId: "7",
        trunkId: "42",
        runnerIncarnation: "inc",
        issuedAtMs: NOW,
        authorityExpiresAtMs: NOW + 1_000,
        serverNowMs: NOW,
        serverBootMs: 1_000_000,
        legacyPermissive: true
      })}\n`
    );
    assert.deepEqual(isRunnerAuthorityCurrent(LIVE_IDS, fx.options), {
      valid: false,
      reason: "authority-invalid"
    });
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("identity mismatches refuse exactly, without coercing a generation", () => {
  const fx = makeFixture();
  try {
    assert.equal(publish(fx.options, { runnerIncarnation: ownRunnerSlot(fx, "runner-live") }).state, "valid");
    assert.equal(isRunnerAuthorityCurrent(LIVE_IDS, fx.options).valid, true);
    const wrongGeneration = isRunnerAuthorityCurrent(
      { ...LIVE_IDS, brokerGeneration: "18446744073709551618" },
      fx.options
    );
    assert.deepEqual(wrongGeneration, { valid: false, reason: "authority-generation-mismatch" });
    assert.deepEqual(isRunnerAuthorityCurrent({ ...LIVE_IDS, bootId: "8" }, fx.options), {
      valid: false,
      reason: "authority-boot-mismatch"
    });
    assert.deepEqual(isRunnerAuthorityCurrent({ ...LIVE_IDS, trunkId: "43" }, fx.options), {
      valid: false,
      reason: "authority-trunk-mismatch"
    });
    // A numeric generation is not the string generation: no coercion.
    assert.deepEqual(isRunnerAuthorityCurrent({ ...LIVE_IDS, brokerGeneration: "7" }, fx.options), {
      valid: false,
      reason: "authority-generation-mismatch"
    });
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("isRunnerAuthorityCurrent refuses omitted or non-canonical identity fields", () => {
  const fx = makeFixture();
  try {
    assert.equal(publish(fx.options).state, "valid");
    for (const bad of [
      {},
      { brokerGeneration: LIVE_IDS.brokerGeneration, bootId: LIVE_IDS.bootId },
      { brokerGeneration: LIVE_IDS.brokerGeneration, trunkId: LIVE_IDS.trunkId },
      { bootId: LIVE_IDS.bootId, trunkId: LIVE_IDS.trunkId },
      { ...LIVE_IDS, brokerGeneration: "018446744073709551617" },
      { ...LIVE_IDS, bootId: "bad id" },
      { ...LIVE_IDS, trunkId: "" },
      { ...LIVE_IDS, trunkId: 42 }
    ]) {
      assert.deepEqual(
        isRunnerAuthorityCurrent(bad, fx.options),
        { valid: false, reason: "authority-invalid" },
        `query ${JSON.stringify(bad)} must fail closed`
      );
    }
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a duplicate broker generation under a restarted runner is still refused after a fence", () => {
  const fx = makeFixture();
  try {
    publish(fx.options, { runnerIncarnation: "runner-1" });
    const before = readRunnerAuthority(fx.options);
    assert.equal(before.state, "valid");
    invalidateRunnerAuthority(fx.options);
    // Recovery is not evidence: the record is gone, so the same generation
    // presented by a delayed frame is refused.
    assert.deepEqual(
      isRunnerAuthorityCurrent(LIVE_IDS, fx.options),
      { valid: false, reason: "authority-absent" }
    );
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a fresh up publishes an authority for its own runner incarnation", () => {
  const fx = makeFixture();
  try {
    generateNodeKey({ configDir: fx.configHome, env: fx.env });
    const runner = createRemoteUpRunner({
      root: fx.root,
      configDir: fx.configHome,
      env: fx.env,
      connector: { connect: () => ({ close: () => undefined }) },
      contract: {
        canonicalAuthBytes: () => Buffer.from(""),
        canonicalInstanceBindBytes: () => Buffer.from(""),
        canonicalTrunkJson: () => Buffer.from(""),
        sign: () => new Uint8Array(),
        verify: () => false,
        protocolVersions: [1]
      },
      catalogue: createEmptyCatalogueSource()
    });
    // A link that never becomes ready still must not leave a stale authority
    // from a previous runner readable behind it.
    publish(fx.options, { trunkId: "1", brokerGeneration: "1", bootId: "1" });
    const stale = readFileSync(resolveRunnerAuthorityPath(fx.options), "utf8");
    const started = runner.start();
    assert.equal(started.ok, false, "no link was opened by this connector");
    assert.equal(runner.runnerIncarnation, null, "a failed start publishes nothing");
    // Read BEFORE any stop, which clears the store on its own. Since
    // cluster-mesh 0.52.0 the setup, first dial included, is checked before any
    // state changes, so the old record stays on disk. It must authorize nothing:
    // no live runner owns the slot.
    assert.equal(started.reason, "connect-error");
    assert.equal(readFileSync(resolveRunnerAuthorityPath(fx.options), "utf8"), stale);
    assert.equal(
      isRunnerAuthorityCurrent({ brokerGeneration: "1", bootId: "1", trunkId: "1" }, fx.options).reason,
      "authority-runner-gone",
      "the record a failed start leaves behind authorizes nothing"
    );
    assert.equal(runner.lock, null, "a failed start releases the slot");
    runner.stop("down");
    assert.deepEqual(readRunnerAuthority(fx.options), {
      state: "invalid",
      reason: "authority-absent"
    });
    assert.equal(
      isRunnerAuthorityCurrent({ nowMs: NOW, brokerGeneration: "1", bootId: "1", trunkId: "1" }, fx.options).valid,
      false,
      "down fences the previous authority: its generation is refused afterwards"
    );
    assert.equal(existsSync(resolveRunnerAuthorityPath(fx.options)), false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a ready runner propagates its runnerIncarnation into the durable authority", async () => {
  const fx = makeFixture();
  const clock = new FakeClock(NOW);
  const contract = createSimulatedTrunkContractProvider();
  let runner = null;
  try {
    const key = generateNodeKey({ configDir: fx.configHome, env: fx.env });
    assert.equal(key.state, "present");
    const peer = new FakeBinaryTrunkPeer({
      meshId: "remote-preprod",
      tenantId: "sentropic",
      endpoint: "wss://remote-preprod.example.invalid/trunk",
      contract,
      env: { ...fx.env, H2A_TEST_FAKES: "1" },
      clock
    });
    peer.registerEnrolment({
      nodeId: key.nodeId,
      enrolmentRef: "enrol-test",
      publicKeyPem: key.publicKeyPem,
      fingerprint: key.fingerprint
    });
    peer.setReadyGeneration({
      ...LIVE_IDS,
      stateGeneration: "9",
      serverTime: new Date(NOW).toISOString(),
      authorityExpiresAtMs: NOW + 60_000,
      hardExpiresAt: new Date(NOW + 120_000).toISOString()
    });
    runner = createRemoteUpRunner({
      ...fx.options,
      env: { ...fx.env, H2A_TEST_FAKES: "1" },
      connector: peer.createConnector("r4auth-incarnation"),
      qualifiedClockSources: { bootTimeMs: fx.options.readBootMs, utcMs: () => NOW, utcErrorBoundMs: () => 40 },
      contract,
      clock,
      catalogue: createEmptyCatalogueSource()
    });
    const started = runner.start();
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.ok(runner.runnerIncarnation, "the live runner owns a non-empty incarnation token");
    await new Promise(setImmediate);
    const bound = readRunnerAuthority(fx.options);
    assert.equal(bound.state, "valid");
    assert.equal(
      bound.record.runnerIncarnation,
      runner.runnerIncarnation,
      "the published durable authority must carry the runner's exact incarnation token"
    );
    runner.stop("down");
    runner = null;
  } finally {
    runner?.stop("test-teardown");
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a fresh up whose revocation failed refuses instead of opening the trunk", () => {
  const fx = makeFixture();
  try {
    generateNodeKey({ configDir: fx.configHome, env: fx.env });
    // An unreadable share store is a revocation we could not perform. Opening
    // the trunk anyway would serve with shares a previous runner left behind.
    const allowlistPath = join(resolve(fx.configHome), "remote-control", "share-allowlist.json");
    mkdirSync(join(resolve(fx.configHome), "remote-control"), { recursive: true, mode: 0o700 });
    writeFileSync(allowlistPath, "{not-json\n", { mode: 0o600 });

    let connected = 0;
    const runner = createRemoteUpRunner({
      root: fx.root,
      configDir: fx.configHome,
      env: fx.env,
      connector: {
        connect: () => {
          connected += 1;
          return { close: () => undefined };
        }
      },
      contract: {
        canonicalAuthBytes: () => Buffer.from(""),
        canonicalInstanceBindBytes: () => Buffer.from(""),
        canonicalTrunkJson: () => Buffer.from(""),
        sign: () => new Uint8Array(),
        verify: () => false,
        protocolVersions: [1]
      },
      catalogue: createEmptyCatalogueSource()
    });
    const started = runner.start();
    assert.equal(started.ok, false, "no unverified revocation, no trunk");
    assert.equal(started.reason, "share-allowlist-unavailable");
    assert.equal(connected, 0, "the connector is never asked to open a link");
    assert.equal(runner.lock, null, "the slot is released");
    assert.deepEqual(
      readRunnerAuthority(fx.options),
      { state: "invalid", reason: "authority-absent" },
      "no authority is left readable for a runner that never started"
    );
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("the authority deadline is judged in server time, not against the local wall clock", () => {
  const fx = makeFixture();
  try {
    // The broker's clock is an hour AHEAD of this workstation's. The deadline
    // it stamps is therefore an hour ahead of anything Date.now() will report,
    // and the record carries the calibration that lets a reader convert.
    const serverNow = NOW + 3_600_000;
    const published = publishRunnerAuthority({
      ...fx.options,
      brokerGeneration: "18446744073709551617",
      bootId: "7",
      trunkId: "42",
      authorityExpiresAtMs: serverNow + 60_000,
      serverNowMs: serverNow,
      runnerIncarnation: ownRunnerSlot(fx, "runner-live"),
      readBootMs: () => 1_000_000
    });
    assert.equal(published.state, "valid");
    assert.equal(published.record.serverNowMs, serverNow, "the calibration anchor is persisted");
    assert.equal(published.record.serverBootMs, 1_000_000);

    // 30 s of server time have passed. The local wall clock still reads NOW,
    // which is an hour BEHIND the deadline: a wall-clock comparison would call
    // this live by an hour, which is exactly the bug.
    assert.equal(
      isRunnerAuthorityCurrent(
        { nowMs: NOW, brokerGeneration: "18446744073709551617", bootId: "7", trunkId: "42" },
        { ...fx.options, readBootMs: () => 1_030_000 }
      ).valid,
      true,
      "30 s into a 60 s authority, measured on the calibrated clock"
    );

    // 61 s in: past the deadline, even though the wall clock has not moved.
    const expired = isRunnerAuthorityCurrent(
      { nowMs: NOW, brokerGeneration: "18446744073709551617", bootId: "7", trunkId: "42" },
      { ...fx.options, readBootMs: () => 1_061_000 }
    );
    assert.deepEqual(expired, { valid: false, reason: "authority-expired" });
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("an authority whose calibration cannot be read fails closed", () => {
  const fx = makeFixture();
  try {
    const serverNow = NOW + 3_600_000;
    assert.equal(
      publishRunnerAuthority({
        ...fx.options,
        brokerGeneration: "18446744073709551617",
        bootId: "7",
        trunkId: "42",
        authorityExpiresAtMs: serverNow + 60_000,
        serverNowMs: serverNow,
        readBootMs: () => 1_000_000
      }).state,
      "valid"
    );
    assert.deepEqual(
      publishRunnerAuthority({
        ...fx.options,
        brokerGeneration: "18446744073709551617",
        bootId: "7",
        trunkId: "42",
        authorityExpiresAtMs: serverNow + 60_000,
        serverNowMs: serverNow,
        readBootMs: () => null
      }),
      { state: "invalid", reason: "authority-unavailable" }
    );
    // No uptime available and no monotonic certainty: the reader cannot tell how
    // much time passed, so it must not guess in the caller's favour.
    assert.deepEqual(
      isRunnerAuthorityCurrent(
        { nowMs: NOW, brokerGeneration: "18446744073709551617", bootId: "7", trunkId: "42" },
        { ...fx.options, readBootMs: () => null }
      ),
      { valid: false, reason: "authority-unavailable" }
    );
    // A boot-time reading that went BACKWARDS means the machine rebooted or the
    // source is lying: the calibration is void, not merely stale.
    assert.deepEqual(
      isRunnerAuthorityCurrent(
        { nowMs: NOW, brokerGeneration: "18446744073709551617", bootId: "7", trunkId: "42" },
        { ...fx.options, readBootMs: () => 999_000 }
      ),
      { valid: false, reason: "authority-unavailable" }
    );
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a runner that is gone no longer authorizes, even before its deadline", () => {
  const fx = makeFixture();
  try {
    // A live runner publishes under the slot it owns.
    const token = ownRunnerSlot(fx, "runner-alive");
    assert.equal(publish(fx.options, { runnerIncarnation: token }).state, "valid");
    assert.equal(isRunnerAuthorityCurrent(LIVE_IDS, fx.options).valid, true);

    // The record keeps a deadline an hour away, so only the runner's absence can
    // be what refuses here: a crash costs a refusal NOW, not at the deadline.
    const stillGranted = publishRunnerAuthority({
      ...fx.options,
      ...LIVE_IDS,
      runnerIncarnation: token,
      authorityExpiresAtMs: NOW + 3_600_000,
      serverNowMs: NOW
    });
    assert.equal(stillGranted.state, "valid");

    // Crash: the process is gone but its lock record is still on disk, which is
    // exactly the state a kill -9 leaves behind.
    rmSync(join(resolveNodeKeyDir({ configDir: fx.configHome, env: fx.env }), ".runner.lock"), {
      force: true
    });
    assert.deepEqual(isRunnerAuthorityCurrent(LIVE_IDS, fx.options), {
      valid: false,
      reason: "authority-runner-gone"
    });

    // Replacement: a new runner owns the slot, so the previous incarnation's
    // authority is dead even though the record on disk is unchanged.
    ownRunnerSlot(fx, "runner-replacement");
    assert.deepEqual(isRunnerAuthorityCurrent(LIVE_IDS, fx.options), {
      valid: false,
      reason: "authority-runner-gone"
    });
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

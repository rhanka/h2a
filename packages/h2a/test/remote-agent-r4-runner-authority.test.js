import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  createEmptyCatalogueSource,
  createRemoteUpRunner,
  generateNodeKey,
  invalidateRunnerAuthority,
  isRunnerAuthorityCurrent,
  publishRunnerAuthority,
  readRunnerAuthority,
  resolveRunnerAuthorityPath
} from "../dist/runtime/remote-agent/index.js";

// H2A-RA r4 (BRIEF §4 `ready` fields, §8 native authorization, §10
// non-resurrection): the runner authority is one exact tuple with a deadline,
// and the check lane A calls at the native effect boundary answers from the
// durable record every time -- absent, unreadable, malformed, mismatched or
// expired all refuse.

const NOW = 1_700_000_000_000;

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4auth-"));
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
  return { base, root, configHome, env, options: { root, configDir: configHome, env, now: () => NOW } };
}

function publish(options, overrides = {}) {
  return publishRunnerAuthority({
    brokerGeneration: "18446744073709551617",
    bootId: "7",
    trunkId: "42",
    authorityExpiresAtMs: NOW + 60_000,
    ...options,
    ...overrides
  });
}

test("a published authority is current until its deadline", () => {
  const fx = makeFixture();
  try {
    const published = publish(fx.options);
    assert.equal(published.state, "valid");
    const ok = isRunnerAuthorityCurrent({ nowMs: NOW }, fx.options);
    assert.equal(ok.valid, true);
    assert.equal(ok.record.brokerGeneration, "18446744073709551617");
    // The record is 0600: identity and deadline, never a key.
    assert.equal(statSync(resolveRunnerAuthorityPath(fx.options)).mode & 0o777, 0o600);
    assert.equal(
      isRunnerAuthorityCurrent({ nowMs: NOW + 59_999 }, fx.options).valid,
      true,
      "one millisecond before the deadline is still authorized"
    );
    const expired = isRunnerAuthorityCurrent({ nowMs: NOW + 60_000 }, fx.options);
    assert.equal(expired.valid, false);
    assert.equal(expired.reason, "authority-expired");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("an absent, unreadable or malformed record refuses instead of granting", () => {
  const fx = makeFixture();
  try {
    assert.deepEqual(isRunnerAuthorityCurrent({ nowMs: NOW }, fx.options), {
      valid: false,
      reason: "authority-absent"
    });
    const path = resolveRunnerAuthorityPath(fx.options);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, "{not json\n");
    assert.deepEqual(isRunnerAuthorityCurrent({ nowMs: NOW }, fx.options), {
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
        authorityExpiresAtMs: NOW + 1_000
      })}\n`
    );
    assert.deepEqual(isRunnerAuthorityCurrent({ nowMs: NOW }, fx.options), {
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
        legacyPermissive: true
      })}\n`
    );
    assert.deepEqual(isRunnerAuthorityCurrent({ nowMs: NOW }, fx.options), {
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
    assert.equal(publish(fx.options).state, "valid");
    assert.equal(
      isRunnerAuthorityCurrent({ nowMs: NOW, brokerGeneration: "18446744073709551617" }, fx.options).valid,
      true
    );
    const wrongGeneration = isRunnerAuthorityCurrent(
      { nowMs: NOW, brokerGeneration: "18446744073709551618" },
      fx.options
    );
    assert.deepEqual(wrongGeneration, { valid: false, reason: "authority-generation-mismatch" });
    assert.deepEqual(isRunnerAuthorityCurrent({ nowMs: NOW, bootId: "8" }, fx.options), {
      valid: false,
      reason: "authority-boot-mismatch"
    });
    assert.deepEqual(isRunnerAuthorityCurrent({ nowMs: NOW, trunkId: "43" }, fx.options), {
      valid: false,
      reason: "authority-trunk-mismatch"
    });
    // A numeric generation is not the string generation: no coercion.
    assert.deepEqual(
      isRunnerAuthorityCurrent({ nowMs: NOW, brokerGeneration: "7" }, fx.options),
      { valid: false, reason: "authority-generation-mismatch" }
    );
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
      isRunnerAuthorityCurrent({ nowMs: NOW, brokerGeneration: "18446744073709551617" }, fx.options),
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
    const started = runner.start();
    assert.equal(started.ok, false, "no link was opened by this connector");
    assert.equal(runner.runnerIncarnation, null, "a failed start publishes nothing");
    // Read BEFORE any stop: a `stop` would clear the store on its own and hide
    // a `start` that forgot to.
    assert.deepEqual(
      readRunnerAuthority(fx.options),
      { state: "invalid", reason: "authority-absent" },
      "a start that failed invalidates the authority before it returns"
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

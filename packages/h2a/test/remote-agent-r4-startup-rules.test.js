import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  OWNER_ACCESS_WARNING,
  createEmptyCatalogueSource,
  createRemoteUpRunner,
  generateNodeKey,
  nativeCatalogueSid,
  ownerAccessWarningLines,
  productionEnvironmentVariableNames,
  readRemoteControlKillFlag,
  readRunnerAuthority,
  readShareAllowlist,
  runRemoteControlVerb,
  resolveRemoteUpPaths,
  resolveRunnerLockPath,
  resolveShareMode,
  setRemoteControlKillFlag,
  setShareOptIn,
  validateRemoteUpEndpoints,
  withShareGateDecision
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// H2A-RA r4 (BRIEF §3 "Startup rules"): `up` refuses a configuration it cannot
// serve under, before it claims the runner slot — an unusable share mode, a
// mismatched tenant, or an endpoint that is not the trusted WSS one. A previous
// kill flag is never cleared by starting again, and the owner-access warning
// names production-looking variables without ever printing their values.

const MESH = "remote-preprod";
const TENANT = "sentropic";
const ENDPOINT = "wss://remote-preprod.example.invalid/trunk";

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4startup-"));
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
    H2A_REMOTE_SHARE_MODE: "opt-in",
    H2A_REMOTE_MESH_ID: MESH,
    H2A_REMOTE_TENANT_ID: TENANT,
    H2A_REMOTE_ENDPOINT: ENDPOINT,
    H2A_REMOTE_ENROLMENT_REF: "enr-r4startup"
  };
  return { base, root, configDir, env, options: { root, configDir, env } };
}

test("the share mode is opt-in or a refusal, never a permissive default", () => {
  assert.equal(resolveShareMode({ H2A_REMOTE_SHARE_MODE: "opt-in" }), "opt-in");
  // An unset variable is the ordinary case, not a licence: opt-in is the only
  // mode this build implements, and the resolver says so instead of reading a
  // permissive value out of the environment.
  for (const env of [
    {},
    { H2A_REMOTE_SHARE_MODE: "" },
    { H2A_REMOTE_SHARE_MODE: "all" },
    { H2A_REMOTE_SHARE_MODE: "auto" },
    { H2A_REMOTE_SHARE_MODE: "OPT-IN " }
  ]) {
    assert.equal(resolveShareMode(env), "opt-in", `${JSON.stringify(env)} still means opt-in`);
  }
});

test("up validates the tier endpoint, mesh and tenant before claiming anything", () => {
  const ok = { meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT };
  assert.deepEqual(validateRemoteUpEndpoints(ok), { ok: true });

  // Only a well-formed WSS endpoint is acceptable: a plaintext transport, a
  // malformed authority or trailing parameters would all mean the workstation
  // could be talking to something the enrolment never named.
  for (const endpoint of [
    "ws://remote-preprod.example.invalid/trunk",
    "wss://remote-preprod.example.invalid/trunk?tenant=other",
    "wss://remote-preprod.example.invalid/trunk#frag",
    "wss://remote-preprod.example.invalid",
    "wss://user:pw@remote-preprod.example.invalid/trunk",
    "https://remote-preprod.example.invalid/trunk",
    "remote-preprod.example.invalid"
  ]) {
    const refused = validateRemoteUpEndpoints({ ...ok, endpoint });
    assert.equal(refused.ok, false, `${endpoint} must be refused`);
    assert.equal(refused.ok === false && refused.reason, "endpoint-not-trusted");
    assert.equal(
      refused.ok === false && refused.message.includes(endpoint),
      true,
      "the refusal names the configuration value, which is not a secret"
    );
  }

  // Shape alone cannot say which gate is TRUSTED: the enrolment record pins the
  // tier, and the configured values must match it exactly rather than merely
  // parse. A well-formed endpoint on another host or another path is still not
  // the configured one.
  for (const [field, value] of [
    ["endpoint", "wss://evil.example.invalid/trunk"],
    ["endpoint", "wss://remote-preprod.example.invalid/other"],
    ["endpoint", "wss://remote-preprod.example.invalid.evil.invalid/trunk"],
    ["meshId", "remote-preprod-2"],
    ["tenantId", "sentropic-2"]
  ]) {
    const refused = validateRemoteUpEndpoints({ ...ok, [field]: value, enrolled: ok });
    assert.equal(refused.ok, false, `${field}=${value} is not the enrolled tier`);
    assert.equal(refused.ok === false && refused.reason, "endpoint-not-trusted");
  }
  assert.deepEqual(validateRemoteUpEndpoints({ ...ok, enrolled: ok }), { ok: true });

  // Without an enrolment to compare against, shape is all that can be checked.
  for (const endpoint of [
    "wss://evil.example.invalid/trunk",
    "wss://remote-preprod.example.invalid/other"
  ]) {
    assert.deepEqual(validateRemoteUpEndpoints({ ...ok, endpoint }), { ok: true });
  }

  // Mesh and tenant are identifiers, never free text or a path.
  for (const [field, value] of [
    ["meshId", ""],
    ["meshId", "remote preprod"],
    ["meshId", "../other"],
    ["tenantId", ""],
    ["tenantId", "sentropic\n"],
    ["tenantId", "a/b"]
  ]) {
    const refused = validateRemoteUpEndpoints({ ...ok, [field]: value });
    assert.equal(refused.ok, false, `${field}=${JSON.stringify(value)} must be refused`);
    assert.equal(
      refused.ok === false && refused.reason,
      field === "meshId" ? "invalid-mesh-id" : "invalid-tenant-id"
    );
  }
});

test("a missing enrolment is a named refusal, and a bad endpoint is caught before the keyring", () => {
  const fx = makeFixture();
  try {
    const absent = resolveRemoteUpPaths({ configDir: fx.configDir, env: { ...fx.env, H2A_REMOTE_TENANT_ID: "" } });
    assert.equal(absent.ok, false);
    assert.equal(absent.ok === false && absent.reason, "requires-enrolment");
    assert.equal(absent.ok === false && absent.message.includes("H2A_REMOTE_TENANT_ID"), true);

    // No node key yet: the endpoint is validated first, so the operator fixes
    // the configuration error that hides the identity error.
    const badEndpoint = resolveRemoteUpPaths({
      configDir: fx.configDir,
      env: { ...fx.env, H2A_REMOTE_ENDPOINT: "ws://remote-preprod.example.invalid/trunk" }
    });
    assert.equal(badEndpoint.ok, false);
    assert.equal(badEndpoint.ok === false && badEndpoint.reason, "endpoint-not-trusted");

    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    const resolved = resolveRemoteUpPaths({ configDir: fx.configDir, env: fx.env });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.ok === true && resolved.enrolment.endpoint, ENDPOINT);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a previous kill flag is never cleared by starting again", () => {
  const fx = makeFixture();
  try {
    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    assert.equal(
      setShareOptIn({
        ...fx.options,
        sid: nativeCatalogueSid("r4-pre-kill"),
        hostGeneration: "1",
        incarnation: "inc-1"
      }).ok,
      true
    );
    setRemoteControlKillFlag(fx.root);
    assert.equal(readRemoteControlKillFlag(fx.root).kill, true);

    let connected = 0;
    const runner = createRemoteUpRunner({
      ...fx.options,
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
    assert.deepEqual(started, { ok: false, reason: "killed" }, "a killed host refuses start");
    assert.equal(readRemoteControlKillFlag(fx.root).kill, true, "the kill flag survives start()");
    assert.equal(runner.lock, null, "no runner lock handle is claimed");
    assert.equal(existsSync(resolveRunnerLockPath(fx.options)), false, "no runner lock file is created");
    assert.deepEqual(
      readRunnerAuthority(fx.options),
      { state: "invalid", reason: "authority-absent" },
      "no runner authority is published"
    );
    assert.equal(connected, 0, "the transport is never opened");
    const allowlist = readShareAllowlist(fx.options);
    assert.equal(allowlist.ok && allowlist.file.entries.length, 1, "start stopped before touching share state");
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("the owner-access warning names production variables and prints no value", () => {
  const warning = OWNER_ACCESS_WARNING;
  assert.equal(warning.includes("owner"), true, "the warning states that shared sessions keep the owner's access");
  assert.equal(warning.toLowerCase().includes("access"), true);

  const names = productionEnvironmentVariableNames({
    PATH: "/usr/bin",
    PROD_DATABASE_URL: "postgres://user:secret@db.internal/prod",
    STRIPE_SECRET_KEY: "sk_live_do_not_print",
    GITHUB_TOKEN: "ghp_do_not_print",
    QA_FLAG: "1"
  });
  // Names, sorted, deduplicated; never a value.
  assert.deepEqual(names, ["GITHUB_TOKEN", "PROD_DATABASE_URL", "STRIPE_SECRET_KEY"]);
  for (const value of ["sk_live_do_not_print", "ghp_do_not_print", "postgres://user:secret@db.internal/prod"]) {
    assert.equal(names.includes(value), false, "a value is never reported");
  }
});

test("the share gate reads the mode itself instead of trusting its caller", () => {
  // BRIEF §3: `H2A_REMOTE_SHARE_MODE=opt-in` behavior is required. The resolver
  // is total, so the gate's own read is what makes the requirement checkable:
  // it asks the resolver, and a resolver answer other than `opt-in` is a
  // refusal BEFORE any allowance is consulted.
  const asked = [];
  const gate = withShareGateDecision(
    {
      configDir: join(process.env.TMPDIR ?? "/nonexistent", "r4-gate-mode"),
      env: { H2A_REMOTE_SHARE_MODE: "all" },
      sid: nativeCatalogueSid("h2a-ra-gate-mode"),
      hostGeneration: "gen-1",
      incarnation: "inc-1"
    },
    () => {
      throw new Error("the effect must not run under a mode this build does not implement");
    },
    {
      resolveMode: (env) => {
        asked.push(env ?? {});
        return "all";
      }
    }
  );
  assert.deepEqual(gate, { allowed: false, reason: "share-mode-not-opt-in" });
  assert.equal(asked.length, 1, "the gate consults the resolver exactly once");
});

test("up compares the configured tier with the pinned enrolment before the keyring", () => {
  const fx = makeFixture();
  try {
    const enrolled = { meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT };
    const drifted = resolveRemoteUpPaths({
      configDir: fx.configDir,
      env: { ...fx.env, H2A_REMOTE_ENDPOINT: "wss://remote-preprod-other.example.invalid/trunk" },
      enrolled
    });
    assert.equal(drifted.ok, false);
    assert.equal(
      drifted.ok === false && drifted.reason,
      "endpoint-not-trusted",
      "a well-formed endpoint on another host is not the enrolled gate"
    );
    // The refusal names the configured value and the enrolled one, and still
    // happens before the keyring exists: the operator fixes config, not identity.
    assert.equal(drifted.ok === false && drifted.message.includes(ENDPOINT), true);
    assert.equal(drifted.ok === false && drifted.message.includes("H2A_REMOTE_ENDPOINT"), true);

    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present");
    assert.deepEqual(
      resolveRemoteUpPaths({ configDir: fx.configDir, env: fx.env, enrolled }).ok,
      true,
      "the configured tier is the enrolled one"
    );
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("only an interactive reactivation lifts a kill, and nothing else does", () => {
  const fx = makeFixture();
  try {
    setRemoteControlKillFlag(fx.root);
    assert.equal(readRemoteControlKillFlag(fx.root).kill, true);

    // Starting again, reconnecting or a fresh authority never clears it.
    const runner = createRemoteUpRunner({ ...fx.options, connector: { connect: () => ({ close: () => undefined }) } });
    assert.deepEqual(runner.start(), { ok: false, reason: "killed" });
    assert.equal(readRemoteControlKillFlag(fx.root).kill, true);

    // Reactivation is a gated verb: no TTY, or no typed confirmation, refuses
    // BEFORE the flag is touched.
    for (const attempt of [
      { isInteractive: false, confirm: "reactivate" },
      { isInteractive: true },
      { isInteractive: true, confirm: "kill" }
    ]) {
      const refused = runRemoteControlVerb("reactivate", {
        root: fx.root,
        configDir: fx.configDir,
        env: { ...fx.env },
        ...attempt
      });
      assert.equal(refused.ok, false, `${JSON.stringify(attempt)} is not an interactive reactivation`);
      assert.equal(refused.ok === false && refused.reason, "terminal-gate");
      assert.equal(readRemoteControlKillFlag(fx.root).kill, true, "the flag survives a refused reactivation");
    }

    // The confirmed interactive reactivation is the one path that lifts it, and
    // it reports that it did.
    const lifted = runRemoteControlVerb("reactivate", {
      root: fx.root,
      configDir: fx.configDir,
      env: { ...fx.env },
      isInteractive: true,
      confirm: "reactivate"
    });
    assert.equal(lifted.ok, true);
    assert.equal(lifted.ok === true && lifted.killCleared, true);
    assert.equal(readRemoteControlKillFlag(fx.root).kill, false);

    // A second reactivation is honest about there being nothing to lift.
    const again = runRemoteControlVerb("reactivate", {
      root: fx.root,
      configDir: fx.configDir,
      env: { ...fx.env },
      isInteractive: true,
      confirm: "reactivate"
    });
    assert.equal(again.ok === true && again.killCleared, false);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("a fresh up prints the owner-access warning with production NAMES only", () => {
  const fx = makeFixture();
  try {
    const env = {
      ...fx.env,
      PROD_DATABASE_URL: "postgres://owner:do-not-print@db.internal/prod",
      AWS_SECRET_ACCESS_KEY: "do-not-print-either"
    };
    const lines = ownerAccessWarningLines(env);
    assert.equal(lines[0], OWNER_ACCESS_WARNING, "the warning leads");
    assert.equal(lines.length, 2);
    assert.equal(lines[1].includes("AWS_SECRET_ACCESS_KEY"), true);
    assert.equal(lines[1].includes("PROD_DATABASE_URL"), true);
    for (const value of ["do-not-print", "postgres://owner", "db.internal"]) {
      assert.equal(lines.join("\n").includes(value), false, "a value is never printed");
    }

    // An environment with nothing production-looking prints the warning alone.
    assert.deepEqual(ownerAccessWarningLines({ PATH: "/usr/bin" }), [OWNER_ACCESS_WARNING]);

    // `up` carries those lines on its result; `down` does not, because nothing
    // is being shared.
    const up = runRemoteControlVerb("up", {
      root: fx.root,
      configDir: fx.configDir,
      env,
      isInteractive: true,
      confirm: "up"
    });
    assert.equal(up.ok, true);
    assert.deepEqual(up.ok === true && up.warning, lines);
    const down = runRemoteControlVerb("down", { root: fx.root, configDir: fx.configDir, env });
    assert.equal(down.ok === true && down.warning, undefined);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

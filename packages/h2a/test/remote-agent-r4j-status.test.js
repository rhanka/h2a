import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  readRemoteControlStatus,
  readRemoteControlKillFlag,
  remoteControlStatusLine,
  runRemoteControlVerb,
  setRemoteControlKillFlag,
  setShareOptIn,
  disableRemoteControlServing,
  enableRemoteControlServing
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { publishRunnerAuthority } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { resolveNodeKeyDir } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/keyring";

// H2A-RA r4 (BRIEF §3 `h2a remote status`): the status line reports the runner
// and link state, the share identities, the kill state and the local
// enforcement/acknowledgement state -- and never a secret. The Ed25519 private
// key, the share revision and every environment VALUE stay off the output; only
// production-looking environment variable NAMES are ever listed.

const NOW = 1_700_000_000_000;
const BOOT_MS = 4_000_000;

function makeFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4j-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const home = join(base, "home");
  for (const dir of [root, configHome, home]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_REMOTE_MESH_ID: "remote-preprod",
    H2A_REMOTE_TENANT_ID: "sentropic",
    H2A_REMOTE_ENDPOINT: "wss://remote-preprod.example.invalid/trunk",
    H2A_REMOTE_ENROLMENT_REF: "enrol-test"
  };
  const options = { root, configDir: configHome, env, now: () => NOW, readBootMs: () => BOOT_MS };
  return { base, root, configHome, home, env, options };
}

const SHARE = {
  sid: "n-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  hostGeneration: "3",
  incarnation: "inc-1"
};

function storeShares(fx, entries) {
  mkdirSync(join(fx.root, "remote-control"), { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const res = setShareOptIn({ ...entry, configDir: fx.configHome, env: fx.env, now: () => NOW });
    assert.equal(res.ok, true, `opt-in ${entry.sid}`);
  }
}

test("status reports the runner, link, share identities and kill state without a secret", (t) => {
  const fx = makeFixture();
  t.after(() => rmSync(fx.base, { recursive: true, force: true }));
  storeShares(fx, [SHARE]);
  writeFileSync(
    join(fx.root, "remote-control", "link-status.json"),
    `${JSON.stringify({ state: "serving", linkGeneration: 4, updatedAt: NOW })}\n`,
    { mode: 0o600 }
  );
  // A runner that owns the slot and published its authority: the status names
  // both, and the runner incarnation comes from the authority record itself.
  const lockOwner = { pid: 4242, hostname: "workstation", startedAt: "2026-12-08T00:00:00.000Z", token: "runner-token" };
  // The lock and the keyring share the keyring directory (BRIEF §3).
  const keyringDir = resolveNodeKeyDir({ configDir: fx.configHome, env: fx.env });
  mkdirSync(keyringDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(keyringDir, ".runner.lock"), `${JSON.stringify(lockOwner)}\n`, {
    mode: 0o600
  });
  publishRunnerAuthority({
    ...fx.options,
    brokerGeneration: "7",
    bootId: "11",
    trunkId: "13",
    runnerIncarnation: "runner-token",
    authorityExpiresAtMs: NOW + 60_000,
    serverNowMs: NOW
  });

  const status = readRemoteControlStatus(fx.options);
  assert.equal(status.runner.owned, true);
  assert.equal(status.runner.owner?.pid, 4242);
  assert.equal(status.runner.incarnation, "runner-token");
  assert.equal(status.link?.state, "serving");
  assert.equal(status.kill.killed, false);
  assert.equal(status.enforcement, "committed");
  assert.equal(status.shares.length, 1);
  assert.equal(status.shares[0].sid, SHARE.sid);
  assert.equal(status.shares[0].hostGeneration, "3");
  assert.equal(status.shares[0].incarnation, "inc-1");
  // The share revision identifies a revision; it is not the revision value.
  assert.equal(status.shares[0].hasShareRevision, true);
  assert.equal(status.shares[0].shareRevision, undefined);

  const line = remoteControlStatusLine(status);
  assert.doesNotMatch(line, /runner-token|inc-1|n-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/);
  assert.doesNotMatch(line, /BEGIN [A-Z ]*PRIVATE KEY|ed25519/i);
});

test("status separates an absent runner from a running one and reports a kill", (t) => {
  const fx = makeFixture();
  t.after(() => rmSync(fx.base, { recursive: true, force: true }));
  const idle = readRemoteControlStatus(fx.options);
  assert.equal(idle.runner.owned, false);
  assert.equal(idle.runner.owner, null);
  assert.equal(idle.shares.length, 0);
  assert.equal(idle.kill.killed, false);

  setRemoteControlKillFlag(fx.root);
  const killed = readRemoteControlStatus(fx.options);
  assert.equal(killed.kill.killed, true);
  assert.equal(killed.kill.byFile, true);
  assert.equal(killed.enforcement, "committed");
  assert.equal(readRemoteControlKillFlag(fx.root).kill, true);
});

test("status reports unconfirmed cleanup as its own enforcement state", (t) => {
  const fx = makeFixture();
  t.after(() => rmSync(fx.base, { recursive: true, force: true }));
  // The latch a failed acknowledgement writes is what `status` must surface.
  disableRemoteControlServing(fx.root, NOW);
  const status = readRemoteControlStatus(fx.options);
  assert.equal(status.enforcement, "committed-cleanup-unconfirmed");
  assert.match(remoteControlStatusLine(status), /cleanup-unconfirmed/);
  // A fresh interactive `up` clears the latch; `status` must then say so.
  enableRemoteControlServing(fx.root, NOW);
  assert.equal(readRemoteControlStatus(fx.options).enforcement, "committed");
});

test("status lists production-looking env NAMES only, never their values", (t) => {
  const fx = makeFixture();
  t.after(() => rmSync(fx.base, { recursive: true, force: true }));
  const env = { ...fx.env, PROD_GITHUB_TOKEN: "ghp_supersecret", DATABASE_URL: "postgres://secret" };
  const status = readRemoteControlStatus({ ...fx.options, env });
  assert.deepEqual([...status.productionEnvironmentNames], ["DATABASE_URL", "PROD_GITHUB_TOKEN"]);
  const line = remoteControlStatusLine(status);
  assert.doesNotMatch(line, /ghp_supersecret|postgres:\/\/secret/);
});

test("the status verb answers with the same report", (t) => {
  const fx = makeFixture();
  t.after(() => rmSync(fx.base, { recursive: true, force: true }));
  storeShares(fx, [SHARE]);
  const result = runRemoteControlVerb("status", { ...fx.options, env: fx.env });
  assert.equal(result.ok, true);
  assert.equal(result.status?.shares.length, 1);
  assert.equal(result.status?.runner.owned, false);
});

test("the runner lock lives beside the keyring it guards, and status reads that one", (t) => {
  const fx = makeFixture();
  t.after(() => rmSync(fx.base, { recursive: true, force: true }));
  // BRIEF §3: "exactly one runner owns the active keyring/runner lock". The two
  // must therefore be one exclusive claim on one directory, not two records in
  // two places: status reads the slot the keyring was written under.
  const keyringDir = resolveNodeKeyDir({ configDir: fx.configHome, env: fx.env });
  mkdirSync(join(keyringDir, "keyring"), { recursive: true, mode: 0o700 });
  const owner = { pid: 5151, hostname: "workstation", startedAt: "2026-12-08T00:00:00.000Z", token: "runner-2" };
  writeFileSync(join(keyringDir, ".runner.lock"), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  // A stale record under the wrong directory must not be mistaken for the slot.
  mkdirSync(join(fx.configHome, "remote-control"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(fx.configHome, "remote-control", ".runner.lock"),
    `${JSON.stringify({ ...owner, pid: 9999 })}\n`,
    { mode: 0o600 }
  );
  const status = readRemoteControlStatus(fx.options);
  assert.equal(status.runner.owner?.pid, 5151, "status reads the keyring-scoped lock");
});

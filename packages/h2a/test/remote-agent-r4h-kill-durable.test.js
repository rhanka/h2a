import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  nativeCatalogueSid,
  readRemoteControlKillFlag,
  readShareAllowlist,
  remoteControlDurableKill,
  setRemoteControlKillFlag,
  setShareOptIn,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// R4-h (BRIEF r4 §9): a kill commits a durable local flag around an atomic
// replacement (file fsync + directory fsync), then releases every share. Only
// once the flag AND the deny state are confirmed does it answer `bye`. A disk
// that cannot persist, or a deny that cannot be confirmed, stays fail-closed
// and answers no success `bye`. Nothing here reaches a real broker or a real
// workstation agent.

function makeFixture() {
  const base = mkdtempSync(join(process.env.TMPDIR, "r4h-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const configDir = join(configHome, "sentropic", "h2a");
  for (const dir of [root, configHome, configDir, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1"
  };
  return { base, root, configHome, configDir, env, options: { root, configDir, env } };
}

function readShareAllowlistEntries(options) {
  const read = readShareAllowlist(options);
  assert.equal(read.ok, true, JSON.stringify(read));
  return read.file.entries.length;
}

function optInOne(fx) {
  const sid = nativeCatalogueSid("h2a-r4h-session");
  writeCatalogueIdsIndex([sid], fx.options);
  assert.equal(
    setShareOptIn({ sid, hostGeneration: "gen-r4h", incarnation: "inc-r4h", ...fx.options }).ok,
    true
  );
  return sid;
}

test("R4-h kill: the flag is written 0600 through an atomic replacement", () => {
  const fx = makeFixture();
  try {
    const file = setRemoteControlKillFlag(fx.root);
    const st = statSync(file);
    assert.equal(st.mode & 0o777, 0o600, "the kill flag is private");
    assert.equal(statSync(join(fx.root, "remote-control")).mode & 0o777, 0o700);
    assert.equal(readRemoteControlKillFlag(fx.root).kill, true);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).at !== undefined, true);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-h kill: the durable kill commits the flag, revokes every share, then answers bye", () => {
  const fx = makeFixture();
  try {
    const sid = optInOne(fx);
    const result = remoteControlDurableKill(fx.root, fx.options);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.flagWritten, true);
    assert.equal(result.denyConfirmed, true);
    // The bye is emitted ONLY after both the flag and the deny are confirmed.
    assert.deepEqual(result.bye, { t: "bye", ch: 0, reason: "killed" });
    assert.equal(result.byeAfterFlagAndDeny, true);

    // The deny really committed: a second kill finds nothing left to revoke.
    const again = remoteControlDurableKill(fx.root, fx.options);
    assert.equal(again.ok, true);
    assert.equal(again.revoked, 0);
    assert.equal(readRemoteControlKillFlag(fx.root).kill, true, "the flag survives a repeated kill");
    void sid;
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("R4-h kill: an unwritable root stays fail-closed and answers no success bye", () => {
  const fx = makeFixture();
  try {
    optInOne(fx);
    // A regular file where `remote-control/` must be created: `mkdir` cannot
    // succeed, so the flag can never be made durable.
    const blockedRoot = join(fx.root, "blocked-root");
    mkdirSync(blockedRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(blockedRoot, "remote-control"), "not a directory\n", "utf8");

    const result = remoteControlDurableKill(blockedRoot, fx.options);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.flagWritten, false);
    assert.equal(result.bye, undefined, "no success bye without a confirmed durable flag");
    // Fail-closed: the reason is stated, never a claimed success.
    assert.equal(result.reason, "durable-flag-unconfirmed");
    // The shares are withdrawn anyway: access ends now, and the error above says
    // that the kill will not survive a restart.
    assert.equal(readShareAllowlistEntries(fx.options), 0);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

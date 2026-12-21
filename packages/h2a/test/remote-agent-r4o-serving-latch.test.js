import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  disableRemoteControlServing,
  readRemoteControlServingState,
  runRemoteControlVerb
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

// REVUE PR #691, P2-1:
//
//   "`enableRemoteControlServing` est exporté et n'est appelé nulle part. Une
//   fois le latch posé, rien ne le lève [...] Deux options, à trancher
//   explicitement : soit l'entrée `up` réellement interactive appelle
//   `enableRemoteControlServing` après avoir vérifié le déni natif, soit le
//   latch est documenté comme définitif et `status` doit alors dire COMMENT le
//   lever."
//
// Both halves are taken, in the order the review states them: `up` is the
// return path (proved in the r4k wiring test), and `status` names it, so an
// operator reading a latched workstation learns the one command that clears it
// instead of deleting the file by hand. This test drives the production
// `status` verb and asserts the ANSWER, not the module.

const NOW = 1_700_000_000_000;

function fixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "r4o-"));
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
    H2A_REMOTE_SHARE_MODE: "opt-in"
  };
  return { base, root, configDir: configHome, env, options: { root, configDir: configHome, env } };
}

function status(fx) {
  const result = runRemoteControlVerb("status", {
    root: fx.root,
    configDir: fx.configDir,
    env: fx.env
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.notEqual(result.status, undefined, "status built a report");
  return result;
}

test("P2-1: a latched runner is reported with the command that lifts it", () => {
  const fx = fixture();
  try {
    disableRemoteControlServing(fx.root, NOW);
    assert.equal(readRemoteControlServingState(fx.root).serving, false, "the latch is up");

    const result = status(fx);
    const serving = result.status.serving;
    assert.equal(serving.serving, false, "status says the runner is latched");
    assert.equal(serving.reason, "revocation-ack-unconfirmed");
    // The review's requirement: `status` must say HOW. Not "a fresh up is
    // needed" in prose, but the command an operator can paste.
    assert.equal(serving.returnPath, "h2a remote up --confirm up");
    assert.equal(result.line.includes("serving=latched"), true, result.line);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

test("P2-1: an unlatched runner reports no return path to follow", () => {
  const fx = fixture();
  try {
    // Nothing was ever latched: the file does not exist.
    const result = status(fx);
    assert.equal(result.status.serving.serving, true);
    assert.equal(result.status.serving.returnPath, null, "there is nothing to lift");
    assert.equal(result.line.includes("serving=serving"), true, result.line);
  } finally {
    rmSync(fx.base, { recursive: true, force: true });
  }
});

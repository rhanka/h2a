import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  readRemoteControlServingState,
  resolveShareServingStatePath
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/serving-state";
import { stopDetachedRunner } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-detached";

// REVUE DELTA PR #691, tour 3, point 3 (fail-closed when the runner is out of
// reach) -- the review's one-line fix: "sur `!stopped`, appeler
// `disableRemoteControlServing(options.root)` avant de rendre. C'est deja le
// comportement de `off` en timeout et ca ne coute rien."
//
// The hole it closes: `down` and `kill` already retire the shares and the
// runner authority durably, so the EFFECT gate is closed. The SERVING LATCH is
// a second, independent gate -- a signal that `up` is required again -- and
// nothing was closing it when the stop could not be confirmed. A socket bound
// somewhere this client does not look (a second config dir, a rotated runtime
// root, a `down` typed after the record moved) therefore produced
// `stopped: false` while the workstation kept serving.
//
// The observable is the latch FILE, because that is what `on` and the native
// host read afterwards.

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r53-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home"), join(base, "run")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return {
    base,
    root,
    configDir: join(configHome, "sentropic", "h2a"),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(base, "home"),
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      XDG_RUNTIME_DIR: join(base, "run"),
      H2A_ROOT: root
    },
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

test("r53: a stop nobody confirmed still closes the serving latch", async () => {
  const fx = fixture();
  try {
    // No runner record at all: the verb cannot reach the runner, so it cannot
    // confirm anything. `stopped: false` is the honest answer, and the latch
    // must be closed anyway -- an operator who typed `kill` must not be left
    // with a workstation that could still serve.
    const outcome = await stopDetachedRunner({ ...fx, reason: "kill", timeoutMs: 50 });
    assert.equal(outcome.stopped, false, JSON.stringify(outcome));
    assert.equal(outcome.via, "none", JSON.stringify(outcome));

    const state = readRemoteControlServingState(fx.root);
    assert.equal(state.serving, false, `the latch must be closed; got ${JSON.stringify(state)}`);
    assert.equal(state.requiresFreshUp, true, "only a fresh interactive `up` may reopen it");
    assert.ok(
      resolveShareServingStatePath(fx.root).length > 0,
      "the latch is a file the next `on` reads"
    );
  } finally {
    fx.dispose();
  }
});

test("r53: an OPEN latch is closed too, not merely a missing one", async () => {
  const fx = fixture();
  try {
    // The first test starts from an absent latch, which is the "never set" case.
    // This one starts from an EXPLICITLY OPEN latch, so it pins that the fix
    // OVERWRITES a decision rather than only creating a file. A workstation
    // that was serving when the unconfirmed stop arrived is exactly the state
    // `down` must be able to leave.
    const latch = resolveShareServingStatePath(fx.root);
    mkdirSync(join(fx.root, "remote-control"), { recursive: true, mode: 0o700 });
    writeFileSync(
      latch,
      `${JSON.stringify({
        version: 1,
        serving: true,
        reason: null,
        updatedAt: new Date(0).toISOString(),
        requiresFreshUp: false
      })}\n`,
      { mode: 0o600 }
    );
    assert.equal(readRemoteControlServingState(fx.root).serving, true, "the premise: it was serving");

    const outcome = await stopDetachedRunner({ ...fx, reason: "down", timeoutMs: 50 });
    assert.equal(outcome.stopped, false, JSON.stringify(outcome));
    assert.equal(readRemoteControlServingState(fx.root).serving, false, "an open latch must be closed");
  } finally {
    fx.dispose();
  }
});

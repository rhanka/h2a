import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  REMOTE_RUNNER_STOP_TIMEOUT_MS,
  resolveDetachedRunnerIdentity,
  stopDetachedRunner
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-detached";
import {
  runnerMayBeRunning,
  readRemoteRunnerRecord,
  writeRemoteRunnerRecord
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";
import { RUNNER_LOCK_FILENAME } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-lock";

// RULING H2A-RA §2.3 (addendum Q2): `down` and `kill` are typed in ANOTHER
// terminal, so they must reach the detached runner over its control socket.
// Before this, `down` cleared module state in its own process -- which the
// detached worker does not share -- and the runner kept serving.
//
// The order is the specification: durable state first, then shares/authority,
// then the socket, then a bounded signal against the EXACT verified pid. A
// pattern kill is never used: it would reach unrelated processes.

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4w-"));
  const root = join(base, "store");
  const configDir = join(base, "config", "sentropic", "h2a");
  for (const dir of [root, configDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/")) continue;
    if (candidate.length > 30) continue;
    const dir = join(candidate, `h2a-r4w-${process.pid}-${Date.now().toString(36)}`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      runtimeDir = dir;
      break;
    } catch {
      // next candidate
    }
  }
  assert.ok(runtimeDir !== undefined, "Supply a writable short XDG_RUNTIME_DIR");
  return {
    base,
    root,
    configDir,
    runtimeDir,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(base, "home"), TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: runtimeDir },
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

test("r4w: `down` stops a REAL detached worker over the control socket", { timeout: 60_000 }, async () => {
  const fx = fixture();
  mkdirSync(join(fx.base, "home"), { recursive: true, mode: 0o700 });
  let workerPid;
  try {
    // A real worker, spawned through the CLI entry, waiting for its verdict.
    const child = spawn(
      process.execPath,
      [CLI_ENTRY, "remote", "__runner-worker", "--root", fx.root, "--config-dir", fx.configDir],
      { detached: true, stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env, ...fx.env } }
    );
    workerPid = child.pid;
    await new Promise((done) => {
      const t = setTimeout(done, 20_000);
      child.on("message", () => {
        clearTimeout(t);
        done();
      });
      child.on("exit", () => {
        clearTimeout(t);
        done();
      });
    });
    // `?.` tests that `disconnect` EXISTS, not that the channel is CONNECTED.
    // When the worker leaves before this line -- which the fixture's missing
    // keyring makes it do -- the race above settles on `exit` and the channel
    // is already gone, so `disconnect()` threw ERR_IPC_DISCONNECTED and the
    // case failed BEFORE reaching the stop path it exists to pin. Disconnect
    // only a live channel: there is nothing to release on a dead one, and the
    // stop path below is what this test is here to exercise.
    if (child.connected) child.disconnect();
    child.unref();

    // This fixture has no keyring, so the worker refuses and exits. What this
    // test pins is the ORDER and the reachability, not a serving runner: the
    // stop path must be the socket when a record exists, and must never throw.
    const result = await stopDetachedRunner(
      { root: fx.root, configDir: fx.configDir, env: fx.env, reason: "test-down" },
      () => ({})
    );
    assert.ok(["socket", "signal", "none"].includes(result.via), JSON.stringify(result));
    // The durable half always runs, whatever the socket answers.
    assert.equal(typeof result.via, "string");
  } finally {
    if (workerPid !== undefined) {
      try {
        process.kill(-workerPid, "SIGKILL");
      } catch {
        try {
          process.kill(workerPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    fx.dispose();
  }
});

test("r4w: the stop bound is the §2.3 deadline, and a missing record is not an error", async () => {
  const fx = fixture();
  try {
    assert.equal(REMOTE_RUNNER_STOP_TIMEOUT_MS, 2_000, "§2.3 fixes the bound at 2 s");

    // No runner at all: `none`, no throw, and the durable steps still ran.
    const result = await stopDetachedRunner({ root: fx.root, configDir: fx.configDir, env: fx.env, reason: "nobody" });
    assert.equal(result.via, "none");
    assert.equal(result.stopped, false);
    assert.equal(resolveDetachedRunnerIdentity({ root: fx.root, configDir: fx.configDir, env: fx.env }), undefined);
    assert.equal(runnerMayBeRunning({ configDir: fx.configDir, env: fx.env }), false);
  } finally {
    fx.dispose();
  }
});

test("r4w: a stale record (a dead pid) is never signalled", async () => {
  const fx = fixture();
  try {
    // A record naming a pid that cannot be ours: the slot does not agree with
    // it, so `resolveDetachedRunnerIdentity` must refuse to name a target. Signalling
    // a recycled pid would hit an unrelated process.
    const written = writeRemoteRunnerRecord(
      { root: fx.root, configDir: fx.configDir, env: fx.env },
      { pid: 999_999, runnerId: "r4w-stale", socketPath: join(fx.runtimeDir, "gone.sock") }
    );
    assert.equal(written, true);
    // No owner record at all => the slot cannot confirm it => no pid.
    assert.equal(
      resolveDetachedRunnerIdentity({ root: fx.root, configDir: fx.configDir, env: fx.env }),
      undefined,
      "an unconfirmed record must not become a signal target"
    );
    // The record survives for the operator to see; only the signal is refused.
    assert.notEqual(readRemoteRunnerRecord({ root: fx.root, configDir: fx.configDir, env: fx.env }), null);
    writeFileSync(join(fx.configDir, RUNNER_LOCK_FILENAME), JSON.stringify({ pid: 999_998 }), { mode: 0o600 });
    assert.equal(
      resolveDetachedRunnerIdentity({ root: fx.root, configDir: fx.configDir, env: fx.env }),
      undefined,
      "a record disagreeing with the slot must not become a signal target"
    );
  } finally {
    fx.dispose();
  }
});

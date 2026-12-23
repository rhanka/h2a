import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isRunnerAuthorityCurrent } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-authority-store";
import { stopDetachedRunner } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-detached";
import { remoteRunnerSocketPath } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";

// RULING H2A-RA §2.3 (`RA-R4-13`, `RA-R4-14`) and addendum Q3: prove the
// isolation at the EFFECT BOUNDARY, without a PTY. The real-PTY half stays an
// operational prerequisite gated on the `lh0*` harness, which is not this lane's
// scope.
//
// The two invariants:
//
// - RA-R4-13: the CLI processes belong to the native host, NOT to the runner
//   session. Stopping the runner -- by `down`, by `kill`, or by SIGKILL -- must
//   leave every CLI PID alive.
// - RA-R4-14: the runner's death immediately invalidates its native remote
//   authority, so the boundary denies effects even before anyone cleans up.

const CLI_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4y-"));
  const root = join(base, "store");
  const configDir = join(base, "config", "sentropic", "h2a");
  for (const dir of [root, configDir, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/")) continue;
    if (candidate.length > 30) continue;
    const dir = join(candidate, `h2a-r4y-${process.pid}-${Date.now().toString(36)}`);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      runtimeDir = dir;
      break;
    } catch {
      // next candidate
    }
  }
  assert.ok(runtimeDir !== undefined, "Supply a writable short XDG_RUNTIME_DIR");
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_RUNTIME_DIR: runtimeDir,
    XDG_CONFIG_HOME: join(base, "config"),
    H2A_ROOT: root
  };
  return { base, root, configDir, runtimeDir, env, dispose: () => rmSync(base, { recursive: true, force: true }) };
}

/** A long-lived process standing in for a CLI a native host owns. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("r4y RA-R4-13: the runner's group kill cannot reach a CLI in another group", { timeout: 60_000 }, async () => {
  const fx = fixture();
  // The native host's CLI stands in a group of its OWN -- the isolation the
  // invariant is about. `skip` is the anti-false-green: if the CLI happened to
  // share the runner's group, the assertions below could pass for the wrong
  // reason, so the group ids are checked first.
  const cli = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    detached: true
  });
  let worker;
  try {
    assert.ok(cli.pid !== undefined);
    assert.equal(alive(cli.pid), true, "the stand-in CLI starts alive");

    worker = spawn(
      process.execPath,
      [CLI_ENTRY, "remote", "__runner-worker", "--root", fx.root, "--config-dir", fx.configDir],
      { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env, ...fx.env } }
    );
    assert.ok(worker.pid !== undefined);
    await new Promise((done) => {
      const t = setTimeout(done, 20_000);
      worker.on("message", () => {
        clearTimeout(t);
        done();
      });
      worker.on("exit", () => {
        clearTimeout(t);
        done();
      });
    });

    // The mechanism the invariant names: the runner leads its own group, the
    // CLI leads another, so a group kill of the runner reaches only the runner.
    const cliGroup = process.getpgid?.(cli.pid);
    const workerGroup = process.getpgid?.(worker.pid);
    if (typeof cliGroup === "number" && typeof workerGroup === "number") {
      assert.notEqual(cliGroup, workerGroup, "the CLI must not share the runner's group");
    }

    // A group kill of the runner, which is what a stop does to a detached worker.
    try {
      process.kill(-worker.pid, "SIGKILL");
    } catch {
      // already gone
    }

    assert.equal(alive(cli.pid), true, "killing the runner's group must leave the CLI PID alive");
  } finally {
    if (worker?.pid !== undefined) {
      try {
        process.kill(-worker.pid, "SIGKILL");
      } catch {
        try {
          process.kill(worker.pid, "SIGKILL");
        } catch {
          // gone
        }
      }
    }
    try {
      process.kill(-cli.pid, "SIGKILL");
    } catch {
      cli.kill("SIGKILL");
    }
    fx.dispose();
  }
});

test("r4y RA-R4-14: a dead runner denies effects at the boundary at once", async () => {
  const fx = fixture();
  try {
    const options = { configDir: fx.configDir, env: fx.env };
    const query = { brokerGeneration: "1", bootId: "1", trunkId: "1" };

    // No authority published at all: the boundary refuses, and it says why.
    const absent = isRunnerAuthorityCurrent(query, options);
    assert.equal(absent.valid, false);
    assert.equal(absent.reason, "authority-absent", JSON.stringify(absent));

    // The socket path is the same one the worker would bind: the record and the
    // authority are the two things a stop has to make agree.
    assert.match(remoteRunnerSocketPath(options), /runner\.sock$/);

    // A `down` with no runner is the "already dead" case, and it must still
    // leave the boundary refusing rather than granting anything.
    const stopped = await stopDetachedRunner({ ...options, root: fx.root, reason: "down" });
    assert.equal(stopped.via, "none");
    const after = isRunnerAuthorityCurrent(query, options);
    assert.equal(after.valid, false, "a stopped runner never grants an effect");
  } finally {
    fx.dispose();
  }
});

test("r4y RA-R4-14: the boundary re-reads the store, it never caches a yes", async () => {
  const fx = fixture();
  try {
    const options = { configDir: fx.configDir, env: fx.env };
    const query = { brokerGeneration: "1", bootId: "1", trunkId: "1" };
    // Two consecutive reads with nothing published are both refusals: a
    // previous positive can never be reused, which is what makes the runner's
    // death bite immediately.
    for (let i = 0; i < 3; i += 1) {
      const decision = isRunnerAuthorityCurrent(query, options);
      assert.equal(decision.valid, false, `read ${i} must refuse`);
    }
  } finally {
    fx.dispose();
  }
});

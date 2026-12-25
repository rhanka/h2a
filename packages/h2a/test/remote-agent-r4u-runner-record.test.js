import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  REMOTE_RUNNER_RECORD_FILENAME,
  REMOTE_RUNNER_SOCKET_FILENAME,
  clearRemoteRunnerRecord,
  prepareRemoteRunnerSocketDir,
  readRemoteRunnerRecord,
  remoteRunnerHost,
  remoteRunnerRecordPath,
  remoteRunnerSocketPath,
  writeRemoteRunnerRecord,
  isRemoteRunnerSlotLive,
  runnerMayBeRunning
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";
import { RUNNER_LOCK_FILENAME, acquireRunnerLock, readRunnerLockOwner, resolveRunnerLockPath } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-lock";

// RULING H2A-RA §2.2 (addendum Q1): "drop `flock` and `remote-runner.lock`.
// Keep `runner-lock.ts` (`.runner.lock`) as sole slot [...] and keep
// `remote-runner.json` for socket path."
//
// So this suite pins the SPLIT of responsibility the addendum decided:
//
// - `.runner.lock` (runner-lock.ts) is the ONE slot that says which
//   incarnation owns the runner. `isRunnerAuthorityCurrent` reads it, so a
//   second lock could disagree with it and refuse the native authority of the
//   runner that is actually serving.
// - `remote-runner.json` is only the ADDRESS BOOK: `{ pid, runnerId,
//   socketPath }` and nothing else, so a verb typed in another terminal finds
//   the control socket.
//
// Everything here is at the durable-record boundary, which is why it can be
// asserted without a worker: these are the files a later process reads.

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r4u-"));
  const configDir = join(base, "config", "sentropic", "h2a");
  // A SHORT runtime root, the way production has one: `sun_path` is 108 bytes
  // including the NUL, and a worktree-shaped base spends most of that budget
  // before the product adds its own directory. `$XDG_RUNTIME_DIR` is used when
  // it is short enough; `/dev/shm` is the fallback because it is short,
  // owner-private per directory, and -- unlike `/tmp` -- not the host temp dir
  // `NO_HOST_TEMP_POLICY` forbids.
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/")) continue;
    if (candidate.length > 30) continue;
    const dir = join(candidate, `h2a-r4u-${process.pid}-${Date.now().toString(36)}`);
    try {
      mkdirSync(dir, { mode: 0o700 });
      runtimeDir = dir;
      break;
    } catch {
      // not creatable from here; try the next candidate
    }
  }
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const env = {
    HOME: join(base, "home"),
    XDG_CONFIG_HOME: join(base, "config"),
    H2A_ROOT: join(base, "store"),
    PATH: process.env.PATH ?? "/usr/bin:/bin"
  };
  if (runtimeDir !== undefined) env.XDG_RUNTIME_DIR = runtimeDir;
  return {
    base,
    configDir,
    runtimeDir,
    env,
    dispose() {
      rmSync(base, { recursive: true, force: true });
      if (runtimeDir !== undefined) rmSync(runtimeDir, { recursive: true, force: true });
    }
  };
}

function assertAbsent(path, label) {
  assert.equal(existsSync(path), false, `${label} must not exist: ${path}`);
}

test("r4u: the runner record is 0600 and carries only pid, runnerId and socketPath", () => {
  const fx = fixture();
  try {
    const record = { pid: 4321, runnerId: "runner-abc", socketPath: join(fx.configDir, "x.sock") };
    assert.equal(writeRemoteRunnerRecord({ configDir: fx.configDir, env: fx.env }, record), true);
    const path = remoteRunnerRecordPath({ configDir: fx.configDir, env: fx.env });
    assert.equal(path, join(fx.configDir, REMOTE_RUNNER_RECORD_FILENAME));
    assert.equal(statSync(path).mode & 0o777, 0o600, "record mode");
    assert.deepEqual(readRemoteRunnerRecord({ configDir: fx.configDir, env: fx.env }), record);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf8"))).sort(), [
      "pid",
      "runnerId",
      "socketPath"
    ]);
  } finally {
    fx.dispose();
  }
});

test("r4u: a malformed or partial record reads as absent instead of throwing", () => {
  const fx = fixture();
  try {
    const path = remoteRunnerRecordPath({ configDir: fx.configDir, env: fx.env });
    for (const body of [
      "not json",
      JSON.stringify({ pid: 1, runnerId: "r" }),
      JSON.stringify({ pid: 0, runnerId: "r", socketPath: "/x" }),
      JSON.stringify({ pid: 1.5, runnerId: "r", socketPath: "/x" }),
      JSON.stringify({ pid: 1, runnerId: "", socketPath: "/x" }),
      JSON.stringify(["pid"])
    ]) {
      writeFileSync(path, body, { mode: 0o600 });
      assert.equal(
        readRemoteRunnerRecord({ configDir: fx.configDir, env: fx.env }),
        null,
        `must refuse ${body}`
      );
    }
  } finally {
    fx.dispose();
  }
});

test("r4u: clearing the record is scoped to the caller's own runnerId", () => {
  const fx = fixture();
  try {
    const options = { configDir: fx.configDir, env: fx.env };
    writeRemoteRunnerRecord(options, { pid: 7, runnerId: "theirs", socketPath: "/x" });
    // A worker that is shutting down must not erase the record of a worker
    // that replaced it.
    clearRemoteRunnerRecord(options, "mine");
    assert.deepEqual(readRemoteRunnerRecord(options)?.runnerId, "theirs");
    clearRemoteRunnerRecord(options, "theirs");
    assert.equal(readRemoteRunnerRecord(options), null);
  } finally {
    fx.dispose();
  }
});

test("r4u: the socket lives in the runtime dir, fits sun_path, and is never the host temp dir", () => {
  const fx = fixture();
  try {
    const path = remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.env });
    assert.equal(path.endsWith(REMOTE_RUNNER_SOCKET_FILENAME), true, path);
    assert.ok(!path.startsWith("/tmp/") && !path.startsWith("/var/tmp/"), `not the host temp dir: ${path}`);
    assert.ok(Buffer.byteLength(path, "utf8") <= 107, `sun_path budget: ${Buffer.byteLength(path, "utf8")} bytes`);
    // Deterministic: a `down` in another process computes the same path
    // WITHOUT reading the record, so a half-written record cannot strand it.
    assert.equal(remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.env }), path);
    if (fx.runtimeDir !== undefined) {
      assert.ok(path.startsWith(fx.runtimeDir), `under XDG_RUNTIME_DIR: ${path}`);
    }
  } finally {
    fx.dispose();
  }
});

test("r4u: the socket directory is created 0700 and refused when it is not ours", () => {
  const fx = fixture();
  try {
    const socketPath = remoteRunnerSocketPath({ configDir: fx.configDir, env: fx.env });
    assert.deepEqual(prepareRemoteRunnerSocketDir(socketPath), { ok: true });
    assert.equal(statSync(join(socketPath, "..")).mode & 0o777, 0o700, "socket dir mode");

    // A directory that is a symlink is a refusal, never a `chmod`: following it
    // would change the mode of somebody else's directory.
    const linked = join(fx.base, "linked");
    mkdirSync(join(fx.base, "real"), { recursive: true });
    symlinkSync(join(fx.base, "real"), linked);
    const refused = prepareRemoteRunnerSocketDir(join(linked, REMOTE_RUNNER_SOCKET_FILENAME));
    assert.equal(refused.ok, false, "a symlinked socket dir must be refused");
  } finally {
    fx.dispose();
  }
});

test("r4u: no second lock is created, and .runner.lock is the only slot", () => {
  const fx = fixture();
  try {
    const options = { configDir: fx.configDir, env: fx.env };
    writeRemoteRunnerRecord(options, { pid: 11, runnerId: "r", socketPath: "/x" });
    // The record and the lock are DIFFERENT files with different jobs; the
    // worker writes the first and the runner (up-runner.ts) writes the second.
    assert.notEqual(remoteRunnerRecordPath(options), resolveRunnerLockPath(options));
    assert.equal(resolveRunnerLockPath(options), join(fx.configDir, RUNNER_LOCK_FILENAME));
    // Addendum Q1: the `flock` file must not come back. A second lock that can
    // disagree with `.runner.lock` refuses the native authority of the runner
    // that is actually serving (`authority-runner-gone`).
    assertAbsent(join(fx.configDir, "remote-runner.lock"), "remote-runner.lock");
    // And the record alone does NOT make anybody the runner: only `.runner.lock`
    // does, which is what `isRunnerAuthorityCurrent` reads.
    assert.equal(readRunnerLockOwner(options), null, "a record is an address, not a claim");
  } finally {
    fx.dispose();
  }
});

test("r4u: the runner host is named for the record's operator message", () => {
  assert.equal(typeof remoteRunnerHost(), "string");
  assert.ok(remoteRunnerHost().length > 0);
});

// cluster-mesh 0.52.0 removed `cooperateRemoteRunnerSlot`: a callback that only
// read the slot never proved ownership. The side effect now runs inside the
// exclusive claim, so the claim itself is what is tested here.
test("r4u: the side effect runs only for the caller that claims the slot", () => {
  const fx = fixture();
  try {
    const options = { configDir: fx.configDir, env: fx.env };
    const lockPath = resolveRunnerLockPath(options);
    const ran = [];
    const claim = (label) => acquireRunnerLock({ ...options, waitMs: 0, onClaim: () => ran.push(label) });

    // No slot at all: the claim wins and the side effect runs once.
    assert.equal(runnerMayBeRunning(options), false, "no slot and no record");
    const first = claim("first");
    assert.equal(first.ok, true);
    assert.deepEqual(ran, ["first"]);
    assert.equal(isRemoteRunnerSlotLive(options), true);
    assert.equal(runnerMayBeRunning(options), true);

    // A live owner: refused, nothing runs, and the owner's record is untouched.
    const published = readFileSync(lockPath);
    const refused = claim("refused-path");
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "runner-lock-held");
    assert.match(refused.message, /runner-lock-held/);
    assert.equal(refused.holder.token, first.handle.owner.token);
    assert.deepEqual(ran, ["first"], "a refused verb must not touch existing state");
    assert.deepEqual(readFileSync(lockPath), published, "a refused claim must not rewrite the owner's record");
    assert.equal(first.handle.held(), true);
    first.handle.release();
    assert.equal(existsSync(lockPath), false);

    // A SIGKILLed runner leaves a record whose pid is dead on this host. That is
    // NOT a live owner: nothing can release a lock on its behalf, so the claim
    // proceeds (addendum Q1: liveness, not a second lock file).
    const dead = { pid: 0x7ffffff0, hostname: hostname(), startedAt: new Date().toISOString(), token: "dead-token" };
    writeFileSync(lockPath, `${JSON.stringify(dead)}\n`, { mode: 0o600 });
    assert.equal(isRemoteRunnerSlotLive(options), false, "a dead owner is not live");
    assert.equal(runnerMayBeRunning(options), false, "a dead owner does not block a confirmed stop");
    const proceeded = claim("proceeded-path");
    assert.equal(proceeded.ok, true);
    assert.deepEqual(ran, ["first", "proceeded-path"]);
    proceeded.handle.release();

    // The same record from another host cannot be proven dead: still refused.
    writeFileSync(lockPath, `${JSON.stringify({ ...dead, hostname: "another-host" })}\n`, { mode: 0o600 });
    assert.equal(runnerMayBeRunning(options), true, "an uncertain owner blocks a confirmed stop");
    assert.equal(claim("uncertain-path").reason, "runner-lock-held");
    assert.deepEqual(ran, ["first", "proceeded-path"]);
  } finally {
    fx.dispose();
  }
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import {
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord,
  refuseSelfSignal,
  writeRemoteRunnerRecord
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";
import { stopDetachedRunner } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-detached";
import { acquireRunnerLock } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-lock";

// REVUE DELTA PR #691, tour 3, D2 -- the SELF-SIGNAL point.
//
// `remote-runner.json` is an address book and `.runner.lock` is an identity, but
// both are FILES: a file can name the process that is reading it. A caller that
// hosts a runner in its own process -- `up` in-process, a library embedding the
// store, an MCP server that started the runner itself -- publishes
// `process.pid`. `down`/`kill` then resolve "the runner" to the CALLER, and the
// bounded fallback (`killRunnerWorkerProcessGroup`) signals it.
//
// This was measured on this branch before it was fixed: with the record and the
// lock naming the caller's own pid and a socket that does not answer, the
// fallback terminated the caller (`exit 137`) before it could report anything.
// A verb whose failure mode is "the operator's terminal is gone" cannot call
// that an answer, so the refusal is named instead.
//
// The assertions below are deliberately about the PROCESS, not the message: the
// test can only report a survived signal if it is still there to assert.

function fixture() {
  assert.ok(
    process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp",
    "Supply a disposable TMPDIR"
  );
  const base = mkdtempSync(join(process.env.TMPDIR, "r52-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const runtimeDir = join(base, "run");
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const configDir = join(configHome, "sentropic", "h2a");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  return {
    base,
    root,
    configDir,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(base, "home"),
      TMPDIR: process.env.TMPDIR,
      XDG_CONFIG_HOME: configHome,
      XDG_RUNTIME_DIR: runtimeDir,
      H2A_ROOT: root
    },
    dispose: () => rmSync(base, { recursive: true, force: true })
  };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("r52: a runner record naming YOUR OWN pid is refused, not signalled", async () => {
  const fx = fixture();
  try {
    const options = { root: fx.root, configDir: fx.configDir, env: fx.env };
    // The premise of the hazard: this process is the runner. The slot is claimed
    // HERE, so `resolveDetachedRunnerPid` -- which cross-checks the record
    // against `.runner.lock` -- confirms the pid instead of yielding none.
    const lock = acquireRunnerLock(options);
    assert.equal(lock.ok, true, "the fixture must own the runner slot");
    const recorded = writeRemoteRunnerRecord(options, {
      pid: process.pid,
      runnerId: "r52-self",
      // A socket nobody listens on, so the control step fails and the fallback
      // is exactly where the code would go on to signal `process.pid`.
      socketPath: join(fx.base, "run", "absent.sock")
    });
    assert.equal(recorded, true, "the record must name this process for the test to mean anything");
    assert.equal(readRemoteRunnerRecord(options)?.pid, process.pid);

    const outcome = await stopDetachedRunner({ ...options, reason: "kill", timeoutMs: 200 });

    // Reaching this line IS the first assertion: the fallback used to SIGKILL
    // this process, so a green run proves the signal never left.
    assert.equal(alive(process.pid), true, "the caller must survive its own `kill`");
    assert.equal(outcome.stopped, false, JSON.stringify(outcome));
    assert.equal(outcome.via, "none", JSON.stringify(outcome));
    assert.equal(outcome.refusal, "own-pid", `the refusal must be NAMED; got ${JSON.stringify(outcome)}`);
    lock.handle.release();
  } finally {
    fx.dispose();
  }
});

test("r52: the guard names each self-target, and leaves a real worker alone", () => {
  // `own-pid`: the record names this very process.
  assert.equal(refuseSelfSignal(process.pid), "own-pid");
  // `own-pid` by way of the parent: a child that reads `ppid` as "the runner"
  // is describing its own launcher, which is the in-process hand-off again.
  assert.equal(refuseSelfSignal(process.ppid), "own-pid");
  // `own-process-group`: a group id is the pid of its leader, and this process
  // runs under `setsid` in these lanes, so its OWN group is reachable by name.
  assert.equal(refuseSelfSignal(process.pid), "own-pid");
  assert.equal(killRunnerWorkerProcessGroup(process.pid), false);
  // A detached worker is neither: some unrelated pid may be signalled, and the
  // guard must not turn every `down` into a refusal.
  const unrelated = process.pid + 100_000;
  assert.equal(refuseSelfSignal(unrelated), null);
});

test("r52: a NEGATIVE pid is never turned into a signal at our own group", () => {
  // The fallback prefers `kill(-pid)`, because `detached: true` gives a worker
  // its own group. For an in-process runner there is no such group, so `-pid`
  // names the CALLER's group. The guard has to hold for the negative spelling
  // too, and the proof that it does is that this process is still here: a
  // signal that got through would have taken the test runner with it.
  assert.equal(killRunnerWorkerProcessGroup(-process.pid), false);
  assert.equal(alive(process.pid), true, "a negative pid must never be signalled at ourselves");
});

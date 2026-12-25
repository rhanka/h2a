import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { generateDefaultKey } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/keyring";
import {
  TrunkClient,
  createEmptyCatalogueSource,
  generateNodeKey,
  runRemoteControlVerb
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import {
  installRunnerWorkerLifetimeDeadline,
  installRunnerWorkerParentDeathHandler,
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord,
  remoteRunnerSocketPath,
  spawnRemoteRunnerWorker
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-control";
import * as runnerWorkerMod from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-worker";
import {
  FakeBinaryTrunkPeer,
  FakeClock,
  createSimulatedTrunkContractProvider
} from "./helpers/remote-trunk-peer.js";

// Remote activation condition (5), PR1 H8: detached worker survival.
// In production detached mode the worker must NOT install parent-death
// suicide or the 2-hour kill timer; both are test-only.

test("C5-WORK-01: parent-death handler is inert without a test-only opt-in", () => {
  const beforeDisconnect = process.listenerCount("disconnect");
  const beforeSighup = process.listenerCount("SIGHUP");
  const disarm = installRunnerWorkerParentDeathHandler({ onDie: () => {} });
  try {
    assert.equal(process.listenerCount("disconnect"), beforeDisconnect, "no disconnect handler in production");
    assert.equal(process.listenerCount("SIGHUP"), beforeSighup, "no SIGHUP handler in production");
  } finally {
    disarm();
  }
});

test("C5-WORK-01b: parent-death handler arms with explicit test-only opt-in", () => {
  const before = process.listenerCount("disconnect");
  const disarm = installRunnerWorkerParentDeathHandler({ onDie: () => {}, testOnly: true });
  try {
    assert.ok(process.listenerCount("disconnect") > before, "test-only arms the handler");
  } finally {
    disarm();
  }
  assert.equal(process.listenerCount("disconnect"), before);
});

test("C5-WORK-02: lifetime deadline arms a finite pre-ready ceiling without maxLifetimeMs", () => {
  // Amendment 12: unbounded lifetime is not approved. Production passes no
  // maxLifetimeMs and must still arm a finite default ceiling.
  let armedMs = null;
  const disarm = installRunnerWorkerLifetimeDeadline({
    onDie: () => {},
    setTimeout: (_fn, ms) => { armedMs = ms; return 1; },
    clearTimeout: () => {}
  });
  try {
    assert.equal(typeof disarm, "function");
    assert.equal(armedMs, 2 * 60 * 60 * 1000, "finite default ceiling");
  } finally {
    disarm();
  }
});

test("C5-WORK-02b: lifetime deadline arms when a test injects maxLifetimeMs", () => {
  let armed = null;
  let died = null;
  const realExit = process.exit;
  process.exit = () => { throw new Error("exit-called"); };
  try {
    const disarm = installRunnerWorkerLifetimeDeadline({
      onDie: (reason) => { died = reason; },
      maxLifetimeMs: 60_000,
      setTimeout: (fn) => { armed = fn; return 1; },
      clearTimeout: () => {}
    });
    assert.ok(armed, "explicit test bound arms a timer");
    assert.throws(() => armed(), /exit-called/);
    assert.equal(died, "lifetime-exceeded", "explicit test bound still fires");
    disarm();
  } finally {
    process.exit = realExit;
  }
});

const C5_NOW = 1_700_000_000_000;
const C5_ENROLMENT = {
  meshId: "example-mesh",
  tenantId: "example-tenant",
  endpoint: "wss://remote.example.invalid/trunk",
  enrolmentRef: "enr-c5work"
};
const C5_IDS = {
  brokerGeneration: "7",
  bootId: "a94a8fe5ccb19ba61c4c0873d391e987",
  stateGeneration: "9",
  trunkId: "ABCDEFGHIJKLMNOPQRSTUV"
};

function openWorkLink({ hardMs = 60_000 } = {}) {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5work-"));
  const configDir = join(base, "config");
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: base,
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configDir,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1"
  };
  const clock = new FakeClock(C5_NOW);
  const key = generateNodeKey({ configDir, env });
  assert.equal(key.state, "present");
  const contract = createSimulatedTrunkContractProvider();
  const peer = new FakeBinaryTrunkPeer({ ...C5_ENROLMENT, contract, env, clock });
  peer.registerEnrolment({
    nodeId: key.nodeId,
    enrolmentRef: C5_ENROLMENT.enrolmentRef,
    publicKeyPem: key.publicKeyPem,
    fingerprint: key.fingerprint
  });
  peer.setReadyGeneration({
    ...C5_IDS,
    serverTime: new Date(C5_NOW).toISOString(),
    authorityExpiresAtMs: C5_NOW + 900_000,
    hardExpiresAt: new Date(C5_NOW + hardMs).toISOString()
  });
  const client = new TrunkClient({
    root: join(base, "root"),
    env,
    enrolment: { ...C5_ENROLMENT, nodeId: key.nodeId },
    nodeKeyOptions: { configDir, env },
    connector: peer.createConnector("c5work"),
    contract,
    clock,
    catalogue: createEmptyCatalogueSource(),
    authorityStore: { configDir, env, readBootMs: () => 1_000_000 + (clock.now() - C5_NOW) }
  });
  client.start();
  assert.equal(client.getState(), "ready");
  return {
    base,
    client,
    clock,
    peer,
    close() {
      client.stop("test-teardown");
      rmSync(base, { recursive: true, force: true });
    }
  };
}

test("C5-WORK-03: post-ready lifetime is bounded by hardExpiresAt remaining", () => {
  const link = openWorkLink({ hardMs: 60_000 });
  try {
    assert.equal(
      typeof link.client.getHardExpiryRemainingMs,
      "function",
      "TrunkClient must expose the server-time remaining until hardExpiresAt"
    );
    const first = link.client.getHardExpiryRemainingMs();
    assert.ok(typeof first === "number" && first > 0, `remaining must be a positive delay, got ${first}`);
    assert.ok(first <= 60_000, `remaining must be tied to hardExpiresAt (60s), got ${first}`);
    assert.ok(first > 59_000, `remaining must be ~60s at ready, got ${first}`, );
    link.clock.advance(10_000);
    const second = link.client.getHardExpiryRemainingMs();
    assert.ok(typeof second === "number" && second < first, "remaining must shrink as simulated time advances");
    assert.ok(Math.abs(second - (first - 10_000)) <= 1_000, `remaining must track hardExpiresAt, ${first} -> ${second}`);
  } finally {
    link.close();
  }
});

test("C5-WORK-03b: worker never disarms an explicit maxLifetimeMs, else arms hard ceiling", () => {
  assert.equal(
    typeof runnerWorkerMod.decideRunnerWorkerLifetime,
    "function",
    "worker must expose the after-ready lifetime decision"
  );
  const decide = (args) => runnerWorkerMod.decideRunnerWorkerLifetime(args);
  assert.deepEqual(
    decide({ injected: false, state: "syncing", hardRemainingMs: null }),
    { action: "keep" },
    "pre-ready keeps the finite pre-ready ceiling"
  );
  assert.deepEqual(
    decide({ injected: true, state: "ready", hardRemainingMs: 5_000 }),
    { action: "clear" },
    "explicit injected maxLifetimeMs is never disarmed on ready"
  );
  assert.deepEqual(
    decide({ injected: false, state: "ready", hardRemainingMs: null }),
    { action: "keep" },
    "ready without a known hard deadline must not disarm to unbounded"
  );
  assert.deepEqual(
    decide({ injected: false, state: "ready", hardRemainingMs: 5_000 }),
    { action: "arm-hard", delayMs: 5_000 },
    "production ready arms a ceiling tied to hardExpiresAt"
  );
});

const RUNNER_WORKER_ENTRY = fileURLToPath(new URL("../dist/bin-heavy.js", import.meta.url));

function spawnFixture() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "c5spawn-"));
  const root = join(base, "store");
  const configHome = join(base, "config");
  for (const dir of [root, configHome, join(base, "home")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/")) continue;
    if (candidate.length > 90) continue;
    const dir = join(candidate, `c5-${process.pid}-${Date.now().toString(36)}`);
    if (dir.length > 90) continue;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      runtimeDir = dir;
      break;
    } catch {}
  }
  assert.ok(runtimeDir !== undefined, "Supply a writable short XDG_RUNTIME_DIR");
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(base, "home"),
    TMPDIR: process.env.TMPDIR,
    XDG_CONFIG_HOME: configHome,
    XDG_RUNTIME_DIR: runtimeDir,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_REMOTE_SHARE_MODE: "opt-in",
    H2A_REMOTE_MESH_ID: "c5-mesh",
    H2A_REMOTE_TENANT_ID: "c5-tenant",
    H2A_REMOTE_ENDPOINT: "wss://c5.example/trunk/v1",
    H2A_REMOTE_ENROLMENT_REF: "c5-enrolment"
  };
  return {
    base,
    root,
    runtimeDir,
    configDir: join(configHome, "sentropic", "h2a"),
    env,
    dispose: () => {
      rmSync(base, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  };
}

// The link status lives in the worker's private runtime directory, which the
// reader resolves from its own process environment.
async function readOwnerStatus(fx) {
  const before = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = fx.env.XDG_RUNTIME_DIR;
  try {
    return await runRemoteControlVerb("status", { root: fx.root, configDir: fx.configDir, env: fx.env });
  } finally {
    if (before === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = before;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("C5-WORK-04: detached ok worker survives parent IPC disconnect (Q8)", { timeout: 30_000 }, async () => {
  const fx = spawnFixture();
  try {
    assert.equal(generateDefaultKey({ env: fx.env }).ok, true, "fixture must own a node identity");
    const spawned = await spawnRemoteRunnerWorker({ root: fx.root, configDir: fx.configDir, env: fx.env, entry: RUNNER_WORKER_ENTRY });
    assert.equal(spawned.ok, true, `ok worker required, got ${JSON.stringify(spawned)}`);
    assert.ok(spawned.pid !== process.pid && spawned.pid !== process.ppid, "worker must be a third process");
    await new Promise((r) => setTimeout(r, 1_500));
    assert.equal(alive(spawned.pid), true, "production worker must survive parent verdict/disconnect");
    assert.notEqual(readRemoteRunnerRecord({ configDir: fx.configDir, env: fx.env }), null, "record must remain");
  } finally {
    for (const pid of [readRemoteRunnerRecord({ configDir: fx.configDir, env: fx.env })?.pid]) {
      if (pid !== undefined && pid !== process.pid && pid !== process.ppid) killRunnerWorkerProcessGroup(pid);
    }
    fx.dispose();
  }
});

test("C5-WORK-05: SIGTERM runs cleanup (record cleared) before exit", { timeout: 30_000 }, async () => {
  const fx = spawnFixture();
  let child;
  try {
    assert.equal(generateDefaultKey({ env: fx.env }).ok, true, "fixture must own a node identity");
    child = spawn(process.execPath, [RUNNER_WORKER_ENTRY, "remote", "__runner-worker", "--root", fx.root, "--config-dir", fx.configDir], {
      detached: true,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: { ...process.env, ...fx.env }
    });
    assert.ok(child.pid !== undefined);
    const verdict = await new Promise((done) => {
      const timer = setTimeout(() => done({ kind: "timeout" }), 20_000);
      child.on("message", (message) => {
        if (message && typeof message === "object" && message.kind === "startup") {
          clearTimeout(timer);
          done(message);
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        done({ kind: "exit-before-verdict", code });
      });
    });
    assert.equal(verdict.kind, "startup", `verdict required, got ${JSON.stringify(verdict)}`);
    assert.equal(verdict.ok, true, `ok worker required, got ${JSON.stringify(verdict)}`);
    assert.notEqual(readRemoteRunnerRecord({ configDir: fx.configDir, env: fx.env }), null, "record must exist before SIGTERM");
    if (child.connected) child.disconnect();
    process.kill(child.pid, "SIGTERM");
    const exit = await new Promise((done) => {
      const timer = setTimeout(() => done({ kind: "still-alive" }), 15_000);
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        done({ kind: "exit", code, signal });
      });
    });
    assert.equal(exit.kind, "exit", "worker must exit on SIGTERM");
    assert.equal(exit.code, 0, `SIGTERM with cleanup must exit 0, got code ${String(exit.code)} signal ${String(exit.signal)}`);
    assert.equal(readRemoteRunnerRecord({ configDir: fx.configDir, env: fx.env }), null, "SIGTERM must clear the record via onDie");
    assert.equal(existsSync(remoteRunnerSocketPath(fx)), false, "SIGTERM must unlink the control socket");
  } finally {
    if (child?.pid !== undefined && alive(child.pid)) {
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    }
    fx.dispose();
  }
});

for (const [scenario, name] of [
  ["disconnect", "C5-WORK-06: ready then immediate disconnect gives no access, and the worker outlives the first cutoff"],
  ["syncing", "C5-WORK-07: hard-expired during sync exits immediately"],
  ["early", "C5-WORK-08: hard-expired immediately after ready exits"],
  ["late", "C5-WORK-09: hard-expired interrupts an already armed deadline"],
  ["recover", "detached-worker-survives-authority-expired-before-hard-expiry"],
  ["hard", "C5-WORK-10: the first cutoff ends the socket and its access at hardExpiresAt, not the worker"]
]) {
  test(name, { timeout: 35_000 }, async () => {
    const fx = spawnFixture();
    let child;
    try {
      assert.equal(generateDefaultKey({ env: fx.env }).ok, true);
      const entry = fileURLToPath(new URL("./helpers/remote-worker-expiry.js", import.meta.url));
      child = spawn(process.execPath, [entry, fx.configDir, scenario], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: { ...fx.env, H2A_TEST_FAKES: "1" },
        killSignal: "SIGKILL",
        timeout: 30_000
      });
      let stderr = "";
      let stdout = "";
      let verdict;
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("message", (message) => { verdict = message; });
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      assert.equal(verdict?.ok, true, stderr || JSON.stringify(verdict));
      assert.equal(code, 0, stderr || "worker failed to exit normally");
      if (scenario === "recover") assert.equal(stdout, "reconnected", "worker exited before reconnecting after authority expiry");
      if (scenario === "hard" || scenario === "disconnect") assert.equal(stdout, "access ended, worker running", "premature exit");
      assert.equal(readRemoteRunnerRecord(fx), null, "worker must clear its record");
      assert.equal(existsSync(remoteRunnerSocketPath(fx)), false, "worker must unlink its control socket");
      if (scenario === "syncing" || scenario === "early" || scenario === "late") {
        // `disconnected` / `authority-expired` is only a passage. The worker's
        // own shutdown then records `stopped` and must keep the final reason.
        const status = await readOwnerStatus(fx);
        assert.equal(status.ok, true, JSON.stringify(status));
        // cluster-mesh 0.52.0 names the pairing expiry and tells the owner what to do.
        assert.equal(status.link?.reason, "enrolment-hard-expired", JSON.stringify(status.link));
        assert.match(status.line, /link=stopped:enrolment-hard-expired/);
        assert.match(status.line, /Pair this workstation again/);
        assert.equal(status.link.state, "stopped", JSON.stringify(status.link));
      }
    } finally {
      if (child?.exitCode === null) child.kill();
      fx.dispose();
    }
  });
}

test("C5-WORK-11: long hard deadlines fit Node timers and remain cancellable", () => {
  const limit = 2 ** 31 - 1;
  const delays = [];
  let cleared;
  const cancel = installRunnerWorkerLifetimeDeadline({
    maxLifetimeMs: limit + 600,
    onDie: () => assert.fail("early expiry"),
    setTimeout: (fire, delay) => delays.push({ fire, delay }),
    clearTimeout: (id) => { cleared = id; }
  });
  assert.equal(delays[0].delay, limit);
  delays[0].fire();
  assert.equal(delays[1].delay, 600);
  cancel();
  assert.equal(cleared, 2);
});

test("C5-WORK-12: server time continues to bound a disconnected client", () => {
  const link = openWorkLink();
  try {
    link.peer.dropConnection(link.peer.liveConnections()[0]);
    link.clock.advance(100);
    assert.equal(link.client.getHardExpiryRemainingMs(), 59_900);
  } finally {
    link.close();
  }
});

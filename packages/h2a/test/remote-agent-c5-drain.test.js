import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createEmptyCatalogueSource,
  createRemoteUpNativeEffects,
  createRemoteUpRunner,
  generateNodeKey,
  nativeCatalogueSid,
  readRemoteRunnerRecord,
  sendRemoteRunnerControl,
  setShareOptIn,
  writeCatalogueIdsIndex
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { REMOTE_RUNNER_STOP_TIMEOUT_MS } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/runner-detached";

import { FakeBinaryTrunkPeer, FakeClock, createSimulatedTrunkContractProvider } from "./helpers/remote-trunk-peer.js";

// Condition (5), increment H9 (audit gaps G18, G19 and G20, ruling Q7):
//
//   "1 500 ms hard total cap ... synchronous local fence -> await lease
//    releases -> flush `bye` -> close WS -> reply on the control socket -> exit,
//    with real serving-worker tests."
//
// G18: `process.exit(0)` followed the stop directly, lease release was started
// but never awaited, and delivery of `bye` was unverified. G19: `bye` was sent
// BEFORE leases were released, so the broker never got the final `released`
// state. G20: no test stopped a worker that was SERVING anything -- the one
// existing detached-stop test used a worker that refused to start and accepted
// "nothing stopped" as a pass.
//
// Two layers here, because they prove different things:
//
//   1. in-process: the ORDER is observable on the wire, so the `released` state
//      is asserted to precede the `bye`;
//   2. a real detached worker (spawned through the production worker entry, with
//      its own control socket and record): the BOUND is observable, because a
//      lease whose release never settles must still leave the process exiting.

const CHILD = fileURLToPath(new URL("./helpers/c5-worker-child.mjs", import.meta.url));
const MESH = "c5d-mesh";
const TENANT = "c5d-tenant";
const ENDPOINT = "wss://c5d.example/trunk/v1";
const NATIVE_ID = "c5d-session";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function eventually(read, accept, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(Date.now() < deadline, `${typeof label === "function" ? label() : label}: ${JSON.stringify(value)}`);
    await delay(10);
  }
}

function makeFixture(prefix) {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, `${prefix}-`));
  const root = join(base, "store");
  const configHome = join(base, "config");
  const configDir = join(configHome, "sentropic", "h2a");
  for (const dir of [root, configHome, configDir, join(base, "home")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  // The runtime root must be one a confined child may inherit: the CI harness
  // attests the run's own root and refuses a child whose `XDG_RUNTIME_DIR`
  // escapes it (`test-sandbox-contract.mjs`, `ensureWorkerEnvironment`), so
  // `/dev/shm` is only the dev-shell fallback. 48 characters still leaves the
  // socket directory room inside `sun_path`, and `resolveSocketAddress` handles
  // what is left over.
  let runtimeDir;
  for (const candidate of [process.env.XDG_RUNTIME_DIR, process.env.TMPDIR, "/dev/shm"]) {
    if (typeof candidate !== "string" || !candidate.startsWith("/") || candidate.length > 48) continue;
    const dir = join(candidate, `h2a-${prefix}-${process.pid}-${Date.now().toString(36)}`);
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
    XDG_CONFIG_HOME: configHome,
    XDG_RUNTIME_DIR: runtimeDir,
    H2A_ROOT: root,
    H2A_REMOTE_CONTROL: "1",
    H2A_TEST_FAKES: "1",
    H2A_REMOTE_MESH_ID: MESH,
    H2A_REMOTE_TENANT_ID: TENANT,
    H2A_REMOTE_ENDPOINT: ENDPOINT,
    H2A_REMOTE_ENROLMENT_REF: "c5d-enrolment"
  };
  const sid = nativeCatalogueSid(NATIVE_ID);
  writeCatalogueIdsIndex([sid], { root, configDir, env });
  return {
    base,
    root,
    configDir,
    configHome,
    runtimeDir,
    env,
    sid,
    options: { root, configDir, env },
    dispose: () => {
      rmSync(base, { recursive: true, force: true });
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  };
}

/** The PTY host of the in-process case: every release is ordered with the wire. */
function makeNativeHost(onRelease) {
  const calls = { attach: [], acquires: [], write: [], release: 0 };
  let epoch = 1;
  let holderKind = "remote";
  const state = () => ({
    id: NATIVE_ID,
    generation: "gen-1",
    incarnation: "inc-1",
    status: "running",
    latestSeq: 0,
    exit: null,
    stopSignal: null,
    controlled: holderKind !== "none",
    holderKind,
    controllerEpoch: epoch,
    cols: 80,
    rows: 24
  });
  return {
    calls,
    observer: async () => ({
      async attachObserver(id) {
        calls.attach.push(id);
        return { role: "observer", id, generation: "gen-1", incarnation: "inc-1", controllerEpoch: 1 };
      },
      async state() {
        return state();
      },
      async readOutput(_id, afterSeq) {
        return { generation: "gen-1", incarnation: "inc-1", chunks: [], gap: null, latestSeq: afterSeq };
      },
      close() {}
    }),
    control: async () => ({
      async acquire(id, controllerId) {
        calls.acquires.push(id);
        return {
          granted: true,
          lease: { role: "controller", id, generation: "gen-1", incarnation: "inc-1", controllerId, epoch: 1 }
        };
      },
      async write(_lease, data) {
        calls.write.push(data);
      },
      async resize() {},
      async release() {
        calls.release += 1;
        onRelease?.(calls.release);
        // Like the native host: invalidate the controller, then answer with the state.
        epoch += 1;
        holderKind = "none";
        return state();
      },
      async state() {
        return state();
      },
      async stopIfIncarnation() {
        return { status: "exited" };
      },
      close() {}
    })
  };
}

function alwaysAllowedCatalogue() {
  return {
    resolveOpen: async () => ({
      ok: true,
      nativeId: NATIVE_ID,
      socketPath: "/sim/native.sock",
      generation: "gen-1",
      incarnation: "inc-1"
    }),
    withShareAllowed: (_sid, enqueue) => {
      enqueue();
      return { allowed: true };
    },
    onUnavailable: () => () => {}
  };
}

test("C5-DRN-01: leases are released before `bye`", { timeout: 40_000 }, async () => {
  const fx = makeFixture("c5d1");
  let up;
  try {
    const contract = createSimulatedTrunkContractProvider();
    const key = generateNodeKey({ configDir: fx.configDir, env: fx.env });
    assert.equal(key.state, "present", JSON.stringify(key));
    const peerClock = new FakeClock();
    const peer = new FakeBinaryTrunkPeer({
      meshId: MESH,
      tenantId: TENANT,
      endpoint: ENDPOINT,
      contract,
      clock: peerClock,
      env: fx.env
    });
    peer.registerEnrolment({
      nodeId: key.nodeId,
      enrolmentRef: "c5d-enrolment",
      publicKeyPem: key.publicKeyPem,
      fingerprint: key.fingerprint
    });
    // The ordering assertion is made INSIDE the release: at that instant the
    // peer must not have decoded a `bye` yet. That is the wire fact G19 broke.
    const seenAtRelease = [];
    const host = makeNativeHost(() => {
      const conn = peer.allConnections()[0];
      seenAtRelease.push(conn !== undefined && conn.decodedClientRecords.some((r) => r.t === "bye"));
    });
    const built = { runner: null };
    // One boot reading for everything that judges a deadline: the authority the
    // trunk client publishes, the qualified anchor `ready` carries, and the
    // lease clock the boundary builds from them. Two sources would disagree.
    const boot = { ms: 1_000_000 };
    const effects = createRemoteUpNativeEffects({
      ...fx.options,
      catalogue: alwaysAllowedCatalogue(),
      scope: "acct-c5d",
      readBootMs: () => boot.ms,
      readRunnerAuthority: () => built.runner?.effectGate,
      bridge: { connectNativeClient: host.observer, readTimeoutMs: 20, pollIntervalMs: 5 },
      input: { connectControlPort: host.control }
    });
    const runner = createRemoteUpRunner({
      ...fx.options,
      connector: peer.createConnector("c5-drain"),
      contract,
      catalogueSource: createEmptyCatalogueSource(),
      terminalConsumer: effects.terminalConsumer,
      runnerAuthority: effects.runnerAuthority,
      terminalBridge: effects.bridge,
      readBootMs: () => boot.ms,
      qualifiedClockSources: {
        bootTimeMs: () => boot.ms,
        utcMs: () => peerClock.now(),
        utcErrorBoundMs: () => 5
      }
    });
    built.runner = runner;
    up = { runner, effects, peer, host };
    assert.equal(runner.start().ok, true);
    // A fresh `up` starts with zero shared entries: the runner lock claim
    // revokes every opt-in atomically with `start`. The opt-in a real `on` would
    // have written therefore goes in AFTER the claim, or the effect gate refuses
    // the acquire as `stale-incarnation` and there is no lease to release.
    assert.equal(
      setShareOptIn({
        sid: fx.sid,
        hostGeneration: "gen-1",
        incarnation: "inc-1",
        configDir: fx.configDir,
        env: fx.env
      }).ok,
      true
    );

    const conn = await eventually(() => peer.allConnections()[0], Boolean, "the runner opened one link");
    await eventually(() => conn.phase, (p) => p === "ready", "the runner reached ready");

    const frames = [];
    effects.terminalConsumer.onOpen(
      { v: 1, t: "term.open", ch: 2, s: 1, sid: fx.sid, mode: "control", afterSeq: null, receivedSegBytes: 0 },
      {
        linkGeneration: 1,
        ch: 2,
        availableOutput: () => ({ records: 8, bytes: 65_536 }),
        trySendOutput: () => "sent",
        sendControl: (record) => void frames.push(record),
        close: () => {}
      }
    );
    await eventually(() => host.calls.attach.length, (n) => n === 1, "the channel attached to the host");
    effects.terminalConsumer.onRecord(2, {
      v: 1,
      t: "term.ctl",
      ch: 2,
      s: 2,
      sid: fx.sid,
      generation: "gen-1",
      incarnation: "inc-1",
      action: "acquire",
      leaseExpiresAtMs: peerClock.now() + 600_000
    });
    const answered = await eventually(
      () => frames.find((f) => f.t === "term.ctl.state" || f.t === "err"),
      (v) => v !== undefined,
      "the lease was answered"
    );
    assert.equal(answered.state, "granted", `the lease was refused: ${JSON.stringify(answered)}`);
    assert.equal(effects.heldLeaseCount(), 1, "a lease is held across the drain");

    const started = Date.now();
    const report = await runner.drain("down");
    const elapsed = Date.now() - started;

    assert.equal(report.drained, true, JSON.stringify(report));
    assert.equal(report.leasesReleased, 1, JSON.stringify(report));
    assert.equal(report.byeFlushed, true, JSON.stringify(report));
    assert.equal(effects.heldLeaseCount(), 0, "no lease survives the drain");
    assert.deepEqual(seenAtRelease, [false], "the `bye` had NOT been written when the lease was released");
    await eventually(
      () => (peer.allConnections()[0]?.decodedClientRecords ?? []).some((r) => r.t === "bye"),
      (v) => v === true,
      "the `bye` reached the broker"
    );
    assert.ok(elapsed < 1_500, `the drain stayed inside its bound: ${elapsed} ms`);
    assert.equal(peer.liveLinkCount(), 0, "the WebSocket was closed");
  } finally {
    up?.runner.stop("test-done");
    fx.dispose();
  }
});

/** A worker child that serves one lease, ready to be stopped. */
async function startServingWorker(fx, releaseMode) {
  let stderr = "";
  const child = spawn(process.execPath, [CHILD], {
    detached: true,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: {
      ...process.env,
      ...fx.env,
      C5_ROOT: fx.root,
      C5_CONFIG_DIR: fx.configDir,
      C5_RELEASE_MODE: releaseMode
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += String(chunk);
  });
  const evidencePath = join(fx.root, "c5-drain-evidence.json");
  await eventually(
    () => {
      if (!existsSync(evidencePath)) return null;
      try {
        const doc = JSON.parse(readFileSync(evidencePath, "utf8"));
        return doc.granted === true || doc.error !== undefined || doc.refusal !== undefined ? doc : null;
      } catch {
        return null;
      }
    },
    (v) => v !== null,
    () => `the worker served a lease (stderr: ${stderr.slice(-2_000) || "<none>"})`
  );
  const first = JSON.parse(readFileSync(evidencePath, "utf8"));
  assert.equal(first.granted, true, `the worker never took a lease: ${JSON.stringify(first)}`);
  // The worker can exit before the parent processes the control reply.
  const exited = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal, at: Date.now() })));
  return { child, evidencePath, exited };
}

async function waitExit(exited, timeoutMs) {
  let timer;
  const timeout = new Promise((done) => {
    timer = setTimeout(() => done(null), timeoutMs);
  });
  try {
    const exit = await Promise.race([exited, timeout]);
    assert.notEqual(exit, null, `the worker was still alive after ${timeoutMs} ms`);
    return exit;
  } finally {
    clearTimeout(timer);
  }
}

test("C5-DRN-02: down records release and bye before peer close even on immediate exit", { timeout: 60_000 }, async () => {
  const fx = makeFixture("c5d2");
  let child;
  try {
    const worker = await startServingWorker(fx, "resolve");
    child = worker.child;
    const askedAt = Date.now();
    const answer = await sendRemoteRunnerControl(
      { root: fx.root, configDir: fx.configDir, env: fx.env, timeoutMs: REMOTE_RUNNER_STOP_TIMEOUT_MS },
      { op: "stop", reason: "down" }
    );
    assert.equal(answer.ok, true, JSON.stringify(answer));
    const exit = await waitExit(worker.exited, 5_000);
    const evidence = JSON.parse(readFileSync(worker.evidencePath, "utf8"));
    assert.deepEqual(evidence.order, ["release", "bye", "close"], "bye must be observed before peer close");
    assert.equal(evidence.released >= 1, true, `the lease was released: ${JSON.stringify(evidence)}`);
    assert.equal(evidence.bye, true, `the bye was flushed: ${JSON.stringify(evidence)}`);
    assert.equal(exit.code, 0, `clean exit: ${JSON.stringify(exit)}`);
    assert.ok(exit.at - askedAt < 3_000, `the worker left inside the bound: ${exit.at - askedAt} ms`);
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    fx.dispose();
  }
});

test("C5-DRN-02: a lease release that never settles still cannot hold the process", { timeout: 60_000 }, async () => {
  const fx = makeFixture("c5d2h");
  let child;
  try {
    const worker = await startServingWorker(fx, "hang");
    child = worker.child;
    const askedAt = Date.now();
    const answer = await sendRemoteRunnerControl(
      { root: fx.root, configDir: fx.configDir, env: fx.env, timeoutMs: REMOTE_RUNNER_STOP_TIMEOUT_MS },
      { op: "stop", reason: "down" }
    );
    // The answer is still delivered: the drain is bounded, so a hung release is
    // a reason the worker reports, never a reason it stays resident.
    assert.equal(answer.ok, true, JSON.stringify(answer));
    const exit = await waitExit(worker.exited, 5_000);
    assert.equal(exit.code, 0, `clean exit: ${JSON.stringify(exit)}`);
    assert.ok(exit.at - askedAt < 3_000, `the bound held: ${exit.at - askedAt} ms`);
    const evidence = JSON.parse(readFileSync(worker.evidencePath, "utf8"));
    assert.equal(evidence.released, 1, `the release was attempted: ${JSON.stringify(evidence)}`);
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    fx.dispose();
  }
});

test("C5-DRN-03: SIGTERM on a serving worker releases the lease and flushes `bye`", { timeout: 60_000 }, async () => {
  const fx = makeFixture("c5d3");
  let child;
  try {
    const worker = await startServingWorker(fx, "resolve");
    child = worker.child;
    const askedAt = Date.now();
    process.kill(child.pid, "SIGTERM");
    const exit = await waitExit(worker.exited, 5_000);
    assert.ok(exit.at - askedAt < 3_000, `the worker left inside the bound: ${exit.at - askedAt} ms`);
    const evidence = JSON.parse(readFileSync(worker.evidencePath, "utf8"));
    assert.equal(evidence.released >= 1, true, `no lease left behind: ${JSON.stringify(evidence)}`);
    assert.equal(evidence.bye, true, `the bye was flushed: ${JSON.stringify(evidence)}`);
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    fx.dispose();
  }
});

test("C5-DRN-04: a broker `kill` leaves the worker inside 1 000 ms, kill `bye` flushed", { timeout: 60_000 }, async () => {
  const fx = makeFixture("c5d4");
  let child;
  try {
    const worker = await startServingWorker(fx, "resolve");
    child = worker.child;
    const askedAt = Date.now();
    // The child's peer sends the kill on ch 0: the real record the broker
    // emits at `trunk-v1-static.ts:998-1145`, not a local stop dressed up.
    process.kill(child.pid, "SIGUSR2");
    const exit = await waitExit(worker.exited, 5_000);
    // REVIEW amendment 11: the kill path is the tight one. The broker waits
    // 1 500 ms for the `bye` (`trunk-v1-static.ts:142`), so a workstation cap of
    // 1 500 ms that spent 1 000 ms on releases first would miss it under load.
    assert.ok(exit.at - askedAt < 1_000, `the kill path left inside 1 000 ms: ${exit.at - askedAt} ms`);
    const evidence = JSON.parse(readFileSync(worker.evidencePath, "utf8"));
    assert.equal(evidence.released >= 1, true, `the lease was released: ${JSON.stringify(evidence)}`);
    assert.equal(evidence.bye, true, `the kill \`bye\` was flushed: ${JSON.stringify(evidence)}`);
    assert.equal(exit.code, 0, `clean exit: ${JSON.stringify(exit)}`);
    assert.equal(readRemoteRunnerRecord(fx.options)?.runnerId, undefined, "the runner record was cleared");
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    fx.dispose();
  }
});

test("C5-DRN-05: `down` answers only after the record and lock are cleared", { timeout: 60_000 }, async () => {
  const fx = makeFixture("c5d5");
  let child;
  try {
    const worker = await startServingWorker(fx, "resolve");
    child = worker.child;
    const answer = await sendRemoteRunnerControl(
      { root: fx.root, configDir: fx.configDir, env: fx.env, timeoutMs: REMOTE_RUNNER_STOP_TIMEOUT_MS },
      { op: "stop", reason: "down" }
    );
    assert.equal(answer.ok, true, JSON.stringify(answer));
    // The hand-over property (amendment 11): a `down` that answered while the
    // old worker still held the record or the lock would let the next `up` be
    // told a runner is active -- or be refused the lock -- for a worker that is
    // already leaving.
    assert.equal(readRemoteRunnerRecord(fx.options), null, "the record was cleared before the answer");
    const exit = await waitExit(worker.exited, 5_000);
    assert.equal(exit.code, 0, `clean exit: ${JSON.stringify(exit)}`);
  } finally {
    if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
    fx.dispose();
  }
});

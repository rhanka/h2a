/**
 * Fixture-level regressions for the CI shard-3 flakes (ci-shard3 report §3/§4):
 *  - mcp-central.test.js allocated "distinct" endpoints by binding port 0 and
 *    closing it; two sequential calls could return the same port (job
 *    155690327118: both 127.0.0.1:33995 -> "Missing expected rejection").
 *  - pty-native-wake-ownership.test.js asserted the sole presence owner once,
 *    right after the open markers, while the losing row retires asynchronously
 *    (job 155703165167: two rows), and removed its directory once while
 *    late children still wrote into it (ENOTEMPTY).
 * Every case below is deterministic: the race is injected, never awaited.
 */
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertSpawnSucceeded, bindEphemeralPort, createDistinctPortAllocator, hardStopSync, nativeHostTeardownOptions, removeFixtureTree,
  trackFixtureHost, untilSoleOwner,
} from "./helpers/fixture-settle.js";

const scripted = (values) => {
  let index = 0;
  return async () => values[Math.min(index++, values.length - 1)];
};

test("port allocator never hands out a port it already issued, even when the OS repeats it", async () => {
  const allocate = createDistinctPortAllocator(scripted([33995, 33995, 33995, 40001]));
  const first = await allocate();
  const second = await allocate();
  assert.equal(first, 33995);
  assert.notEqual(second, first, "a repeated ephemeral port must not yield the same endpoint twice");
  assert.equal(second, 40001);
});

test("port allocator fails closed when the OS keeps repeating an issued port", async () => {
  const allocate = createDistinctPortAllocator(scripted([33995]), { attempts: 5 });
  assert.equal(await allocate(), 33995);
  await assert.rejects(allocate(), /no distinct ephemeral port after 5 binds/);
});

test("port allocator keeps concurrent real allocations pairwise distinct", async () => {
  const allocate = createDistinctPortAllocator(bindEphemeralPort);
  const ports = await Promise.all(Array.from({ length: 24 }, () => allocate()));
  assert.equal(new Set(ports).size, ports.length);
});

const rowsOf = (...ids) => ids.map((sessionId) => ({ sessionId }));

test("sole owner barrier waits for a delayed retirement of the losing row", async () => {
  const read = scripted([rowsOf("sess:winner", "sess:loser"), rowsOf("sess:winner", "sess:loser"), rowsOf("sess:winner")]);
  const row = await untilSoleOwner(read, "sess:winner", { timeout: 2_000, interval: 1 });
  assert.equal(row.sessionId, "sess:winner");
});

test("sole owner barrier still fails on a permanently incorrect owner set", async () => {
  for (const rows of [rowsOf("sess:winner", "sess:loser"), rowsOf("sess:loser"), rowsOf()]) {
    await assert.rejects(untilSoleOwner(async () => rows, "sess:winner", { timeout: 50, interval: 5 }),
      (error) => error instanceof assert.AssertionError && /sole owner/.test(error.message));
  }
});

const errno = (code) => Object.assign(new Error(code + ": directory not empty"), { code });

test("fixture tree removal retries while late children are still writing", async () => {
  const calls = [];
  const rm = (dir, options) => {
    calls.push(options);
    if (calls.length < 3) throw errno("ENOTEMPTY");
  };
  await removeFixtureTree("/fixture/wo", { rm, retries: 5, retryDelay: 1 });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((options) => options.recursive && options.force));
});

test("fixture tree removal surfaces a persistent or foreign failure", async () => {
  let calls = 0;
  await assert.rejects(removeFixtureTree("/fixture/wo", { rm: () => { calls++; throw errno("ENOTEMPTY"); }, retries: 3, retryDelay: 1 }),
    /ENOTEMPTY/);
  assert.equal(calls, 4, "one attempt plus three retries");
  calls = 0;
  await assert.rejects(removeFixtureTree("/fixture/wo", { rm: () => { calls++; throw errno("EACCES"); }, retries: 3, retryDelay: 1 }),
    /EACCES/);
  assert.equal(calls, 1, "a non-transient error is never retried");
});

test("fixture tree removal deletes a real nested tree", async () => {
  mkdirSync(join(import.meta.dirname, "../../../tmp"), { recursive: true });
  const dir = mkdtempSync(join(import.meta.dirname, "../../../tmp/fixture-settle-"));
  mkdirSync(join(dir, "store", "presence"), { recursive: true });
  writeFileSync(join(dir, "store", "presence", "row.json"), "{}");
  await removeFixtureTree(dir);
  assert.equal(existsSync(dir), false);
});

// REVIEW-1169b B2: a timed-out child that ignores SIGTERM and later exits 0
// must not pass a status-only check; the launch timeout must be a hard stop.
test("bounded spawnSync hard-stops a SIGTERM-ignoring child and rejects its timeout", () => {
  const started = Date.now();
  const result = spawnSync(process.execPath, ["-e",
    "process.on('SIGTERM',()=>{});setTimeout(()=>process.exit(0),1500)"], hardStopSync({ timeout: 400 }));
  assert.ok(Date.now() - started < 1_200, "the timeout must not wait for the child to exit by itself");
  assert.equal(result.error?.code, "ETIMEDOUT");
  assert.throws(() => assertSpawnSucceeded(result, "launch"), /launch: .*ETIMEDOUT/);
  assert.doesNotThrow(() => assertSpawnSucceeded(spawnSync(process.execPath, ["-e", ""], hardStopSync({ timeout: 10_000 }))));
});

// REVIEW-1169c B2: a soft (SIGTERM) timeout can report status 0 together with
// ETIMEDOUT. A status-only check accepts it; the spawn error must reject it on
// its own, independently of the hard-stop case above (status null).
test("spawn assertion rejects a zero-status result that carries a timeout error", () => {
  const softTimeout = { status: 0, signal: null, stderr: "",
    error: Object.assign(new Error("spawnSync " + process.execPath + " ETIMEDOUT"), { code: "ETIMEDOUT" }) };
  assert.throws(() => assertSpawnSucceeded(softTimeout, "launch"), /launch: ETIMEDOUT/);
  assert.throws(() => assertSpawnSucceeded({ ...softTimeout, error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) }, "launch"),
    /launch: ENOENT/);
  assert.doesNotThrow(() => assertSpawnSucceeded({ status: 0, signal: null, stderr: "", error: undefined }, "launch"));
});

// REVIEW-1169b B1: teardown must stop the fixture's owned processes while the
// host (stuck after SIGTERM) or descendants holding its stderr pipe are alive,
// with every wait bounded, and a persistent cleanup failure must still fail.
class FakeHost extends EventEmitter {
  constructor({ obeysTerm }) {
    super();
    Object.assign(this, { exitCode: null, signalCode: null, obeysTerm, signals: [], stderr: { destroy() {} } });
  }
  kill(signal) {
    this.signals.push(signal);
    if (signal === "SIGKILL" || this.obeysTerm) this.exit(signal);
  }
  exit(signal) {
    if (this.exitCode !== null || this.signalCode) return;
    this.signalCode = signal;
    this.emit("exit", null, signal);
  }
}

function ownedTree(host, log) {
  return {
    // The owned-process stop kills the host and its pipe-holding descendants.
    stopOwned: async () => { log.push("stop:" + (host.signalCode ? "host-dead" : "host-alive")); host.exit("SIGKILL"); setImmediate(() => host.emit("close")); },
    waitOwned: async () => { log.push("wait"); },
    remove: async () => { log.push("remove"); },
  };
}

const bounds = { exitTimeout: 50, closeTimeout: 200 };

for (const [name, obeysTerm] of [["a host stuck after SIGTERM", false], ["descendants holding the stderr pipe", true]]) {
  test("fixture host teardown stops owned processes despite " + name, { timeout: 5_000 }, async () => {
    const host = new FakeHost({ obeysTerm });
    const log = [];
    await trackFixtureHost(host).teardown({ ...ownedTree(host, log), ...bounds });
    assert.equal(host.signals[0], "SIGTERM");
    assert.deepEqual(log, [obeysTerm ? "stop:host-dead" : "stop:host-alive", "wait", "remove"]);
  });
}

test("fixture host teardown still fails on a persistent cleanup failure", { timeout: 5_000 }, async () => {
  const host = new FakeHost({ obeysTerm: false });
  const log = [];
  const tree = ownedTree(host, log);
  await assert.rejects(trackFixtureHost(host).teardown({ ...tree, ...bounds,
    remove: () => removeFixtureTree("/fixture/wo", { rm: () => { throw errno("ENOTEMPTY"); }, retries: 2, retryDelay: 1 }) }),
  /ENOTEMPTY/);
  assert.deepEqual(log, ["stop:host-alive", "wait"]);
  const stuck = new FakeHost({ obeysTerm: false });
  await assert.rejects(trackFixtureHost(stuck).teardown({ ...bounds, stopOwned: async () => {}, waitOwned: async () => {},
    remove: async () => log.push("removed-anyway") }), /fixture host did not close/);
  assert.equal(log.at(-1), "removed-anyway");
});

// Linux /proc helpers for the real-process cases. A zombie awaiting reaping
// still answers kill(pid, 0); only the stat state proves the process exited.
const alive = (pid) => {
  try { return !/\) [ZX] /.test(readFileSync("/proc/" + pid + "/stat", "utf8")); } catch { return false; }
};
const childrenOf = (pid) => {
  try { return readFileSync("/proc/" + pid + "/task/" + pid + "/children", "utf8").trim().split(/\s+/).filter(Boolean).map(Number); }
  catch { return []; }
};
// Only the processes still reachable from the host: the same reachability
// model as stopPrivateNativeProcesses (spawned children plus pinned pids).
const reachableTree = (root) => {
  const seen = [];
  for (const queue = [root]; queue.length;) {
    const pid = queue.shift();
    if (!seen.includes(pid)) { seen.push(pid); queue.push(...childrenOf(pid)); }
  }
  return seen;
};
async function poll(label, ready, timeout = 3_000) {
  const end = Date.now() + timeout;
  while (!ready()) {
    if (Date.now() >= end) throw new Error(label + " not reached within " + timeout + "ms");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const killAll = (pids) => { for (const pid of pids) if (alive(pid)) try { process.kill(pid, "SIGKILL"); } catch {} };

function spawnHostWithGrandchild(t, hostIgnoresTerm) {
  const host = spawn(process.execPath, ["-e", `${hostIgnoresTerm ? "process.on('SIGTERM',()=>{});" : ""}
const c=require('node:child_process').spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>process.stderr.write("."),20)'],{stdio:['ignore','ignore','inherit']});
process.stdout.write(String(c.pid));setInterval(()=>{},1e3)`], { stdio: ["ignore", "pipe", "pipe"] });
  const tracked = trackFixtureHost(host);
  const state = { host, tracked, out: "", pids: [host.pid] };
  host.stdout.on("data", (chunk) => { state.out += chunk; });
  host.stderr.resume();
  t.after(() => killAll(state.pids));
  return state;
}

test("fixture host teardown reaps a real SIGTERM-ignoring host and its pipe-holding grandchild", { timeout: 10_000 }, async (t) => {
  const state = spawnHostWithGrandchild(t, true);
  await poll("grandchild pid", () => state.out);
  state.pids.push(Number(state.out));
  let stoppedWhileAlive;
  await state.tracked.teardown({ exitTimeout: 200, closeTimeout: 2_000,
    stopOwned: async () => { stoppedWhileAlive = state.pids.map(alive); killAll(state.pids); },
    waitOwned: () => poll("owned processes exited", () => !state.pids.some(alive)),
    remove: async () => {} });
  assert.deepEqual(stoppedWhileAlive, [true, true], "the owned stop must run while the host tree is still alive");
});

// REVIEW-1169c B1: the host exits on SIGTERM first; its grandchild ignores
// SIGTERM, keeps the stderr pipe and is reparented out of the host's tree.
// A stop that discovers the tree only after the exit cannot reach it, so the
// tree must be captured before SIGTERM and stopped from that capture.
test("fixture host teardown stops a pipe-holding grandchild of a host that exits first", { timeout: 10_000 }, async (t) => {
  const state = spawnHostWithGrandchild(t, false);
  await poll("grandchild pid", () => state.out);
  const grandchild = Number(state.out);
  state.pids.push(grandchild);
  await poll("grandchild parented by the host", () => childrenOf(state.host.pid).includes(grandchild));
  const seen = {};
  await state.tracked.teardown({ exitTimeout: 2_000, closeTimeout: 1_000,
    captureOwned: () => reachableTree(state.host.pid),
    stopOwned: async (captured = []) => {
      seen.hostAlive = alive(state.host.pid);
      seen.reachable = reachableTree(state.host.pid).filter(alive);
      killAll(new Set([...captured, ...seen.reachable]));
    },
    waitOwned: () => poll("owned processes exited", () => !state.pids.some(alive)),
    remove: async () => { seen.grandchildAtRemove = alive(grandchild); } });
  assert.equal(seen.hostAlive, false, "the host must have exited before the owned stop");
  assert.ok(!seen.reachable.includes(grandchild), "the grandchild is no longer reachable from the exited host");
  assert.equal(seen.grandchildAtRemove, false, "removal must not run while the grandchild is alive");
  assert.equal(alive(grandchild), false);
});

// REVIEW-1169d: the same scenario through the ACTUAL PTY wake path, i.e. the
// nativeHostTeardownOptions call of pty-native-wake-ownership.test.js and the
// real native-isolation-core pin (privatePins) and stopPrivateNativeProcesses.
// The grandchild keeps writing into the fixture dir: without the pre-SIGTERM
// pin, nothing reaches it after the host exits and removal races a live writer.
test("PTY wake teardown pins the host tree and stops the reparented pipe holder before removal", { timeout: 15_000 }, async (t) => {
  const pty = readFileSync(join(import.meta.dirname, "pty-native-wake-ownership.test.js"), "utf8");
  assert.match(pty, /tracked\.teardown\(nativeHostTeardownOptions\(\{ host, env, dir,\s+isolation: \{ pinPrivateNativeProcess, stopPrivateNativeProcesses, waitForPrivateNativeProcesses \} \}\)\)/,
    "the PTY wake fixture must tear down through nativeHostTeardownOptions with the real isolation API");
  const root = mkdtempSync(join(import.meta.dirname, "../../../tmp/fixture-settle-iso-"));
  const pids = [];
  t.after(() => { killAll(pids); rmSync(root, { recursive: true, force: true }); });
  const { createNativeIsolationApi } = await import("./helpers/native-isolation-core.js");
  const isolation = createNativeIsolationApi({ root, preloadUrl: "file:///unused-preload.mjs" });
  const dir = isolation.createPrivateTestDirectory("wo");
  const env = isolation.nativeTestEnvironment(dir);
  const late = join(dir, "late");
  const host = spawn(process.execPath, ["-e", `
const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(`process.on("SIGTERM",()=>{});const fs=require("node:fs");setInterval(()=>{try{fs.mkdirSync(${JSON.stringify(late)},{recursive:true})}catch{}process.stderr.write(".")},20)`)}],{stdio:['ignore','ignore','inherit']});
process.stdout.write(String(c.pid));setInterval(()=>{},1e3)`], { stdio: ["ignore", "pipe", "pipe"] });
  pids.push(host.pid);
  const tracked = trackFixtureHost(host);
  let out = "";
  host.stdout.on("data", (chunk) => { out += chunk; });
  host.stderr.resume();
  await poll("grandchild pid", () => out);
  const grandchild = Number(out);
  pids.push(grandchild);
  await poll("grandchild parented by the host and writing", () => childrenOf(host.pid).includes(grandchild) && existsSync(late));
  const seen = {};
  const failure = await tracked.teardown({ closeTimeout: 1_000, ...nativeHostTeardownOptions({ host, env, dir,
    isolation: { ...isolation, stopPrivateNativeProcesses: (stopEnv) => {
      seen.hostAlive = alive(host.pid);
      seen.reachable = reachableTree(host.pid).filter(alive);
      return isolation.stopPrivateNativeProcesses(stopEnv);
    } },
    remove: async () => { seen.grandchildAtRemove = alive(grandchild); await removeFixtureTree(dir); } }) }).then(() => null, (error) => error);
  assert.equal(seen.hostAlive, false, "the host must have exited before the owned stop");
  assert.ok(!seen.reachable.includes(grandchild), "the grandchild is no longer reachable from the exited host");
  assert.equal(seen.grandchildAtRemove, false, "the pinned stop must end the reparented pipe holder before removal");
  assert.equal(failure, null);
  await delay(100);
  assert.equal(existsSync(dir), false, "no late writer may recreate the removed fixture dir");
});

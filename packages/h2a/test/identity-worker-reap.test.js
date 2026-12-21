/**
 * Storm 4 — reap the identity workers of DEAD centrals, and nothing else.
 *
 * A central's identity workers are its children, so storm 1 ends them with it.
 * A central that was SIGKILLed mid-storm leaves its workers behind, though, and
 * each one keeps a V8 heap in a systemd scope nobody will ever tear down.
 *
 * The obvious cleanup — stop the dead central's scope — is the disaster this
 * file exists to prevent: an agent lane (claude, codex, agy, muse, vibe) that
 * was started from inside a central scope lands in that same scope and is
 * SIGKILLed with it. So the reaper NEVER signals a scope, never runs
 * `systemctl stop`, and never touches a process it cannot prove is an identity
 * worker: it reads the process table, keeps the entries whose argv is the h2a
 * `runtime/identity/worker.js` entrypoint AND whose cgroup names a dead
 * central's scope, and SIGKILLs only those pids, one by one.
 *
 * Every case below is decided on a synthetic /proc and a synthetic process
 * table: nothing here reads or signals anything real. The last three cases
 * cover the WIRING — when a central calls the reaper, and that a reap failure
 * never costs it its start — through the injected reaper seam.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  planOrphanIdentityWorkerReap,
  reapOrphanIdentityWorkers,
  readProcTable
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/identity-worker-reap";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";

const WORKER = "/usr/lib/node_modules/@sentropic/h2a/dist/runtime/identity/worker.js";

const UID = process.getuid?.();

/**
 * A ps-like table entry: pid, state, argv, and the scope its cgroup names — in
 * the shape a real `/proc/<pid>/cgroup` has, `0::` prefix and newline included,
 * with the uid and starttime the reaper now requires.
 */
const proc = (pid, argv, scope, extra = {}) => ({
  pid,
  state: "S",
  argv,
  cgroup: scope === undefined
    ? "0::/user.slice/user-1000.slice/session-2.scope\n"
    : `0::/user.slice/user-1000.slice/app.slice/${scope}\n`,
  uid: UID,
  startTime: 9000,
  ...extra
});

test("an identity worker whose central is dead is reaped", () => {
  const table = [
    proc(4242, [process.execPath, WORKER, JSON.stringify({ attemptId: "att:1" })], "h2a-mcp-central-4100-aa.scope"),
    // The living central itself, in its own scope, and the lane it hosts.
    proc(5010, [process.execPath, "/usr/lib/node_modules/@sentropic/h2a/dist/bin.js", "mcp-central"], "h2a-mcp-central-5010-bb.scope"),
    proc(5011, ["claude", "--resume"], "h2a-mcp-central-5010-bb.scope")
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    liveCentrals: new Set([5010]),
    // 4100, the worker's central, is NOT alive; 5010 (the live central) and the
    // lane it hosts are, and the orphaned worker itself still runs.
    isAlive: (pid) => pid === 5010 || pid === 5011 || pid === 4242
  });
  assert.deepEqual(plan.reap, [4242], "only the orphaned worker of the dead central is reaped");
  assert.deepEqual(plan.kept.map((p) => p.pid).sort(), [5011, 5010].sort(), "live centrals and their lanes are kept");
});

test("a live central's own identity workers are never reaped", () => {
  const table = [
    proc(4242, [process.execPath, WORKER], "h2a-mcp-central-5010-bb.scope"),
    proc(4243, [process.execPath, WORKER], "h2a-mcp-central-5010-bb.scope")
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set([5010]),
    isAlive: (pid) => pid === 5010
  });
  assert.deepEqual(plan.reap, [], "a live central owns its workers; reaping them would break a running session");
});

test("anything that is not an h2a identity worker is kept, even in a dead scope", () => {
  const table = [
    // An agent lane that happens to live in the dead central's scope: the whole
    // reason this reaper exists. Stopping the scope would SIGKILL it.
    proc(6001, ["claude", "--resume", "abc"], "h2a-mcp-central-4100-aa.scope"),
    proc(6002, ["/usr/bin/codex", "exec"], "h2a-mcp-central-4100-aa.scope"),
    // A look-alike: the trailing segments match, the h2a `dist` tree does not.
    proc(6003, [process.execPath, "/somewhere/else/runtime/identity/worker.js"], "h2a-mcp-central-4100-aa.scope"),
    // A central that is not in any central scope at all (scope isolation off).
    proc(6004, [process.execPath, WORKER], undefined),
    // Already gone: nothing to kill.
    proc(6005, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope", { state: "Z" })
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set([5010]),
    isAlive: (pid) => pid === 6001 || pid === 6002 || pid === 6003 || pid === 6004
  });
  assert.deepEqual(plan.reap, [], "only the h2a identity worker entrypoint in a dead central's scope is reaped");
  assert.deepEqual(plan.kept.map((p) => p.pid), [6001, 6002, 6003, 6004, 6005], "every other process is kept");
});

test("another account's worker is kept: the reaper signals only its own processes", () => {
  const table = [
    proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope", { uid: (UID ?? 0) + 1 }),
    // No uid at all: unproven ownership is refused, never assumed.
    proc(4243, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope", { uid: undefined })
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set(),
    isAlive: () => true
  });
  assert.deepEqual(plan.reap, [], "a uid the caller does not own is not ours to signal");
  assert.deepEqual(plan.kept.map((p) => p.reason), ["other_uid", "other_uid"]);
});

test("a worker newer than the central it names is kept: the pid was reused", () => {
  const central = [process.execPath, "/usr/lib/node_modules/@sentropic/h2a/dist/bin.js", "mcp-central"];
  const table = [
    // 4100 is a NEW central, started later, that took over a pid a dead one
    // used to hold. The worker below still names 4100, but it predates it.
    proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope", { startTime: 9000 }),
    proc(4100, central, "h2a-mcp-central-4100-new.scope", { startTime: 9500 })
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set(),
    isAlive: () => true
  });
  assert.deepEqual(plan.reap, [], "a worker that predates the process now holding its central's pid is not that central's orphan");
  assert.deepEqual(plan.kept.map((p) => p.reason), ["pid_reused", "not_identity_worker"]);
});

test("a lane carrying the worker path as an ARGUMENT is never reaped", () => {
  const table = [
    // `cat dist/runtime/identity/worker.js`, a lane given the path on its
    // command line, an editor, a tail: the path is somewhere in argv, but none
    // of these IS the worker.
    proc(7001, ["cat", WORKER], "h2a-mcp-central-4100-aa.scope"),
    proc(7002, ["vibe", "--prompt", `read ${WORKER}`], "h2a-mcp-central-4100-aa.scope"),
    proc(7003, ["agy", WORKER], "h2a-mcp-central-4100-aa.scope"),
    proc(7004, ["muse", "-f", WORKER, "explain"], "h2a-mcp-central-4100-aa.scope"),
    proc(7005, ["/usr/bin/node", "--require", "/x/preload.js", WORKER], "h2a-mcp-central-4100-aa.scope"),
    // A node that runs something ELSE, with the worker path as a later argument.
    proc(7006, [process.execPath, "/usr/lib/node_modules/@sentropic/h2a/dist/bin.js", WORKER], "h2a-mcp-central-4100-aa.scope")
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set(),
    isAlive: () => true
  });
  assert.deepEqual(plan.reap, [], "matching argv[1] under node is what identifies a worker, not `argv.some`");
  assert.deepEqual(plan.kept.map((p) => p.reason), new Array(6).fill("not_identity_worker"));
});

test("a node flag before the script does not hide a real worker", () => {
  const table = [
    proc(4242, [process.execPath, "--enable-source-maps", WORKER], "h2a-mcp-central-4100-aa.scope")
  ];
  const plan = planOrphanIdentityWorkerReap(table, { uid: UID, liveCentrals: new Set(), isAlive: () => true });
  assert.deepEqual(plan.reap, [4242], "node flags are skipped, then argv is the worker entrypoint");
});

test("a reaped pid is re-proved before the signal: a reused pid is never killed", () => {
  const planned = proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope", { startTime: 9000 });
  const signalled = [];
  const outcome = reapOrphanIdentityWorkers({
    uid: UID,
    liveCentrals: new Set(),
    table: [planned],
    alive: () => true,
    // Between the plan and the signal, 4242 became a lane in the same scope.
    recheck: () => proc(4242, ["claude", "--resume"], "h2a-mcp-central-4100-aa.scope", { startTime: 9100 }),
    kill: (pid, signal) => { signalled.push([pid, signal]); }
  });
  assert.deepEqual(outcome.reaped, [], "the recheck refuses a pid that is no longer the worker we planned for");
  assert.deepEqual(signalled, [], "nothing was signalled");
});

test("the plan names what it keeps and why, so an operator can check it", () => {
  const table = [
    proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope"),
    proc(6001, ["claude"], "h2a-mcp-central-4100-aa.scope")
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set([5010]),
    isAlive: (pid) => pid === 6001 || pid === 4242
  });
  const why = new Map(plan.kept.map((p) => [p.pid, p.reason]));
  assert.equal(why.get(6001), "not_identity_worker", "a lane is kept because it is not an identity worker");
  assert.deepEqual(plan.reap, [4242]);
});

test("the reaper signals each planned pid and NOTHING else — no scope, no group", () => {
  const table = [
    proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope"),
    proc(4243, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope"),
    proc(6001, ["claude", "--resume"], "h2a-mcp-central-4100-aa.scope"),
    proc(5010, [process.execPath, "/usr/lib/node_modules/@sentropic/h2a/dist/bin.js", "mcp-central"], "h2a-mcp-central-5010-bb.scope")
  ];
  const signalled = [];
  const outcome = reapOrphanIdentityWorkers({
    uid: UID,
    liveCentrals: new Set([5010]),
    table,
    alive: () => true,
    recheck: (pid) => table.find((entry) => entry.pid === pid),
    kill: (pid, signal) => { signalled.push([pid, signal]); }
  });
  assert.deepEqual(outcome.reaped, [4242, 4243], "both orphaned workers are reaped");
  assert.deepEqual(signalled, [[4242, "SIGKILL"], [4243, "SIGKILL"]],
    "one SIGKILL per planned pid: never a negative pid (a group), never systemctl");
  assert.deepEqual(outcome.failed, [], "nothing failed");
  // And the effect is nowhere in the planner: it returns data, never actions.
  assert.deepEqual(Object.keys(planOrphanIdentityWorkerReap([], { liveCentrals: new Set(), isAlive: () => true })).sort(), ["kept", "reap"]);
});

test("a signal that fails is reported, never thrown: a cleanup cannot break a central", () => {
  const outcome = reapOrphanIdentityWorkers({
    uid: UID,
    liveCentrals: new Set(),
    table: [proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope")],
    alive: () => true,
    recheck: () => ({ ...proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope") }),
    kill: () => { throw new Error("operation not permitted"); }
  });
  assert.deepEqual(outcome.reaped, [], "a refused signal reaps nothing");
  assert.deepEqual(outcome.failed, [4242], "the failure is reported, not thrown");
});

test("the /proc scan skips what it cannot read instead of throwing", () => {
  const files = {
    "/proc/1/stat": "1 (systemd) S 0 1 1 0 -1",
    "/proc/1/cmdline": "/sbin/init\0",
    "/proc/1/cgroup": "0::/init.scope\n",
    "/proc/2/stat": "2 (gone) Z 1 2 2 0 -1",
    "/proc/2/cmdline": "",
    "/proc/2/cgroup": "0::/x.scope\n"
  };
  const table = readProcTable(
    () => ["1", "2", "3", "self"],
    (path) => { const value = files[path]; if (value === undefined) throw new Error("ENOENT"); return value; },
    () => { throw new Error("ENOENT"); }
  );
  assert.deepEqual(table.map((p) => p.pid), [1, 2], "only readable numeric entries are listed");
  assert.deepEqual(table[1].argv, [], "an empty cmdline is an empty argv, not a crash");
  assert.equal(table[0].cgroup, "0::/init.scope\n");
  assert.equal(table[0].uid, undefined, "a /proc/<pid> that cannot be stat-ed leaves the uid unknown");
  assert.equal(table[0].startTime, undefined, "and a stat line without field 22 leaves the start unknown");
});

test("without a list, the centrals that are alive are the ones the table shows", () => {
  const central = [process.execPath, "/usr/lib/node_modules/@sentropic/h2a/dist/bin.js", "mcp-central"];
  const table = [
    proc(5010, central, "h2a-mcp-central-5010-bb.scope"), // a live central…
    proc(4241, [process.execPath, WORKER], "h2a-mcp-central-5010-bb.scope"), // …keeps its worker
    proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope"), // its central is gone: reaped
    proc(4101, central, "h2a-mcp-central-4101-cc.scope", { state: "Z" }), // a zombie central is dead too
    proc(4243, [process.execPath, WORKER], "h2a-mcp-central-4101-cc.scope")
  ];
  // The pre-signal re-observation reads the same synthetic table: nothing real
  // is inspected or signalled.
  const observe = (pid) => table.find((entry) => entry.pid === pid);
  const outcome = reapOrphanIdentityWorkers({ uid: UID, table, alive: () => true, kill: () => {}, recheck: observe });
  assert.deepEqual(outcome.reaped, [4242, 4243], "only the workers of centrals that are not alive are reaped");
});

test("a starting central reaps the orphans once the marker is its own, and only them", { timeout: 60_000 }, async (t) => {
  if (process.platform !== "linux") return t.skip("Linux /proc and marker profile");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "h2a-reap-wiring-"));
  const root = join(dir, "store"), runtimeBase = join(dir, "run"), home = join(dir, "home");
  for (const p of [root, runtimeBase, home]) mkdirSync(p, { recursive: true, mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: runtimeBase, H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0" };
  const calls = [];
  const signals = [];
  // The seam: no /proc is read and no process is signalled for real, but the
  // call IS the production one, at the production moment, with the production
  // wiring. A central that reaped on its own behalf is the bug this guards.
  const reap = () => {
    calls.push({ markerOwned: true });
    return { reaped: [4242, 4243], failed: [] };
  };
  let central;
  t.after(async () => {
    await central?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  central = await startCentralMcpServer({
    root, runtimeBase, env, idleTimeoutMs: 60_000,
    reapOrphanIdentityWorkers: (options) => { signals.push(options); return reap(); }
  });
  assert.equal(central.kind, "started");
  assert.equal(calls.length, 1, "a starting central reaps exactly once");
  assert.equal(signals.length, 1, "the reap goes through the injected reaper, never the real /proc");
  assert.equal(typeof signals[0].log, "function", "the reaper reports through the central's log");
});

test("a failed reap is logged and never stops the central from serving", { timeout: 60_000 }, async (t) => {
  if (process.platform !== "linux") return t.skip("Linux /proc and marker profile");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "h2a-reap-fail-"));
  const root = join(dir, "store"), runtimeBase = join(dir, "run"), home = join(dir, "home");
  for (const p of [root, runtimeBase, home]) mkdirSync(p, { recursive: true, mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: runtimeBase, H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0" };
  let central;
  t.after(async () => {
    await central?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  central = await startCentralMcpServer({
    root, runtimeBase, env, idleTimeoutMs: 60_000,
    reapOrphanIdentityWorkers: () => { throw new Error("proc table unreadable"); }
  });
  assert.equal(central.kind, "started", "a cleanup failure must not cost the central its start");
});

test("a precheck run reaps nothing: it never owns the marker", { timeout: 60_000 }, async (t) => {
  if (process.platform !== "linux") return t.skip("Linux /proc and marker profile");
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "h2a-reap-precheck-"));
  const root = join(dir, "store"), runtimeBase = join(dir, "run"), home = join(dir, "home");
  for (const p of [root, runtimeBase, home]) mkdirSync(p, { recursive: true, mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: runtimeBase, H2A_MCP_CENTRAL_SYSTEMD_SCOPE: "0" };
  let calls = 0;
  let central;
  t.after(async () => {
    await central?.stop().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await startCentralMcpServer({
    root, runtimeBase, env, precheck: true, idleTimeoutMs: 60_000,
    reapOrphanIdentityWorkers: () => { calls++; return { reaped: [], failed: [] }; }
  }).then((c) => { central = c; }, () => { /* precheck may refuse; the point is the count */ });
  assert.equal(calls, 0, "a precheck does not own the marker, so it reaps nothing");
});

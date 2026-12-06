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
 * table: nothing here reads or signals anything real.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  planOrphanIdentityWorkerReap,
  reapOrphanIdentityWorkers,
  readProcTable
} from "../dist/runtime/handover/identity-worker-reap.js";

const WORKER = "/usr/lib/node_modules/@sentropic/h2a/dist/runtime/identity/worker.js";

/** A ps-like table entry: pid, state, argv, and the scope its cgroup names. */
const proc = (pid, argv, scope, extra = {}) => ({
  pid,
  state: "S",
  argv,
  cgroup: scope === undefined ? "/user.slice/user-1000.slice/session-2.scope" : `/user.slice/user-1000.slice/app.slice/${scope}`,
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
    liveCentrals: new Set([5010]),
    isAlive: (pid) => pid === 6001 || pid === 6002 || pid === 6003 || pid === 6004
  });
  assert.deepEqual(plan.reap, [], "only the h2a identity worker entrypoint in a dead central's scope is reaped");
  assert.deepEqual(plan.kept.map((p) => p.pid), [6001, 6002, 6003, 6004, 6005], "every other process is kept");
});

test("the plan names what it keeps and why, so an operator can check it", () => {
  const table = [
    proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope"),
    proc(6001, ["claude"], "h2a-mcp-central-4100-aa.scope")
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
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
    liveCentrals: new Set([5010]),
    table,
    alive: () => true,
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
    liveCentrals: new Set(),
    table: [proc(4242, [process.execPath, WORKER], "h2a-mcp-central-4100-aa.scope")],
    alive: () => true,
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
    (path) => { const value = files[path]; if (value === undefined) throw new Error("ENOENT"); return value; }
  );
  assert.deepEqual(table.map((p) => p.pid), [1, 2], "only readable numeric entries are listed");
  assert.deepEqual(table[1].argv, [], "an empty cmdline is an empty argv, not a crash");
  assert.equal(table[0].cgroup, "0::/init.scope\n");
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
  const outcome = reapOrphanIdentityWorkers({ table, alive: () => true, kill: () => {} });
  assert.deepEqual(outcome.reaped, [4242, 4243], "only the workers of centrals that are not alive are reaped");
});

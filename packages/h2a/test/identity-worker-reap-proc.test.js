/**
 * Storm 5 — the reaper reads a REAL `/proc`, and never signals what it cannot
 * prove.
 *
 * The first reaper was written against a hand-made cgroup string and passed its
 * own tests; on a real Linux host it reaped nothing. `/proc/<pid>/cgroup` is
 * `0::/user.slice/.../h2a-mcp-central-4100-aa.scope\n` — a controller id, a
 * newline and a nested path — and `split("/")` on that never yields a segment
 * that ends with `.scope`. With the parse fixed, the guards matter just as much:
 *
 *   - only the CURRENT user's processes are candidates (another account's pid
 *     is not ours to signal, whatever its argv says);
 *   - a pid is identified by `(pid, startTime)`, so a REUSED pid is never taken
 *     for the dead central, and a worker younger than the central it is said to
 *     belong to is not reaped either — it was forked by whichever process owns
 *     the dead central's pid NOW;
 *   - the worker is recognised by `argv[1]` being the h2a `worker.js` under
 *     node, never by `argv.some(...)`: a lane (`vibe`, `claude`, `agy`, `muse`)
 *     that merely CARRIES a worker path in its arguments is a live session, and
 *     SIGKILLing it is the incident this reaper exists to prevent.
 *
 * Everything below is synthetic: no real /proc is read, no real pid exists.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  centralPidOf,
  centralScopeOf,
  isIdentityWorkerArgv,
  planOrphanIdentityWorkerReap,
  reapOrphanIdentityWorkers,
  readProcTable
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/identity-worker-reap";

const UID = 1000;
const WORKER = "/usr/lib/node_modules/@sentropic/h2a/dist/runtime/identity/worker.js";
const CENTRAL = "/usr/lib/node_modules/@sentropic/h2a/dist/bin.js";

/**
 * A `/proc/<pid>/stat` line, built FIELD BY FIELD in the kernel's own numbering
 * (state is #3, starttime is #22) so a fixture can never lie about which field
 * it sets. Everything unset is 0.
 */
const stat = (pid, { state = "S", startTime = 5000 } = {}) => {
  const fields = { 1: pid, 2: "(node)", 3: state, 4: 1, 5: pid, 6: pid, 22: startTime };
  const last = 52;
  return Array.from({ length: last }, (_, i) => String(fields[i + 1] ?? 0)).join(" ");
};

/** A `/proc/<pid>/cgroup` content, exactly as a v2 host writes it. */
const cgroup = (scope) => `0::/user.slice/user-1000.slice/user@1000.service/app.slice/${scope}\n`;

/** One table entry, as `readProcTable` would produce it from a real /proc. */
const proc = (pid, argv, scope, extra = {}) => ({
  pid,
  state: "S",
  argv,
  cgroup: scope === undefined ? "0::/user.slice/user-1000.slice/session-2.scope\n" : cgroup(scope),
  uid: UID,
  startTime: 9000,
  ...extra
});

const worker = (pid, scope, extra = {}) => proc(pid, [process.execPath, WORKER], scope, extra);
const central = (pid, scope, extra = {}) => proc(pid, [process.execPath, CENTRAL, "mcp-central"], scope, extra);

test("a real cgroup line names its central scope, newline and controller id included", () => {
  assert.equal(
    centralScopeOf(cgroup("h2a-mcp-central-4100-abcdef12.scope")),
    "h2a-mcp-central-4100-abcdef12.scope",
    "the trailing newline and the `0::` prefix must not survive the parse"
  );
  // Every controller line, in the order the kernel lists them.
  assert.equal(
    centralScopeOf("1:name=systemd:/user.slice/app.slice/h2a-mcp-central-4100-aa.scope\n0::/user.slice/x.scope\n"),
    "h2a-mcp-central-4100-aa.scope"
  );
  // A handover scope carries its generation: h2a-mcp-central-t<e>-a<a>-<pid>-<hex>.scope
  assert.equal(centralPidOf(centralScopeOf(cgroup("h2a-mcp-central-t7-a2-4100-deadbeef.scope"))), 4100,
    "a generation-named central scope still names its pid");
  assert.equal(centralScopeOf(cgroup("h2a-mcp-central.scope")), undefined,
    "the shared unit without a pid names no central");
});

test("an identity worker is argv[1] under node, never a path carried as an argument", () => {
  assert.equal(isIdentityWorkerArgv([process.execPath, WORKER]), true);
  // A node fork with its own flags still has the script as the first non-flag
  // argument.
  assert.equal(isIdentityWorkerArgv([process.execPath, "--enable-source-maps", WORKER]), true);
  // THE incident: a lane that mentions the worker path in its arguments.
  for (const lane of ["vibe", "claude", "agy", "muse", "codex"]) {
    assert.equal(isIdentityWorkerArgv([`/usr/bin/${lane}`, "--resume", WORKER]), false,
      `a ${lane} lane carrying the worker path is not an identity worker`);
  }
  // A shell that would RUN the worker is still not the worker.
  assert.equal(isIdentityWorkerArgv(["/bin/sh", "-c", `node ${WORKER}`]), false);
  // A look-alike that is not an h2a dist tree.
  assert.equal(isIdentityWorkerArgv([process.execPath, "/somewhere/else/runtime/identity/worker.js"]), false);
});

test("another user's process is never a candidate, whatever its argv", () => {
  const table = [
    worker(4242, "h2a-mcp-central-4100-aa.scope", { uid: 1001 }),
    worker(4243, "h2a-mcp-central-4100-aa.scope")
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set([5010]),
    isAlive: () => true
  });
  assert.deepEqual(plan.reap, [4243], "only the current user's worker may be signalled");
  assert.equal(plan.kept.find((k) => k.pid === 4242)?.reason, "other_uid");
});

test("a reused pid is not mistaken for the dead central", () => {
  // The central pid 4100 now belongs to something else, started AFTER its
  // worker: the worker cannot be that central's child any more, and reaping it
  // would kill a live central's worker.
  const table = [
    central(4100, "h2a-mcp-central-4100-aa.scope", { startTime: 9500 }),
    worker(4242, "h2a-mcp-central-4100-aa.scope", { startTime: 9000 })
  ];
  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set(),
    isAlive: () => true
  });
  assert.deepEqual(plan.reap, [], "a worker older than the process now holding its central's pid is kept");
  assert.equal(plan.kept.find((k) => k.pid === 4242)?.reason, "pid_reused");

  // The genuine case: the central started BEFORE its worker and is gone.
  const dead = planOrphanIdentityWorkerReap(
    [central(4100, "h2a-mcp-central-4100-aa.scope", { startTime: 9000, state: "Z" }), worker(4242, "h2a-mcp-central-4100-aa.scope")],
    { uid: UID, liveCentrals: new Set(), isAlive: () => true }
  );
  assert.deepEqual(dead.reap, [4242], "a worker newer than its dead central is an orphan");
});

test("readProcTable gives the planner a table it can actually decide on", () => {
  const files = {
    "/proc/4100/stat": stat(4100, { state: "Z", startTime: 8000 }),
    "/proc/4100/cmdline": `${process.execPath}\0${CENTRAL}\0mcp-central\0`,
    "/proc/4100/cgroup": "1:name=systemd:/user.slice/app.slice/h2a-mcp-central-4100-aa.scope\n0::/user.slice/app.slice/h2a-mcp-central-4100-aa.scope\n",
    "/proc/4242/stat": stat(4242, { startTime: 9000 }),
    "/proc/4242/cmdline": `${process.execPath}\0${WORKER}\0`,
    "/proc/4242/cgroup": "1:name=systemd:/user.slice/app.slice/h2a-mcp-central-4100-aa.scope\n0::/user.slice/app.slice/h2a-mcp-central-4100-aa.scope\n",
    // A lane in the same scope, carrying the worker path as an argument.
    "/proc/5001/stat": stat(5001, { startTime: 9000 }),
    "/proc/5001/cmdline": `/usr/bin/vibe\0--relaunch\0${WORKER}\0`,
    "/proc/5001/cgroup": "0::/user.slice/app.slice/h2a-mcp-central-4100-aa.scope\n"
  };
  const read = (path) => {
    const value = files[path];
    if (value !== undefined) return value;
    if (/^\/proc\/\d+\/stat$/.test(path)) throw new Error("ENOENT");
    throw new Error(`unexpected read ${path}`);
  };
  const table = readProcTable(() => ["4100", "4242", "5001", "self", "uptime"], read, () => ({ uid: UID }));
  assert.deepEqual(table.map((p) => p.pid), [4100, 4242, 5001], "only readable numeric entries");
  assert.equal(table[0].startTime, 8000, "starttime is field 22 of /proc/<pid>/stat");
  assert.equal(table[1].uid, UID);

  const plan = planOrphanIdentityWorkerReap(table, {
    uid: UID,
    liveCentrals: new Set(),
    isAlive: () => true
  });
  assert.deepEqual(plan.reap, [4242],
    "readProcTable and the planner agree on a real cgroup, and the lane beside the worker is spared");
});

test("the kill re-checks the pid identity: a table that went stale signals nothing", () => {
  const table = [worker(4242, "h2a-mcp-central-4100-aa.scope")];
  const signalled = [];
  const outcome = reapOrphanIdentityWorkers({
    uid: UID,
    liveCentrals: new Set(),
    table,
    alive: () => true,
    // Between the scan and the signal, pid 4242 became somebody else.
    recheck: () => ({ pid: 4242, startTime: 9500, uid: UID, argv: ["/usr/bin/vibe"] }),
    kill: (pid, signal) => { signalled.push([pid, signal]); }
  });
  assert.deepEqual(signalled, [], "a pid whose identity changed since the scan is never signalled");
  assert.deepEqual(outcome.reaped, [], "and it is reported, not killed");
  assert.deepEqual(outcome.changed, [4242], "the refusal is typed");
});

test("a scope, a group or another uid is never signalled, even when the plan is empty", () => {
  const table = [
    worker(4242, "h2a-mcp-central-4100-aa.scope"),
    proc(6001, ["/usr/bin/vibe", "--resume"], "h2a-mcp-central-4100-aa.scope"),
    worker(6002, "h2a-mcp-central-4100-aa.scope", { uid: 0 })
  ];
  const signalled = [];
  const outcome = reapOrphanIdentityWorkers({
    uid: UID,
    liveCentrals: new Set(),
    table,
    alive: () => true,
    recheck: (pid) => table.find((entry) => entry.pid === pid),
    kill: (pid, signal) => { signalled.push([pid, signal]); }
  });
  assert.deepEqual(signalled, [[4242, "SIGKILL"]], "one pid, one signal, and nothing else");
  assert.deepEqual(outcome.reaped, [4242]);
  assert.deepEqual(outcome.failed, []);
});

/**
 * Storm 1 — an identity worker NEVER outlives its MCP central.
 *
 * The central forks one worker per attachment (and, since storm 2, at most a
 * bounded number at once). When a central dies its children are reparented:
 * nothing signals them, and a systemd scope is only torn down by systemd, never
 * by the death of the process inside it. Each orphan keeps a full V8 heap and a
 * slot in the dead central's scope.
 *
 * What is measured, on the REAL forked worker (`dist/runtime/identity/worker.js`)
 * against a private synthetic store root — never live state:
 *   - the IPC channel closing ends the worker (`disconnect`);
 *   - a worker that CANNOT observe its channel — its `disconnect` subscription is
 *     replaced and it holds a live handle, so Node's own drain-and-exit cannot
 *     fire — must still end on its own once its parent is gone. Only a periodic
 *     parent check can do that, and that check is what this file pins.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const WORKER = fileURLToPath(new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/identity/worker.js", import.meta.url));

/** A private store root with the minimal layout the worker's resolver expects. */
function storeRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "identity-worker-parent-death-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ["registry", "identity", "keys"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "registry", "instances.jsonl"), "");
  writeFileSync(join(dir, "registry", "keys.jsonl"), "");
  return dir;
}

/**
 * The process state from `/proc/<pid>/stat`, or undefined once the pid is gone.
 * A zombie has already exited and is only waiting to be reaped, so it counts as
 * gone: no CPU, no memory, nothing left to leak.
 */
function procState(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(") ") + 2).split(" ")[0];
  } catch {
    return undefined;
  }
}

const gone = (pid) => procState(pid) === undefined || procState(pid) === "Z";

async function waitForGone(pidOrPids, timeoutMs) {
  const pids = Array.isArray(pidOrPids) ? pidOrPids : [pidOrPids];
  const allGone = () => pids.every((pid) => gone(pid));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (allGone()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return allGone();
}

/**
 * A parent that forks the REAL worker and reports the pid Node hands it, then
 * waits. The test always addresses `parent.pid`, never an inherited ppid: a
 * launcher between this process and the child would otherwise receive the
 * signal instead.
 *
 * Every pid this fixture creates is tracked and SIGKILLed in `after` — on pass,
 * on failure and on timeout — as a process GROUP where it has one, so no worker
 * survives the run. The parent holds no lifetime of its own: a parked timer
 * either expires mid-test on a loaded box or, unref'd, is no lifetime at all.
 * It waits on the child's channel instead, which lives exactly as long as the
 * worker does.
 */
function forkedWorker(t, { cwd, preload }) {
  const script = `
    const { fork } = require('node:child_process');
    const child = fork(${JSON.stringify(WORKER)}, [], {
      cwd: ${JSON.stringify(cwd)},
      env: { ...process.env, ...(${JSON.stringify(preload ?? null)} === null
        ? {}
        : { NODE_OPTIONS: "--require=" + ${JSON.stringify(preload ?? "")} }) },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    process.stdout.write(child.pid + '\\n');
  `;
  const parent = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const pids = [parent.pid];
  const track = (pid) => { if (Number.isInteger(pid) && !pids.includes(pid)) pids.push(pid); };
  t.after(async () => {
    for (const pid of [...pids].reverse()) {
      try { process.kill(-pid, "SIGKILL"); } catch { /* group already gone */ }
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    await waitForGone(pids, 5_000);
    const survivors = pids.filter((pid) => !gone(pid));
    assert.deepEqual(survivors, [], `fixture pids must not survive the test: ${survivors.join(", ")}`);
  });
  const workerPid = new Promise((resolve, reject) => {
    let buf = "";
    parent.stdout.on("data", (chunk) => {
      buf += String(chunk);
      const line = buf.split("\n")[0];
      if (/^\d+$/.test(line ?? "")) { track(Number(line)); resolve(Number(line)); }
    });
    parent.on("exit", () => reject(new Error("parent exited before reporting a worker pid")));
  });
  return { parent, workerPid };
}

test("the worker ends when its IPC channel closes", async (t) => {
  const dir = storeRoot(t);
  const { parent, workerPid } = forkedWorker(t, { cwd: dir });
  const pid = await workerPid;
  // Let the worker boot its module graph before it can be judged.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const before = procState(pid);
  assert.ok(before !== undefined && before !== "Z", `the worker runs before its parent dies (state ${before})`);
  // The parent stays ALIVE and nothing reparents the worker: only the channel
  // closing can explain an exit.
  parent.kill("SIGTERM");
  assert.equal(await waitForGone(pid, 5_000), true, "a worker whose channel closed must not linger");
});

test("the worker ends on its own when its parent is gone, even with its channel unobservable", async (t) => {
  const dir = storeRoot(t);
  // Two controls, both required for this to prove the parent CHECK and nothing
  // else: (a) the worker's 'disconnect' subscription is dropped, (b) a real live
  // handle keeps its event loop from draining, so Node's own channel-death exit
  // cannot fire either. Measured on main: with both in place the worker stays in
  // state S indefinitely after its parent dies.
  const preload = join(dir, "unobservable-channel.cjs");
  writeFileSync(preload, `
    const net = require('node:net');
    const { EventEmitter } = require('node:events');
    const on = EventEmitter.prototype.on;
    EventEmitter.prototype.on = function (event, listener) {
      if (event === 'disconnect' && this === process) return this;
      return on.call(this, event, listener);
    };
    net.createServer().listen(0, '127.0.0.1');
    setTimeout(() => {}, 600_000);
  `);
  const { parent, workerPid } = await forkedWorker(t, { cwd: dir, preload });
  const pid = await workerPid;
  // Give the worker its full boot before the parent disappears.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const before = procState(pid);
  assert.ok(before !== undefined && before !== "Z", `the worker runs before its parent dies (state ${before})`);
  // Kill ONLY the parent: no signal ever reaches the worker.
  process.kill(parent.pid, "SIGKILL");
  const exited = await waitForGone(pid, 20_000);
  if (!exited) {
    const state = procState(pid);
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    assert.fail(`a reparented worker must not outlive its central (still state ${state})`);
  }
});

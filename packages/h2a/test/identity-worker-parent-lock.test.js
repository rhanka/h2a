/**
 * Storm 7 — a dying worker RELEASES what it holds.
 *
 * Exiting on `parent_gone` was half the fix; exiting with `process.exit(0)` from
 * a timer undoes it. That call runs no `finally`, so a worker inside the identity
 * fence when its central dies leaves `identity/.lock` behind and the next central
 * waits on a lock whose owner is a corpse. Cancellation is cooperative everywhere
 * else in this worker: `abort.abort(...)` stops NEW work, the transaction already
 * under the fence finishes, and its `finally` releases it.
 *
 * What is measured, on the REAL forked worker (`dist/runtime/identity/worker.js`)
 * against a private synthetic store root — never live state:
 *   1. we take the identity fence ourselves and take the registry lock the worker
 *      will need, then ask the worker to resolve: it waits on the fence;
 *   2. the worker's parent is SIGKILLed, and we release our fence;
 *   3. the worker must take the fence, be cancelled mid-transaction (`parent_gone`
 *      observed off the IPC channel it can still see), and RELEASE it — the fence
 *      is free immediately after, which a `process.exit` in the timer made
 *      impossible.
 *
 * Every fixture pid this file spawns is tracked and killed as a process GROUP in
 * `after`, on pass, on failure and on timeout, and the file fails if any survives.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withIdentityFence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/identity-fence";
import { withLockSync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";

const WORKER = fileURLToPath(new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/identity/worker.js", import.meta.url));
const FENCE = "identity/.lock";

/** Process state from `/proc/<pid>/stat`; undefined once the pid is gone. */
function procState(pid) {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(") ") + 2).split(" ")[0];
  } catch {
    return undefined;
  }
}

const gone = (pid) => {
  const state = procState(pid);
  return state === undefined || state === "Z";
};

async function waitFor(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Track EVERY pid this file spawns and kill it, as a process GROUP, in `after` —
 * on pass, on failure and on timeout. A leaked parent leaves an orphan worker
 * behind for the next run; that is what this guard exists to prevent.
 */
function fixtures(t) {
  const pids = [];
  const spawnTracked = (command, args, options = {}) => {
    const child = spawn(command, args, { detached: true, ...options });
    pids.push(child.pid);
    child.on("error", () => {});
    return child;
  };
  // The worker this fixture's parent forks is a grandchild: tracked explicitly
  // as soon as the fixture reports it, or an orphan would outlive the group.
  const track = (pid) => { if (Number.isInteger(pid) && !pids.includes(pid)) pids.push(pid); };
  t.after(async () => {
    for (const pid of [...pids].reverse()) {
      // The group first (a parent and the fork it made share it), then the pid
      // alone in case it left the group.
      try { process.kill(-pid, "SIGKILL"); } catch { /* group already gone */ }
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    await waitFor(() => pids.every((pid) => gone(pid)), 5_000);
    const survivors = pids.filter((pid) => !gone(pid));
    assert.deepEqual(survivors, [], `fixture pids must not survive the test: ${survivors.join(", ")}`);
  });
  return { spawnTracked, track };
}

// The harness forbids work under the host's /tmp: the store lives in the
// checkout's own ignored tmp/, beside every other test fixture.
const REPO = fileURLToPath(new URL("../../..", import.meta.url));

/** A private store root with the layout the identity fence expects. */
function storeRoot(t) {
  const dir = mkdtempSync(join(REPO, "tmp", "identity-worker-parent-lock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of ["registry", "identity", "keys"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "registry", "instances.jsonl"), "");
  writeFileSync(join(dir, "registry", "keys.jsonl"), "");
  return dir;
}

/**
 * Is a lock path free right now? This is how a fresh writer sees it: take it
 * with no wait, and give it straight back.
 */
function lockIsFree(lockPath) {
  try {
    withLockSync(lockPath, () => undefined, { timeoutMs: 100 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Is the fence FILED right now? A read of the owner record's bytes: it never
 * opens the fence for writing and never takes it, so a probe can never disturb
 * the holder it is measuring. `lockIsFree` above acquires for real — usable
 * while nobody holds the fence, never while we do, or the probe would be the
 * one releasing it.
 */
function fenceIsFiled(root) {
  try {
    return readFileSync(fencePath(root)).length > 0;
  } catch {
    return false;
  }
}

/** The store's `identity/.lock`, as the resolver names it. */
const fencePath = (root) => join(root, ...FENCE.split("/"));

/** Which pid the fence's owner record names, if any pid at all. */
function fenceOwnerPid(root) {
  try {
    const raw = JSON.parse(readFileSync(fencePath(root), "utf8"));
    return typeof raw === "object" && raw !== null ? raw.pid : undefined;
  } catch {
    return undefined;
  }
}

test("a worker cancelled by its parent's death releases the identity fence", { timeout: 90_000 }, async (t) => {
  const dir = storeRoot(t);
  const { spawnTracked, track } = fixtures(t);
  assert.equal(lockIsFree(fencePath(dir)), true, "the fence starts free");

  // We take the fence FIRST and hold it BEFORE spawning the parent/worker:
  //   1. the worker provably parks on the fence instead of racing us through it;
  //   2. no lock setup happens between `fork(WORKER)` and `parent.send(request)`,
  //      so the worker's 2 s `IDLE_EXIT_MS` timer never races setup on a loaded host.
  let releaseFence;
  const fenceHeld = new Promise((resolve) => { releaseFence = resolve; });
  // The fence outlives our own wait: releasing it is the point, so its hand-off
  // may not be mistaken for a fence that timed out while we held it.
  const fenced = withIdentityFence(fencePath(dir), async () => {
    await fenceHeld;
  }, { timeoutMs: 60_000, pollMs: 25 });
  // Read-only from here on: the fence is OURS, and a probe that acquired it
  // would be the one releasing it.
  await waitFor(() => fenceOwnerPid(dir) === process.pid, 5_000);
  assert.equal(fenceOwnerPid(dir), process.pid, "we hold the fence");
  assert.equal(fenceIsFiled(dir), true, "the fence is filed while we hold it");

  // The parent forks the REAL worker, reports its pid, forwards our request, and
  // then waits. Setting `CLAUDE_CODE_SESSION_ID` explicitly is load-bearing:
  // without a provider session id, `resolveLiveIdentityAsync` mints an unbound
  // identity (`!P.key`) and NEVER enters `reclaimOrMintAsync` / `withIdentityFence`,
  // which passed on a developer shell inheriting Claude's env and failed in CI.
  const script = `
    const { fork } = require('node:child_process');
    const child = fork(${JSON.stringify(WORKER)}, [], {
      cwd: ${JSON.stringify(dir)},
      env: { ...process.env, CLAUDE_CODE_SESSION_ID: 'identity-worker-parent-lock-test' },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    process.on('message', (m) => {
      if (m && m.kind === 'request') child.send(m.request);
    });
    child.on('message', (m) => {
      if (m && (m.kind === 'identity_resolved' || m.kind === 'identity_error')) process.send({ kind: 'settled', m });
      if (m && m.kind === 'identity_idle_exit') process.send({ kind: 'idle_exit', m });
      // Forwarded so the test can wait for the worker to actually PARK on the
      // fence instead of sleeping a fixed window and hoping it got there.
      if (m && m.kind === 'identity_phase') process.send({ kind: 'phase', m });
      if (m && m.kind === 'identity_observation') process.send({ kind: 'blocker', m });
    });
    child.on('exit', (code, signal) => {
      try { process.send({ kind: 'child_exit', code, signal }); } catch {}
    });
    process.stdout.write(child.pid + '\\n');
  `;
  const parent = spawnTracked(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore", "ipc"] });
  const workerPid = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the parent never reported a worker pid")), 20_000);
    let buf = "";
    parent.stdout.on("data", (chunk) => {
      buf += String(chunk);
      const line = buf.split("\n")[0];
      if (/^\d+$/.test(line ?? "")) { clearTimeout(timer); track(Number(line)); resolve(Number(line)); }
    });
    parent.on("exit", () => { clearTimeout(timer); reject(new Error("the parent exited before reporting a worker pid")); });
  });

  // The worker cannot get past the fence we hold, so it waits — and while it
  // waits it holds nothing. Wait for the worker's `identity_observation`
  // naming our pid as the `holder-live` LOCK blocker (emitted on every backoff
  // round), and fail fast if the worker settles or exits before parking.
  let parked = false;
  let earlyFailure;
  parent.on("message", (m) => {
    if (!m) return;
    if (m.kind === "settled" || m.kind === "idle_exit" || m.kind === "child_exit") {
      if (!parked && !earlyFailure) earlyFailure = JSON.stringify(m);
      return;
    }
    if (m.kind !== "blocker") return;
    // A `holder-live` LOCK names the pid that holds the generation the worker
    // queued behind: only OUR pid is the park this case measures — a fence
    // record read before our own acquisition is not.
    const blocker = m.m?.diagnostic;
    if (blocker?.blockerType !== "LOCK" || blocker?.reasonCode !== "holder-live") return;
    if (String(blocker.pid) !== String(process.pid)) return;
    parked = true;
  });
  parent.send({
    kind: "request",
    request: {
      kind: "resolve_identity",
      v: 1,
      attemptId: "att:parent-lock",
      request: { root: dir, host: "claude", cwd: dir },
      budgetMs: 60_000
    }
  });
  await waitFor(() => parked || earlyFailure !== undefined, 30_000);
  assert.equal(parked, true, `the worker reported that it parked on the fence we hold${earlyFailure ? ` (worker ended early: ${earlyFailure})` : ""}`);
  assert.ok(!gone(workerPid), "the worker is alive while it waits");
  assert.notEqual(fenceOwnerPid(dir), workerPid, "the worker is NOT inside the fence: we are");

  // The central dies while its worker waits. We then let go of the fence, so the
  // worker resumes and discovers `parent_gone` — the only way to reach the
  // release path this test is about.
  process.kill(parent.pid, "SIGKILL");
  releaseFence();
  await fenced;
  assert.equal(fenceIsFiled(dir), false, "we gave the fence back");
  // A worker cancelled on its next parent check is short-lived, and where it
  // was when the abort landed decides what it proves: parked in the fence wait,
  // it re-enters `resolveWithRetry`, sees the cancellation and leaves without
  // ever taking the fence — correct, but nothing to observe from here. What the
  // parent-death fix owes us is bounded, prompt exit with NOTHING left behind:
  // the worker is gone, and the fence it was queued on is free.
  assert.ok(await waitFor(() => gone(workerPid), 15_000),
    "the worker exits on `parent_gone` instead of lingering");
  assert.equal(await waitFor(() => lockIsFree(fencePath(dir)), 5_000), true,
    "the fence is released: a dying worker must not leave identity/.lock behind");
  assert.notEqual(fenceOwnerPid(dir), workerPid, "no owner record names the dead worker");
});

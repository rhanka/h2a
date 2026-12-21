import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, mkdirSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MutationLockUnavailableError,
  mutationLockAsync,
  withPresenceMutationAsync,
  establishWriterControl,
  resolveMutationFlock,
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";
import { LaunchJournal } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/launch-memo";
import {
  handleH2aRun,
  executeH2aRunWithSpawn,
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/agent-launch";

const IDENTITY = { machineId: "1".repeat(32), bootId: randomUUID(), pidNamespace: "1", nsNet: "1", pid: process.pid, startTime: 1 };

function freshDir() {
  return mkdtempSync(join(tmpdir(), "h2a-mutleak-"));
}

// Some seams (scopedLaunchEnv) refuse the host /tmp; use the repo scratchpad.
// test/ -> packages/h2a -> packages -> repository root.
// test/ -> packages/h2a -> packages -> repository root.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
function freshRepoDir() {
  const base = join(repoRoot, "tmp", ".h2a-tmp");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(base, "mutleak-"));
}

async function settle() {
  await new Promise(resolve => setTimeout(resolve, 15));
}

test("nonBlocking refusal while a turn is held carries holder, age and local-queue source", async () => {
  const dir = freshDir();
  try {
    const holder = mutationLockAsync(dir, () => "held", { label: "test-holder" });
    await assert.rejects(
      mutationLockAsync(dir, () => "x", { nonBlocking: true, label: "test-waiter" }),
      err => err instanceof MutationLockUnavailableError
        && err.code === "mutation_lock_unavailable"
        && err.holder === "test-holder"
        && err.source === "local-queue"
        && typeof err.holderAgeMs === "number" && err.holderAgeMs >= 0);
    assert.equal(await holder, "held");
    await settle();
    assert.equal(await mutationLockAsync(dir, () => "next", { nonBlocking: true }), "next");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a turn whose critical section throws does not block the next nonBlocking acquire", async () => {
  const dir = freshDir();
  try {
    const holder = mutationLockAsync(dir, () => { throw new Error("boom-holder"); }, { label: "thrower" });
    await assert.rejects(holder, /boom-holder/);
    assert.equal(await mutationLockAsync(dir, () => "after", { nonBlocking: true }), "after");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a timed-out waiter releases its queue slot; the next acquire succeeds", async () => {
  const dir = freshDir();
  let holder;
  let gone;
  let holderFd;
  try {
    // Another PROCESS holds the kernel flock well past the waiter's budget, so the
    // predecessor is reliably LIVE: the waiter must refuse on its own deadline
    // instead of depending on how fast a same-process holder departs.
    holderFd = openSync(join(dir, ".mutation.lock"), "w+", 0o600);
    holder = spawn(resolveMutationFlock(), ["--exclusive", "--timeout", "3.000", "3"],
      { stdio: ["ignore", "ignore", "inherit", holderFd], env: {} });
    gone = new Promise(resolve => holder.once("exit", resolve));
    await new Promise(resolve => setTimeout(resolve, 100));
    const started = performance.now();
    await assert.rejects(
      mutationLockAsync(dir, () => "x", { timeoutMs: 150, waitMs: 150, label: "waiter" }),
      err => err instanceof MutationLockUnavailableError && err.code === "mutation_lock_unavailable");
    // The waiter honours its own budget: it never inherits the holder's window.
    assert.ok(performance.now() - started < 1000, "the waiter outlived its bounded deadline");
    holder.kill("SIGKILL");
    await gone;
    // This process passed its own copy of the lock fd to the child; close it, or
    // the lock stays held by us and the next acquire could never succeed.
    closeSync(holderFd);
    holderFd = undefined;
    assert.equal(await mutationLockAsync(dir, () => "after", { nonBlocking: true }), "after");
  } finally {
    holder?.kill("SIGKILL");
    if (holderFd !== undefined) closeSync(holderFd);
    await settle();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("an aborted waiter rejects promptly and releases its turn", async () => {
  const dir = freshDir();
  try {
    const holder = mutationLockAsync(dir, () => "hold", { label: "holder" });
    const ctrl = new AbortController();
    const waiter = mutationLockAsync(dir, () => "never", { signal: ctrl.signal, timeoutMs: 10000, label: "waiter" });
    ctrl.abort();
    await assert.rejects(waiter, err => err.name === "AbortError");
    assert.equal(await holder, "hold");
    await settle();
    assert.equal(await mutationLockAsync(dir, () => "after", { nonBlocking: true }), "after");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bounded waiter gives the kernel flock only what is left of its deadline", async () => {
  const dir = freshDir();
  let holder;
  try {
    // Another PROCESS holds the flock for far longer than the waiter's budget.
    // The local queue is empty for the waiter, so the only bound left is the
    // kernel child: it must inherit the remaining deadline, not `waitMs` again.
    holder = spawn(resolveMutationFlock(), ["--exclusive", "--timeout", "4.000", "3"],
      { stdio: ["ignore", "ignore", "inherit", openSync(join(dir, ".mutation.lock"), "w+", 0o600)], env: {} });
    await new Promise(resolve => setTimeout(resolve, 120));
    const started = performance.now();
    await assert.rejects(
      mutationLockAsync(dir, () => "x", { timeoutMs: 150, waitMs: 150, label: "waiter" }),
      err => err instanceof MutationLockUnavailableError && err.source === "kernel-flock");
    assert.ok(performance.now() - started < 1000, "the waiter outlived its bounded deadline");
  } finally {
    holder?.kill("SIGKILL");
    await settle();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MutationLockUnavailableError carries holder, age and source", () => {
  const err = new MutationLockUnavailableError({ status: 1, signal: null, holder: "h2a_run", holderAgeMs: 42, source: "kernel-flock" });
  assert.equal(err.code, "mutation_lock_unavailable");
  assert.equal(err.holder, "h2a_run");
  assert.equal(err.holderAgeMs, 42);
  assert.equal(err.source, "kernel-flock");
});

// --- Post-spawn bookkeeping (addendum): a lane already spawned is never a refusal.

function makeJournal(dir, { failOn, failError } = {}) {
  const registryDir = join(dir, "registry");
  mkdirSync(registryDir, { mode: 0o700 });
  const workspace = join(dir, "ws");
  mkdirSync(workspace, { mode: 0o700 });
  let n = 0;
  const registry = {
    directory: registryDir,
    launchesByAttachment: new Map(),
    syncIfExternalChange() {},
    assertOwner() {},
    bump() {},
    recordLaunchLocation() {},
    recordLaunchMemo() {},
    withLock(fn) {
      n += 1;
      if (n === failOn) throw failError ?? new MutationLockUnavailableError({ status: 1, signal: null });
      return fn();
    },
    async withLockAsync(fn) {
      n += 1;
      if (n === failOn) throw failError ?? new MutationLockUnavailableError({ status: 1, signal: null });
      return fn();
    },
  };
  const ledger = { begin() {}, getOperation() { return { kind: "child" }; } };
  const journal = new LaunchJournal({ registry, token: { attachmentId: "att-1", ownerProcessIdentity: IDENTITY }, ledger, root: dir });
  journal.settleAdmissions = () => {};
  return { journal, workspace };
}

const started = (name, pid) => ({ state: "started", session: { id: name, pid, tmuxSession: "lane", runDir: join("/run", name) } });

test("launchAsync: mutation-lock failure after spawn returns the lane with a warning, not a refusal", async () => {
  const dir = freshDir();
  try {
    const { journal, workspace } = makeJournal(dir, { failOn: 3 }); // reserve, onSpawn, finish
    const request = { name: "lane-1", profile: "muse", workspace, prompt: "brief", background: true, gateway: "off", headless: true, h2aSidecar: false };
    const out = await journal.launchAsync(request, async req => {
      await req.launchAuthority.onSpawn({ ...IDENTITY, pid: 424242 });
      return started(req.name, 424242);
    });
    assert.equal(out.state, "started");
    assert.equal(out.session.pid, 424242);
    assert.equal(out.bookkeepingWarning?.code, "mutation_lock_unavailable");
    assert.equal(out.error, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchAsync: mutation-lock failure before spawn is still a refusal", async () => {
  const dir = freshDir();
  try {
    const { journal, workspace } = makeJournal(dir, { failOn: 2 }); // reserve, finish (no spawn)
    const request = { name: "lane-2", profile: "muse", workspace, prompt: "brief", background: true, gateway: "off", headless: true, h2aSidecar: false };
    await assert.rejects(
      journal.launchAsync(request, async () => ({ state: "not-started", retrySafe: true })),
      err => err instanceof MutationLockUnavailableError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launch (sync): mutation-lock failure after spawn returns the lane with a warning", () => {
  const dir = freshDir();
  try {
    const { journal, workspace } = makeJournal(dir, { failOn: 3 }); // reserve, onSpawn, finish
    const request = { name: "lane-3", profile: "muse", workspace, prompt: "brief", background: true, gateway: "off", headless: true, h2aSidecar: false };
    const out = journal.launch(request, req => {
      req.launchAuthority.onSpawn({ ...IDENTITY, pid: 424243 });
      return started(req.name, 424243);
    });
    assert.equal(out.state, "started");
    assert.equal(out.session.pid, 424243);
    assert.equal(out.bookkeepingWarning?.code, "mutation_lock_unavailable");
    assert.equal(out.error, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Passe revue rapide (fix/MCP-MUTATION-LOCK-LEAK review): 5 correctifs P1/P2.

// P1 abort wiring: the presence wrapper must relay label/signal to the lock, so
// a caller that is already gone leaves no turn behind (production MCP path
// passes ctx.signal through the store to this seam).
test("withPresenceMutationAsync relays an aborted signal instead of running", async () => {
  const dir = freshDir();
  try {
    establishWriterControl(dir, join(dir, "state"));
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(
      withPresenceMutationAsync(dir, "sess-1", "inst-1", () => "ran", { signal: ctrl.signal }),
      err => err.name === "AbortError");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// P1 sync onSpawn: a lock failure inside the sync onSpawn must be swallowed
// (best effort, like the async variant); the proven spawn is still recorded by
// finish and the started lane is returned, never a refusal.
test("launch (sync): lock failure inside onSpawn still returns the started lane", () => {
  const dir = freshDir();
  try {
    const { journal, workspace } = makeJournal(dir, { failOn: 2 }); // reserve, onSpawn (fails), finish
    const request = { name: "lane-4", profile: "muse", workspace, prompt: "brief", background: true, gateway: "off", headless: true, h2aSidecar: false };
    const out = journal.launch(request, req => {
      req.launchAuthority.onSpawn({ ...IDENTITY, pid: 424244 });
      return started(req.name, 424244);
    });
    assert.equal(out.state, "started");
    assert.equal(out.session.pid, 424244);
    assert.equal(out.error, undefined);
    assert.equal(out.bookkeepingWarning, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// P1 sync executor: after a successful spawn, executeH2aRunWithSpawn reports
// the spawn through launchAuthority.onSpawn so warned sees the running child.
test("executeH2aRunWithSpawn records the spawn after a successful run", () => {
  const dir = freshRepoDir();
  try {
    const workspace = join(dir, "ws");
    mkdirSync(workspace, { mode: 0o700 });
    const receipt = {
      kind: "h2a.run.result", version: 1, ok: true, apiVersion: "h2a.run/v1", runtimeVersion: "1.2.3",
      state: "started",
      session: { id: "lane-5", pane: "%1", tmuxSession: "lane", profile: "muse", workspace,
        mode: "headless", background: true, gateway: "direct", h2aSidecar: false, pid: process.pid },
      attach: null,
    };
    let spawnedIdentity;
    const request = { profile: "muse", name: "lane-5", workspace, prompt: "brief", background: true,
      gateway: "off", headless: true, h2aSidecar: false,
      launchAuthority: { token: "tok", launchId: "lid", onSpawn: identity => { spawnedIdentity = identity; } } };
    const out = executeH2aRunWithSpawn(request, () => ({ status: 0, stdout: JSON.stringify(receipt), stderr: "" }));
    assert.equal(out.state, "started");
    assert.equal(spawnedIdentity?.pid, process.pid);
    assert.ok(Number.isSafeInteger(spawnedIdentity?.startTime));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// P1/P2: a throw after onSpawn with a free lock returns the proven lane with a
// bookkeeping warning carrying the real code (or a bookkeeping code), never
// unknown and never the lock code for a non-lock cause.
test("launch: a throw after spawn returns the lane with the real warning code", async () => {
  const dir = freshDir();
  try {
    const { journal, workspace } = makeJournal(dir, {}); // no lock failure
    const request = { name: "lane-6", profile: "muse", workspace, prompt: "brief", background: true, gateway: "off", headless: true, h2aSidecar: false };
    const cause = Object.assign(new Error("prompt pane failed"), { code: "prompt_delivery_failed" });
    const out = await journal.launchAsync(request, async req => {
      await req.launchAuthority.onSpawn({ ...IDENTITY, pid: 424245 });
      throw cause;
    });
    assert.equal(out.state, "started");
    assert.equal(out.childProcessIdentity?.pid, 424245);
    assert.equal(out.error, undefined);
    assert.equal(out.bookkeepingWarning?.code, "prompt_delivery_failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchAsync: a non-lock bookkeeping failure keeps its real code, not the lock code", async () => {
  const dir = freshDir();
  try {
    const diskFull = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    const { journal, workspace } = makeJournal(dir, { failOn: 3, failError: diskFull }); // reserve, onSpawn, finish (fails)
    const request = { name: "lane-7", profile: "muse", workspace, prompt: "brief", background: true, gateway: "off", headless: true, h2aSidecar: false };
    const out = await journal.launchAsync(request, async req => {
      await req.launchAuthority.onSpawn({ ...IDENTITY, pid: 424246 });
      return started(req.name, 424246);
    });
    assert.equal(out.state, "started");
    assert.equal(out.error, undefined);
    assert.equal(out.bookkeepingWarning?.code, "ENOSPC");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// P2 Promise branch: an async lock refusal through handleH2aRun keeps code,
// retrySafe and the holder diagnostic, exactly like the synchronous catch.
test("handleH2aRun: an async lock refusal keeps code and retrySafe", async () => {
  const dir = freshRepoDir(); // h2a_run refuses a workspace under the host temp dir
  try {
    const workspace = join(dir, "ws");
    mkdirSync(workspace, { mode: 0o700 });
    const refusal = new MutationLockUnavailableError({ status: 1, signal: null, holder: "h2a_run" });
    const out = await handleH2aRun(
      { profile: "muse", name: "lane-8", workspace, prompt: "brief", background: true,
        gateway: "off", headless: true, h2aSidecar: false },
      dir,
      async () => { throw refusal; });
    assert.equal(out.code, "mutation_lock_unavailable");
    assert.equal(out.retrySafe, false);
    assert.equal(out.holder, "h2a_run");
    assert.equal(typeof out.error, "string");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// P1 last resort: when persisting the post-spawn reply throws, the caller must
// still get the lane, never the `unknown` that invites a second writer onto a
// live child.
test("launch: a failure while persisting the post-spawn reply still returns the lane", async () => {
  const dir = freshDir();
  try {
    const { journal, workspace } = makeJournal(dir, {});
    const request = { name: "lane-9", profile: "muse", workspace, prompt: "brief", background: true, gateway: "off", headless: true, h2aSidecar: false };
    // The reservation succeeds; the memo write then fails on the finish
    // attempt and again on the one inside `fail`: only the last resort answers.
    const reserve = journal.registry.withLock.bind(journal.registry);
    let locks = 0;
    journal.registry.withLock = fn => {
      locks += 1;
      if (locks === 1) return reserve(fn);
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    const rejection = Promise.reject(Object.assign(new Error("prompt pane vanished"), { code: "prompt_delivery_failed" }));
    const out = await journal.launch(request, req => {
      req.launchAuthority.onSpawn({ ...IDENTITY, pid: 424247 });
      return rejection;
    });
    assert.equal(out.state, "started");
    assert.equal(out.error, undefined);
    assert.equal(out.bookkeepingIncomplete, true);
    // The last resort cannot claim a persisted terminal, so the warning names
    // the cause it actually saw: the failed write, not the spawn outcome.
    assert.equal(out.bookkeepingWarning?.code, "ENOSPC");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  MutationLockUnavailableError,
  mutationLockAsync,
} from "../dist/runtime/handover/mutation.js";
import { LaunchJournal } from "../dist/runtime/handover/launch-memo.js";

const IDENTITY = { machineId: "1".repeat(32), bootId: randomUUID(), pidNamespace: "1", nsNet: "1", pid: process.pid, startTime: 1 };

function freshDir() {
  return mkdtempSync(join(tmpdir(), "h2a-mutleak-"));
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
  try {
    const holder = mutationLockAsync(dir, () => "hold", { label: "holder" });
    await assert.rejects(
      mutationLockAsync(dir, () => "x", { waitMs: 1, label: "waiter" }),
      err => err instanceof MutationLockUnavailableError
        && err.source === "local-queue" && err.holder === "holder");
    assert.equal(await holder, "hold");
    await settle();
    assert.equal(await mutationLockAsync(dir, () => "after", { nonBlocking: true }), "after");
  } finally {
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

test("MutationLockUnavailableError carries holder, age and source", () => {
  const err = new MutationLockUnavailableError({ status: 1, signal: null, holder: "h2a_run", holderAgeMs: 42, source: "kernel-flock" });
  assert.equal(err.code, "mutation_lock_unavailable");
  assert.equal(err.holder, "h2a_run");
  assert.equal(err.holderAgeMs, 42);
  assert.equal(err.source, "kernel-flock");
});

// --- Post-spawn bookkeeping (addendum): a lane already spawned is never a refusal.

function makeJournal(dir, { failOn } = {}) {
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
      if (n === failOn) throw new MutationLockUnavailableError({ status: 1, signal: null });
      return fn();
    },
    async withLockAsync(fn) {
      n += 1;
      if (n === failOn) throw new MutationLockUnavailableError({ status: 1, signal: null });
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

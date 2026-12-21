import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  composeDaemonRegistryForServer,
  configureMcpServerRegistry,
  wrapMcpServerWithDaemonRegistry
} from "@sentropic/cluster-mesh/workstation/local/h2a/registry/sentropic-daemon";
import { MutationLockUnavailableError, mutationLock, mutationLockAsync, resolveMutationFlock, withRequestLockBudget } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";
import { LockTimeoutError } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";
import { createCentralProtocolServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";

// #917 RC-6: structured lock refusals (mutation_lock_unavailable /
// lock_timeout) must keep code, holder, holderAgeMs and source end to end.
// Some seams refuse /tmp; use the repo scratchpad under tmp/.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
function freshRepoDir() {
  const base = join(repoRoot, "tmp", ".h2a-tmp");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return mkdtempSync(join(base, "lockerr-"));
}

const LOCK = { holder: "presence-janitor", holderAgeMs: 4200, source: "local-queue" };
const returnedLock = () => ({
  error: "mutation_lock_unavailable",
  code: "mutation_lock_unavailable",
  retrySafe: false,
  ...LOCK
});

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Hold `lockFile` from this process. util-linux' `flock <fd>` form takes the
 * lock on the INHERITED descriptor and exits at once, so the open file
 * description kept here is what holds it until `release()` closes it. Closing
 * the descriptor right after spawn would silently release the lock.
 */
function holdFlockInChild(dir, lockFile) {
  const fd = openSync(join(dir, lockFile), "w+", 0o600);
  spawn(resolveMutationFlock(), ["--exclusive", "3"],
    { stdio: ["ignore", "ignore", "ignore", fd], env: {} });
  let held = true;
  return {
    release: () => {
      if (!held) return;
      held = false;
      closeSync(fd);
    }
  };
}

function assertLockFields(payload) {
  assert.equal(payload.code, "mutation_lock_unavailable", JSON.stringify(payload));
  assert.equal(payload.holder, LOCK.holder, JSON.stringify(payload));
  assert.equal(payload.holderAgeMs, LOCK.holderAgeMs, JSON.stringify(payload));
  assert.equal(payload.source, LOCK.source, JSON.stringify(payload));
}

test("RC-6: returned lock refusal keeps its fields through the daemon registry", { timeout: 60_000 }, async () => {
  const root = freshRepoDir();
  try {
    const rawCallTool = async () => returnedLock();
    const composed = await composeDaemonRegistryForServer(rawCallTool, { view: "coordination", root });
    const dispatched = await composed.dispatch("h2a_run", {});
    assert.equal(dispatched.ok, true, "structured refusal is a passthrough, not handler_error");
    assertLockFields(JSON.parse(dispatched.output.text));
    assertLockFields(dispatched.output.transport);

    const wrappedServer = { callTool: rawCallTool };
    wrapMcpServerWithDaemonRegistry(wrappedServer, { root });
    assertLockFields(await wrappedServer.callTool("h2a_run", {}));

    const configuredServer = { callTool: rawCallTool, listTools: () => [] };
    await configureMcpServerRegistry(configuredServer, { view: "combined", root });
    assertLockFields(await configuredServer.callTool("h2a_run", {}));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RC-6: returned lock_timeout refusal keeps its fields through the daemon registry", { timeout: 60_000 }, async () => {
  const root = freshRepoDir();
  try {
    const rawCallTool = async () => ({
      error: "LockTimeoutError: could not acquire registry/.lock within 5000ms",
      code: "lock_timeout",
      retryable: true,
      holder: "registry-writer",
      holderAgeMs: 1234,
      source: "advisory-lock"
    });
    const wrappedServer = { callTool: rawCallTool };
    wrapMcpServerWithDaemonRegistry(wrappedServer, { root });
    const result = await wrappedServer.callTool("h2a_run", {});
    assert.equal(result.code, "lock_timeout", JSON.stringify(result));
    assert.equal(result.holder, "registry-writer", JSON.stringify(result));
    assert.equal(result.holderAgeMs, 1234, JSON.stringify(result));
    assert.equal(result.source, "advisory-lock", JSON.stringify(result));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RC-6: an isError transport payload carrying a lock refusal stays structured", { timeout: 60_000 }, async () => {
  const root = freshRepoDir();
  try {
    const rawCallTool = async () => ({ isError: true, content: [{ type: "text", text: JSON.stringify(returnedLock()) }] });
    const composed = await composeDaemonRegistryForServer(rawCallTool, { view: "coordination", root });
    const dispatched = await composed.dispatch("h2a_run", {});
    assert.equal(dispatched.ok, true, "a lock refusal is a passthrough, not handler_error");
    assertLockFields(JSON.parse(dispatched.output.text));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RC-6: a non-lock isError transport payload still flattens to handler_error", { timeout: 60_000 }, async () => {
  const root = freshRepoDir();
  try {
    const rawCallTool = async () => ({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: "boom" }) }] });
    const composed = await composeDaemonRegistryForServer(rawCallTool, { view: "coordination", root });
    await assert.rejects(() => composed.dispatch("h2a_run", {}), /handler_error/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RC-6: thrown MutationLockUnavailableError keeps its fields through the daemon registry", { timeout: 60_000 }, async () => {
  const root = freshRepoDir();
  try {
    const refusal = () => new MutationLockUnavailableError({ status: 1, signal: null, ...LOCK });
    const rawCallTool = async () => { throw refusal(); };
    const composed = await composeDaemonRegistryForServer(rawCallTool, { view: "coordination", root });
    await assert.rejects(
      () => composed.dispatch("h2a_run", {}),
      (err) => err instanceof MutationLockUnavailableError && err.code === "mutation_lock_unavailable"
        && err.holder === LOCK.holder && err.holderAgeMs === LOCK.holderAgeMs && err.source === LOCK.source
    );

    const wrappedServer = { callTool: rawCallTool };
    wrapMcpServerWithDaemonRegistry(wrappedServer, { root });
    await assert.rejects(
      () => wrappedServer.callTool("h2a_run", {}),
      (err) => err instanceof MutationLockUnavailableError && err.holder === LOCK.holder
        && err.holderAgeMs === LOCK.holderAgeMs && err.source === LOCK.source
    );

    const timeout = new LockTimeoutError(join(root, "registry", ".lock"),
      { pid: 4242, hostname: "test-host", startedAt: new Date().toISOString() }, 5000);
    const timeoutServer = { callTool: async () => { throw timeout; } };
    wrapMcpServerWithDaemonRegistry(timeoutServer, { root });
    await assert.rejects(
      () => timeoutServer.callTool("h2a_run", {}),
      (err) => err instanceof LockTimeoutError && err.lockPath === timeout.lockPath
        && err.lastSeenOwner?.pid === 4242
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RC-6: lock refusal thrown from participant.callAsync keeps its fields in the MCP result", { timeout: 60_000 }, async (t) => {
  const error = new MutationLockUnavailableError({ status: 1, signal: null, ...LOCK });
  const participant = {
    token: { attachmentId: "lock-err-attachment" },
    callAsync: async () => { throw error; }
  };
  const mcp = {
    sessions: { list: () => [], markActivity: () => {} },
    listTools: () => [],
    listResources: () => ({ resources: [] }),
    frameBudget: { maxBytes: 4096 },
    payloadStore: { persistOutputAsync: async () => ({}) },
    callTool: async () => { throw error; }
  };
  const protocol = createCentralProtocolServer(mcp, participant);
  const client = new Client({ name: "lock-err-test", version: "1" });
  t.after(async () => { await client.close(); await protocol.close(); });
  const [central, peer] = InMemoryTransport.createLinkedPair();
  await Promise.all([protocol.connect(central), client.connect(peer)]);

  const result = await client.callTool({ name: "h2a_run", arguments: {} });
  assert.equal(result.isError, true);
  assertLockFields(JSON.parse(result.content[0].text));
});

test("RC-6: a duck-typed lock_timeout from a participant stays a structured refusal", { timeout: 60_000 }, async (t) => {
  // A cross-realm or duplicate-module LockTimeoutError is not `instanceof` the
  // class this process imported: the boundary must still recognise it, and the
  // returned message must not carry the absolute lock path.
  const root = freshRepoDir();
  const lockPath = join(root, "registry", ".lock");
  const duck = Object.assign(new Error(`LockTimeoutError: could not acquire ${lockPath} within 5000ms`), {
    name: "LockTimeoutError", code: "lock_timeout", lockPath,
    holder: "registry-writer", holderAgeMs: 1234, source: "advisory-lock"
  });
  const participant = {
    token: { attachmentId: "lock-err-duck" },
    callAsync: async () => { throw duck; }
  };
  const mcp = {
    sessions: { list: () => [], markActivity: () => {} },
    listTools: () => [], listResources: () => ({ resources: [] }),
    frameBudget: { maxBytes: 4096 },
    payloadStore: { persistOutputAsync: async () => ({}) },
    callTool: async () => { throw duck; }
  };
  const protocol = createCentralProtocolServer(mcp, participant);
  const client = new Client({ name: "lock-err-duck-test", version: "1" });
  t.after(async () => { await client.close(); await protocol.close(); rmSync(root, { recursive: true, force: true }); });
  const [central, peer] = InMemoryTransport.createLinkedPair();
  await Promise.all([protocol.connect(central), client.connect(peer)]);

  const result = await client.callTool({ name: "h2a_run", arguments: {} });
  assert.equal(result.isError, true, JSON.stringify(result));
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.code, "lock_timeout", JSON.stringify(payload));
  assert.equal(payload.holder, "registry-writer", JSON.stringify(payload));
  assert.equal(payload.holderAgeMs, 1234, JSON.stringify(payload));
  assert.equal(payload.source, "advisory-lock", JSON.stringify(payload));
  assert.ok(!String(payload.message).includes(lockPath),
    `returned message must not carry the absolute lock path: ${payload.message}`);
});

test("RC-6: kernel-flock refusal does not report the caller as its own holder", {
  timeout: 30_000,
  skip: process.platform !== "linux" && "Linux flock qualification path"
}, async () => {
  const dir = freshRepoDir();
  let holder;
  try {
    holder = holdFlockInChild(dir, ".mutation.lock");
    await delay(120);
    let caught;
    try {
      await mutationLockAsync(dir, () => "x", { timeoutMs: 150, waitMs: 150, label: "waiter-caller" });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof MutationLockUnavailableError, String(caught));
    assert.equal(caught.source, "kernel-flock");
    assert.notEqual(caught.holder, "waiter-caller", "holder must not be the caller's own label");
    assert.ok(caught.holder === null || caught.holder === "external-process",
      `holder identifies the external holder, got ${JSON.stringify(caught.holder)}`);
    assert.equal(typeof caught.holderAgeMs, "number");
  } finally {
    holder?.release();
    await delay(15);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RC-6: a waiter timing out behind another waiter reports the live holder", {
  timeout: 30_000,
  skip: process.platform !== "linux" && "Linux flock qualification path"
}, async () => {
  const dir = freshRepoDir();
  const presenceHolder = holdFlockInChild(dir, ".presence.lock");
  try {
    await delay(120);
    // The holder takes .mutation.lock and stays inside its turn on the
    // kernel-held .presence.lock, so both waiters queue behind a LIVE holder.
    const holder = mutationLockAsync(dir, () => "held", { bothLocks: true, label: "holder", timeoutMs: 5000 });
    await delay(80);
    const waiter1 = mutationLockAsync(dir, () => "waiter-1 ran", { label: "waiter-1", timeoutMs: 3000, waitMs: 3000 });
    await delay(40);
    let caught;
    try {
      await mutationLockAsync(dir, () => "waiter-2 ran", { label: "waiter-2", timeoutMs: 200, waitMs: 200 });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof MutationLockUnavailableError, String(caught));
    assert.equal(caught.source, "local-queue", JSON.stringify(caught.source));
    assert.equal(caught.holder, "holder",
      `holder must name the live holder, got ${JSON.stringify(caught.holder)}`);
    assert.notEqual(caught.holder, "waiter-1", "holder must never name another waiter");
    assert.equal(typeof caught.holderAgeMs, "number", "holderAgeMs measures the live holder's turn");
    presenceHolder.release();
    assert.equal(await holder, "held");
    assert.equal(await waiter1, "waiter-1 ran");
  } finally {
    presenceHolder.release();
    await delay(50);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RC-6: a kernel refusal after the request budget elapsed keeps source kernel-flock", {
  timeout: 30_000,
  skip: process.platform !== "linux" && "Linux flock qualification path"
}, async () => {
  const dir = freshRepoDir();
  const external = holdFlockInChild(dir, ".mutation.lock");
  try {
    await delay(120);
    let caught;
    try {
      // The flock child is floored at 50 ms, so it refuses AFTER this 40 ms
      // request budget: the refusal must keep the layer that produced it.
      await mutationLockAsync(dir, () => "x", { deadline: performance.now() + 40 });
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof MutationLockUnavailableError, String(caught));
    assert.equal(caught.source, "kernel-flock", `got source ${JSON.stringify(caught.source)}`);
    assert.equal(caught.holder, "external-process", `got holder ${JSON.stringify(caught.holder)}`);
    assert.equal(typeof caught.holderAgeMs, "number");
  } finally {
    external.release();
    await delay(50);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RC-6: request-budget refusals carry source request-budget", { timeout: 30_000 }, async () => {
  const dir = freshRepoDir();
  try {
    await assert.rejects(
      mutationLockAsync(dir, () => "x", { deadline: performance.now() - 1 }),
      (err) => err instanceof MutationLockUnavailableError && err.source === "request-budget"
    );
    assert.throws(
      () => withRequestLockBudget({ deadline: performance.now() - 1 }, () => mutationLock(dir, () => "x")),
      (err) => err instanceof MutationLockUnavailableError && err.source === "request-budget"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

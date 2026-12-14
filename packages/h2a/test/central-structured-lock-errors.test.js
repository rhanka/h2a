import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  composeDaemonRegistryForServer,
  configureMcpServerRegistry,
  wrapMcpServerWithDaemonRegistry
} from "../dist/registry/sentropic-daemon.js";
import { MutationLockUnavailableError, mutationLock, mutationLockAsync, resolveMutationFlock, withRequestLockBudget } from "../dist/runtime/handover/mutation.js";
import { LockTimeoutError } from "../dist/runtime/local-files/locks.js";
import { createCentralProtocolServer } from "../dist/runtime/mcp-central.js";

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

test("RC-6: kernel-flock refusal does not report the caller as its own holder", {
  timeout: 30_000,
  skip: process.platform !== "linux" && "Linux flock qualification path"
}, async () => {
  const dir = freshRepoDir();
  let holder;
  try {
    holder = spawn(resolveMutationFlock(), ["--exclusive", "--timeout", "4.000", "3"],
      { stdio: ["ignore", "ignore", "inherit", openSync(join(dir, ".mutation.lock"), "w+", 0o600)], env: {} });
    await new Promise(resolve => setTimeout(resolve, 120));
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
    holder?.kill("SIGKILL");
    await new Promise(resolve => setTimeout(resolve, 15));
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

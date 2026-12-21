import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BoundedLocalMessagingStore } from "@sentropic/cluster-mesh";
import {
  createClusterMeshMessaging,
  createEnvelope,
  createLocalStore,
  signEnvelope
} from "../dist/index.js";
import {
  establishWriterControl,
  MutationLockUnavailableError,
  mutationLock,
  mutationLockAsync,
  readLockQueueSnapshot,
  resolveMutationFlock,
  writerDirectory
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";
import { withLock } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";
import { outboxDir } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/paths";
import { runMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/stdio";
import { createPayloadStore } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/payload-store";

// #917 RC-2: no synchronous lock wait (spawnSync flock / Atomics.wait) may
// stall the central event loop on the notification/response framing,
// cluster-mesh drain, or h2a_send paths. Assertions count serviced timer
// ticks and compare the largest inter-tick gap against a synchronous
// baseline measured in the same run — never an absolute wall-clock budget.
// Some seams refuse /tmp; use the repo scratchpad under tmp/ (RC-6 pattern).
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
function freshRoot() {
  const base = join(repoRoot, "tmp", ".h2a-tmp");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(base, "rc2-"));
  return join(dir, ".h2a");
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Hold `lockFile` from this process via an inherited flock fd (RC-6 helper). */
async function holdFlockInChild(dir, lockFile) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(join(dir, lockFile), "w+", 0o600);
  try {
    const child = spawn(resolveMutationFlock(), ["--exclusive", "--nonblock", "3"],
      { stdio: ["ignore", "ignore", "ignore", fd], env: {} });
    const [code, signal] = await once(child, "exit");
    assert.equal(code, 0, `fixture failed to acquire ${lockFile}: code=${code}, signal=${signal}`);
    // flock acquired the shared open file description. Our fd keeps it
    // locked after the child exits.
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  let held = true;
  return {
    release: () => {
      if (!held) return;
      held = false;
      closeSync(fd);
    }
  };
}

/**
 * Count how many 2 ms timer ticks the event loop services while `fn` runs,
 * plus the largest gap between consecutive ticks (start/end included).
 * A synchronous block services ~0 ticks and shows one huge gap.
 */
async function measureLoop(fn) {
  const stamps = [];
  const iv = setInterval(() => stamps.push(performance.now()), 2);
  const start = performance.now();
  let value;
  let error;
  try {
    value = await fn();
  } catch (err) {
    error = err;
  }
  const end = performance.now();
  clearInterval(iv);
  const points = [start, ...stamps, end];
  let maxGapMs = 0;
  for (let i = 1; i < points.length; i++) maxGapMs = Math.max(maxGapMs, points[i] - points[i - 1]);
  return { value, error, ticks: stamps.length, maxGapMs, durationMs: end - start };
}

/** Synchronous flock wait under the same holder: the in-run baseline. */
async function syncBaseline(wdir) {
  const measured = await measureLoop(() => {
    try {
      mutationLock(wdir, () => "unreachable", { timeoutMs: 600 });
    } catch (err) {
      assert.ok(err instanceof MutationLockUnavailableError, String(err));
      return "refused";
    }
    throw new Error("baseline unexpectedly acquired the held lock");
  });
  assert.equal(measured.value, "refused");
  return measured;
}

function register(store, instance, publicKeyPem, extra = {}) {
  store.registerInstance({
    id: instance,
    instance,
    roles: ["AGENTS"],
    scopes: ["scope:test"],
    capabilities: [],
    endpoints: [{ kind: "local-files", uri: "file:///test" }],
    publicKeys: [publicKeyPem],
    acceptedPolicies: [],
    createdAt: "2026-12-13T20:00:00.000Z",
    ...extra
  });
}

function keyPair() {
  const keys = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKeyPem: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString()
  };
}

function signedEnvelope({ from, to, privateKeyPem, text, id }) {
  const unsigned = createEnvelope({
    id: id ?? `env:rc2:${text}`,
    type: "event",
    actor: { instance: from, role: "AGENTS", scope: "scope:test" },
    target: { instance: to },
    body: { kind: "message", topic: "MESSAGE", text },
    createdAt: "2026-12-13T20:00:00.000Z"
  });
  return signEnvelope(unsigned, { by: from, privateKeyPem });
}

const LINUX_FLOCK = { skip: process.platform !== "linux" && "Linux flock qualification path" };

test("#917 RC-2: central stdio oversize response fails closed without a sync flock wait", {
  timeout: 60_000,
  ...LINUX_FLOCK
}, async (t) => {
  const root = freshRoot();
  const savedBudget = process.env.H2A_MCP_MAX_FRAME_BYTES;
  process.env.H2A_MCP_MAX_FRAME_BYTES = "16384";
  const ac = new AbortController();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffered = "";
  const lines = [];
  stdout.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    let idx;
    while ((idx = buffered.indexOf("\n")) >= 0) {
      const line = buffered.slice(0, idx).trim();
      buffered = buffered.slice(idx + 1);
      if (line) lines.push(JSON.parse(line));
    }
  });
  let holder;
  try {
    const store = createLocalStore({ root });
    establishWriterControl(root, join(dirname(root), "state"));
    const recipientKeys = keyPair();
    const recipient = { instance: "claude:rc2-oversize", ...recipientKeys };
    register(store, recipient.instance, recipient.publicKeyPem);
    // One indivisible oversize envelope: h2a_inbox read returns it raw, so the
    // stdio response frame exceeds the 16 KiB budget and must be bounded via
    // the payload recovery path (the same `recover` the notification sink uses).
    const huge = signedEnvelope({
      from: recipient.instance, to: recipient.instance,
      privateKeyPem: recipient.privateKeyPem,
      text: "x".repeat(200_000), id: "env:rc2:oversize"
    });
    store.putInboxMessage(recipient.instance, huge);
    const serving = runMcpStdio({
      root,
      workspaceRoot: root,
      store,
      centralAttachment: true,
      agentPid: process.pid,
      stdin,
      stdout,
      stderr,
      signal: ac.signal
    });
    t.after(async () => {
      ac.abort();
      stdin.end();
      await Promise.race([serving.catch(() => {}), delay(3_000)]);
    });
    const waitForId = async (id, timeoutMs) => {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        const found = lines.find((line) => line.id === id);
        if (found) return found;
        await delay(10);
      }
      throw new Error(`no response for id ${id}; got ${JSON.stringify(lines.map((l) => l.id))}`);
    };

    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rc2", version: "1" } } })}\n`);
    await waitForId(1, 10_000);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const wdir = writerDirectory(root);
    holder = await holdFlockInChild(wdir, ".mutation.lock");
    const baseline = await syncBaseline(wdir);

    const measured = await measureLoop(async () => {
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "h2a_inbox", arguments: { action: "read", instance: recipient.instance } } })}\n`);
      return waitForId(3, 15_000);
    });
    assert.equal(measured.error, undefined, String(measured.error));
    const res = measured.value;
    assert.equal(res.error?.code, -32010, JSON.stringify(res.error));
    assert.equal(res.error?.data?.recovery, undefined,
      "while the mutation lock is held, framing must fail closed without a recovery ref");
    assert.ok(measured.ticks > baseline.ticks,
      `central loop serviced ${measured.ticks} ticks during oversize framing vs sync baseline ${baseline.ticks}`);
    // The sync path waits out the full 5 s flock timeout before answering;
    // the fail-closed path answers as soon as --nonblock refuses. Half the
    // flock timeout separates them with wide margin on both sides, without
    // depending on inter-tick gaps (CPU starvation inflates those).
    assert.ok(measured.durationMs < 2_500,
      `oversize framing took ${measured.durationMs.toFixed(0)}ms under a held lock (sync flock timeout is 5000ms)`);

    holder.release();
    holder = undefined;
    await delay(50);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "h2a_inbox", arguments: { action: "read", instance: recipient.instance } } })}\n`);
    const res4 = await waitForId(4, 15_000);
    assert.equal(res4.error?.code, -32010, JSON.stringify(res4.error));
    assert.ok(res4.error?.data?.recovery?.ref,
      "once free, oversize framing persists a recovery ref again");
  } finally {
    holder?.release();
    if (savedBudget === undefined) delete process.env.H2A_MCP_MAX_FRAME_BYTES;
    else process.env.H2A_MCP_MAX_FRAME_BYTES = savedBudget;
    rmSync(dirname(root), { recursive: true, force: true });
  }
});

test("#917 RC-2: cluster-mesh drain persists asynchronously while the mutation lock is held", {
  timeout: 60_000,
  ...LINUX_FLOCK
}, async () => {
  const root = freshRoot();
  let holder;
  try {
    const local = createLocalStore({ root });
    establishWriterControl(root, join(dirname(root), "state"));
    const senderKeys = keyPair();
    const receiverKeys = keyPair();
    const sender = { instance: "codex:sender:111111111111", ...senderKeys };
    const receiver = { instance: "claude:receiver:222222222222", ...receiverKeys };
    register(local, sender.instance, sender.publicKeyPem);
    register(local, receiver.instance, receiver.publicKeyPem);
    mkdirSync(join(root, "keys"), { recursive: true });
    writeFileSync(join(root, "keys", "unused.pem"), "", { mode: 0o600 });

    const transport = new BoundedLocalMessagingStore({
      options: {
        maxMessages: 100, maxBytes: 1024 * 1024, maxMessageBytes: 128 * 1024,
        maxSubscriptions: 10, defaultVisibilityTimeoutMs: 30000,
        maxVisibilityTimeoutMs: 60000, ackTombstoneTtlMs: 60000, maxAckTombstones: 100,
        maxDrainLeaseMs: 60000
      },
      authorization: { async authorize({ context: ctx, action, resource }) {
        const known = [sender.instance, receiver.instance].includes(ctx.principalId);
        const ownInbox = action === "message:put" || action === "message:route" ||
          resource?.mailboxId === ctx.principalId;
        return known && ownInbox
          ? { ok: true, decisionRef: "test-key", policyRevision: "test-v1" }
          : { ok: false, reason: "forbidden" };
      } },
      routes: { async resolve() { return []; } }
    });
    const wire = {
      put: (input) => transport.put(structuredClone(input)),
      pop: (input) => transport.pop(input),
      subscribe: (input) => transport.subscribe(input),
      ack: (input) => transport.ack(input)
    };
    const context = (instance) => ({
      principalId: instance, scopes: ["scope:test"], policyRevision: "test-v1",
      authenticationEvidenceRef: `local-key:${instance}`
    });
    const signerOf = (id) => ({ instance: id.instance, privateKeyPem: id.privateKeyPem });
    const sendMesh = await createClusterMeshMessaging(local, signerOf(sender), { store: wire, context: context(sender.instance) });
    const receiveMesh = await createClusterMeshMessaging(local, signerOf(receiver), { store: wire, context: context(receiver.instance) });

    const envelope = signedEnvelope({
      from: sender.instance, to: receiver.instance,
      privateKeyPem: sender.privateKeyPem, text: "rc2-drain-check"
    });
    const sent = await sendMesh.send(envelope);
    assert.equal(sent.ok, true, JSON.stringify(sent));

    const wdir = writerDirectory(root);
    holder = await holdFlockInChild(wdir, ".mutation.lock");
    const baseline = await syncBaseline(wdir);

    // Release the holder only after the loop has serviced 15 ticks: under
    // the old sync put the loop cannot service any tick while flock waits,
    // so the release never fires and drain rejects instead of succeeding.
    // (Sync fsync bursts inside lock acquire/publish may delay ticks, but
    // they cannot starve them for the whole flock timeout.)
    let releaseTicks = 0;
    let releasedByTicks = false;
    const releaseWatcher = setInterval(() => {
      releaseTicks += 1;
      if (releaseTicks >= 15) {
        clearInterval(releaseWatcher);
        releasedByTicks = true;
        holder?.release();
        holder = undefined;
      }
    }, 2);
    let measured;
    try {
      measured = await measureLoop(async () => {
        const draining = receiveMesh.drain();
        return Promise.race([
          draining,
          delay(12_000).then(() => { throw new Error("drain did not settle"); })
        ]);
      });
    } finally {
      clearInterval(releaseWatcher);
    }
    holder = undefined;
    assert.equal(measured.error, undefined, String(measured.error));
    assert.deepEqual(measured.value.accepted, [sent.messageId]);
    assert.ok(local.readInbox(receiver.instance).some((e) => e.id === envelope.id),
      "drained envelope persisted to the local inbox");
    assert.ok(releasedByTicks,
      `loop serviced only ${releaseTicks} ticks while drain waited (sync baseline gap ${baseline.maxGapMs.toFixed(0)}ms)`);
  } finally {
    holder?.release();
    rmSync(dirname(root), { recursive: true, force: true });
  }
});

test("#917 RC-2: h2a_send pre-acquires the signer outbox lock asynchronously", {
  timeout: 60_000
}, async () => {
  const root = freshRoot();
  let releaseOutbox;
  try {
    const store = createLocalStore({ root, centralEventLoopMaxSyncWaitMs: 25 });
    const signerKeys = keyPair();
    const signer = { instance: "claude:rc2-signer", ...signerKeys };
    const recipient = { instance: "codex:rc2-recipient", ...keyPair() };
    register(store, signer.instance, signer.publicKeyPem);
    register(store, recipient.instance, recipient.publicKeyPem);
    const envelope = signedEnvelope({
      from: signer.instance, to: recipient.instance,
      privateKeyPem: signer.privateKeyPem, text: "rc2-outbox-check"
    });
    const lockPath = join(outboxDir(store.paths, signer.instance), ".lock");
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });

    let acquired;
    const acquiredPromise = new Promise((resolve) => { acquired = resolve; });
    const held = withLock(lockPath, () => new Promise((resolve) => {
      releaseOutbox = resolve;
      acquired();
    }), { timeoutMs: 5_000 });
    await acquiredPromise;

    // Tick-triggered release (see drain test): 15 serviced ticks prove the
    // loop kept turning while admission waited async on the outbox lock.
    let releaseTicks = 0;
    let releasedByTicks = false;
    const releaseWatcher = setInterval(() => {
      releaseTicks += 1;
      if (releaseTicks >= 15) {
        clearInterval(releaseWatcher);
        releasedByTicks = true;
        releaseOutbox?.();
      }
    }, 2);
    let measured;
    try {
      measured = await measureLoop(async () => {
        const attempt = store.acquireMutationLocksForToolAsync(
          "h2a_send",
          { to: recipient.instance, message: "rc2-outbox-check" },
          () => {
            store.putOutboxMessage(signer.instance, envelope);
            return "ok";
          },
          { signerInstance: signer.instance, timeoutMs: 8_000 }
        );
        return Promise.race([
          attempt,
          delay(12_000).then(() => { throw new Error("acquire did not settle"); })
        ]);
      });
    } finally {
      clearInterval(releaseWatcher);
    }
    releaseOutbox?.();
    await held.catch(() => {});
    assert.equal(measured.error, undefined, String(measured.error));
    assert.equal(measured.value, "ok");
    assert.ok(store.readOutbox(signer.instance).some((e) => e.id === envelope.id),
      "outbox envelope persisted under the pre-acquired lock");
    assert.ok(releasedByTicks,
      `h2a_send admission serviced only ${releaseTicks} ticks while the outbox lock was held`);
  } finally {
    releaseOutbox?.();
    rmSync(dirname(root), { recursive: true, force: true });
  }
});

test("#917 RC-2: sync mutationLock warns when an async bothLocks turn is queued", {
  timeout: 30_000,
  ...LINUX_FLOCK
}, async () => {
  const dir = freshRoot();
  const wdir = join(dir, "writer");
  mkdirSync(wdir, { recursive: true, mode: 0o700 });
  const originalWrite = process.stderr.write.bind(process.stderr);
  const captured = [];
  let presenceHolder, holder;
  try {
    presenceHolder = await holdFlockInChild(wdir, ".presence.lock");
    // Holder pauses between .mutation.lock and .presence.lock — the exact
    // RC-2 self-deadlock window for any sync mutationLock caller.
    let mutationTaken;
    const acquired = new Promise(resolve => { mutationTaken = resolve; });
    holder = mutationLockAsync(wdir, () => "held", {
      bothLocks: true, label: "rc2-holder", timeoutMs: 5_000,
      onLockAttempt(kind, result) {
        if (kind === "mutation" && result === "taken") mutationTaken();
      }
    });
    // FIFO depth increases before the flock child takes the kernel lock.
    await Promise.race([acquired, holder]);
    process.stderr.write = (chunk, ...rest) => {
      captured.push(String(chunk));
      const cb = rest.find((arg) => typeof arg === "function");
      if (cb) cb();
      return true;
    };
    let caught;
    try {
      mutationLock(wdir, () => "unreachable", { timeoutMs: 300 });
    } catch (err) {
      caught = err;
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.ok(caught instanceof MutationLockUnavailableError, String(caught));
    assert.ok(captured.some((line) => line.includes("sync flock wait on .mutation.lock")),
      `expected the RC-2 sync-wait warning, got: ${JSON.stringify(captured)}`);
    presenceHolder.release();
    assert.equal(await holder, "held");
  } finally {
    process.stderr.write = originalWrite;
    presenceHolder?.release();
    await holder?.catch(() => {});
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("#917 RC-2: nonBlocking sync mutationLock refuses via the local queue with holder diagnosis and no false warning", {
  timeout: 30_000,
  ...LINUX_FLOCK
}, async () => {
  const dir = freshRoot();
  const wdir = join(dir, "writer");
  mkdirSync(wdir, { recursive: true, mode: 0o700 });
  const originalWrite = process.stderr.write.bind(process.stderr);
  const captured = [];
  let presenceHolder;
  try {
    presenceHolder = await holdFlockInChild(wdir, ".presence.lock");
    // Holder parks between .mutation.lock and .presence.lock: it owns the
    // mutation FIFO turn while the presence flock is still refused.
    const holder = mutationLockAsync(wdir, () => "held", { bothLocks: true, label: "rc2-holder", timeoutMs: 5_000 });
    const pollDeadline = performance.now() + 10_000;
    while (readLockQueueSnapshot(wdir, ".mutation.lock").depth < 1) {
      if (performance.now() > pollDeadline) throw new Error("async holder never queued on .mutation.lock");
      await delay(5);
    }
    process.stderr.write = (chunk, ...rest) => {
      captured.push(String(chunk));
      const cb = rest.find((arg) => typeof arg === "function");
      if (cb) cb();
      return true;
    };
    let caught;
    let fnRan = false;
    const started = performance.now();
    try {
      mutationLock(wdir, () => { fnRan = true; return "unreachable"; }, { nonBlocking: true });
    } catch (err) {
      caught = err;
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.equal(fnRan, false, "nonBlocking sync lock must not jump the in-process FIFO queue");
    assert.ok(caught instanceof MutationLockUnavailableError, String(caught));
    assert.equal(caught.source, "local-queue",
      JSON.stringify({ source: caught.source, holder: caught.holder, holderAgeMs: caught.holderAgeMs }));
    assert.equal(caught.holder, "rc2-holder");
    assert.equal(typeof caught.holderAgeMs, "number");
    assert.ok(!captured.some((line) => line.includes("sync flock wait")),
      `nonBlocking refusal must not warn about a sync wait that never happens: ${JSON.stringify(captured)}`);
    assert.ok(performance.now() - started < 2_500, "nonBlocking refusal must be immediate, not a flock wait");
    presenceHolder.release();
    assert.equal(await holder, "held");
    const drainDeadline = performance.now() + 10_000;
    while (readLockQueueSnapshot(wdir, ".mutation.lock").depth > 0) {
      if (performance.now() > drainDeadline) throw new Error(".mutation.lock queue never drained");
      await delay(5);
    }
    // Once the queue drains, the same nonBlocking call acquires in-process.
    assert.equal(mutationLock(wdir, () => "acquired", { nonBlocking: true }), "acquired");
    // Genuine external contention names an external holder, never null.
    const mutationHolder = await holdFlockInChild(wdir, ".mutation.lock");
    try {
      let external;
      try {
        mutationLock(wdir, () => "unreachable", { nonBlocking: true });
      } catch (err) { external = err; }
      assert.ok(external instanceof MutationLockUnavailableError, String(external));
      assert.equal(external.source, "kernel-flock");
      assert.equal(external.holder, "external-process");
    } finally {
      mutationHolder.release();
    }
  } finally {
    process.stderr.write = originalWrite;
    presenceHolder?.release();
    await delay(50);
    rmSync(dirname(dir), { recursive: true, force: true });
  }
});

test("#917 RC-2: non-central sync store and payload paths keep working", { timeout: 30_000 }, () => {
  const root = freshRoot();
  try {
    const store = createLocalStore({ root });
    const senderKeys = keyPair();
    const signer = { instance: "claude:rc2-cli-signer", ...senderKeys };
    const recipient = { instance: "codex:rc2-cli-recipient", ...keyPair() };
    register(store, signer.instance, signer.publicKeyPem);
    register(store, recipient.instance, recipient.publicKeyPem);
    const envelope = signedEnvelope({
      from: signer.instance, to: recipient.instance,
      privateKeyPem: signer.privateKeyPem, text: "rc2-cli-check"
    });
    store.putInboxMessage(recipient.instance, envelope);
    store.putOutboxMessage(signer.instance, envelope);
    assert.ok(store.readInbox(recipient.instance).some((e) => e.id === envelope.id));
    assert.ok(store.readOutbox(signer.instance).some((e) => e.id === envelope.id));
    const payloads = createPayloadStore(root);
    const ref = payloads.persistOutput(Buffer.from("cli-payload", "utf8"));
    assert.ok(ref.ref && ref.sha256.startsWith("sha256:"), JSON.stringify(ref));
  } finally {
    rmSync(dirname(root), { recursive: true, force: true });
  }
});

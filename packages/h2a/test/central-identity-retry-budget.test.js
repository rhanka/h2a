import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { currentIdentity } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { authenticatedHttpRequest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/authenticated-http";
import {
  MutationLockUnavailableError,
  currentRequestLockBudget,
  mutationLock,
  mutationLockAsync,
  resolveMutationFlock,
  withRequestLockBudget,
  writerDirectory
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";
import { Participants } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/participants";
import { readState } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/state";
import { digest } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/wire";
import { createIdentityController } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/identity-state";
import { NotificationDispatcher } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/notifications";
import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { runMcpStdio } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/stdio";
import { captureCentralAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central-context";
import { startCentralMcpServer } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp-central";
import { qualificationRoot, qualifiedEnvironment } from "./helpers/qual-env.js";

/** Spawn an external child holding an exclusive OFD flock on `lockPath` until released. */
async function holdFlockInChild(lockPath) {
  fs.mkdirSync(join(lockPath, ".."), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
  fs.closeSync(fd);
  const holder = spawn(resolveMutationFlock(), [
    "--exclusive", "--no-fork", lockPath, process.execPath, "-e",
    "process.stdout.write('locked'); process.stdin.resume();"
  ], { stdio: ["pipe", "pipe", "ignore"] });
  const exited = once(holder, "exit");
  const startAbort = new AbortController();
  try {
    await Promise.race([
      once(holder.stdout, "data", { signal: startAbort.signal }),
      exited.then(() => assert.fail(`flock holder exited before acquiring ${lockPath}`)),
      delay(5_000, undefined, { signal: startAbort.signal, ref: false }).then(() => {
        try { holder.kill("SIGKILL"); } catch { /* best effort */ }
        assert.fail(`flock holder timed out acquiring ${lockPath}`);
      })
    ]);
  } finally {
    startAbort.abort();
  }
  let released = false;
  return {
    async release() {
      if (released) return;
      released = true;
      try { holder.stdin.end(); } catch { /* best effort */ }
      const killAbort = new AbortController();
      try {
        await Promise.race([
          exited,
          delay(3_000, undefined, { signal: killAbort.signal, ref: false }).then(() => {
            try { holder.kill("SIGKILL"); } catch { /* best effort */ }
          })
        ]);
      } finally {
        killAbort.abort();
      }
    }
  };
}

function makeFixture(t) {
  const base = join(qualificationRoot, "fix-922");
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(join(base, "case-"));
  const root = join(dir, "store");
  const runtimeBase = join(dir, "run");
  const workspace = join(dir, "work");
  for (const p of [root, runtimeBase, workspace]) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
  const holders = [];
  let central;
  t.after(async () => {
    for (const h of holders) {
      try { await h.release(); } catch { /* best effort */ }
    }
    try { await central?.stop(); } catch { /* best effort */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    root,
    runtimeBase,
    workspace,
    trackHolder(h) { holders.push(h); return h; },
    async startCentral(env = {}) {
      central = await startCentralMcpServer({
        root,
        runtimeBase,
        physicalPrefix: dir,
        env,
        idleTimeoutMs: 0
      });
      assert.equal(central.kind, "started");
      return central;
    }
  };
}

async function rpcCall(central, marker, sessionId, id, method, params, extraHeaders = {}, auth = {}) {
  const response = await authenticatedHttpRequest(central.markerPath, marker, central.endpoint, {
    method: "POST",
    ...auth,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      ...extraHeaders
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(10_000)
  });
  const body = await response.json();
  return { response, body };
}

test("#922: mutation_lock_aborted from a background session open is transient and never latches retryable:false", { timeout: 10_000 }, async (t) => {
  const attempts = [];
  let activateCount = 0;
  const unitDir = join(qualificationRoot, "fix-922-unit");
  const controller = createIdentityController({
    request: { root: unitDir, host: "claude", cwd: unitDir },
    retryMinIntervalMs: 0,
    spawnWorker() {
      const attempt = { resolve: undefined };
      attempts.push(attempt);
      return {
        onResolved(cb) { attempt.resolve = cb; },
        onError() {},
        onExitWithoutResult() {},
        cancel() {}
      };
    },
    activate() {
      activateCount += 1;
      if (activateCount === 1) {
        return { ok: false, cause: "session_open_failed", message: "mutation_lock_aborted" };
      }
      return { ok: true, sessionId: "sess:recovered" };
    }
  });
  t.after(() => controller.cancel("transport_closed"));

  controller.start();
  const resolvedIdentity = {
    instance: "claude:fictitious-abort",
    host: "claude",
    action: "override",
    privateKeyPath: "",
    publicKeyPath: ""
  };
  attempts[0].resolve(resolvedIdentity);

  const failed = controller.status();
  assert.equal(failed.state, "identity_failed");
  assert.equal(failed.cause, "session_open_failed");
  assert.equal(failed.message, "mutation_lock_aborted");
  assert.equal(failed.retryable, true);

  assert.equal(controller.retry(), true);
  assert.equal(controller.status().state, "identity_pending");
  attempts[1].resolve(resolvedIdentity);

  const ready = controller.status();
  assert.equal(ready.state, "identity_ready");
  assert.equal(ready.sessionId, "sess:recovered");

  // A non-transient session_open_failed still latches retryable:false.
  let permResolve;
  const permanent = createIdentityController({
    request: { root: join(qualificationRoot, "fix-922-perm"), host: "claude", cwd: join(qualificationRoot, "fix-922-perm") },
    retryMinIntervalMs: 0,
    spawnWorker() {
      return {
        onResolved(cb) { permResolve = cb; },
        onError() {},
        onExitWithoutResult() {},
        cancel() {}
      };
    },
    activate() {
      return { ok: false, cause: "session_open_failed", message: "activation identity mismatch" };
    }
  });
  t.after(() => permanent.cancel("transport_closed"));
  permanent.start();
  permResolve(resolvedIdentity);
  const permStatus = permanent.status();
  assert.equal(permStatus.state, "identity_failed");
  assert.equal(permStatus.cause, "session_open_failed");
  assert.equal(permStatus.retryable, false);
  assert.equal(permanent.retry(), false);
});

test("#922: identity retry worker and commit detach from caller request lock budget and abort signal", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);
  const participantsDir = join(f.dir, "participants");
  fs.mkdirSync(participantsDir, { mode: 0o700 });
  const participants = await Participants.createAsync({
    root: f.root,
    directory: participantsDir,
    marker: { generation: randomUUID(), processIdentity: currentIdentity() }
  });
  const participant = await participants.attachAsync("att-retry-unit");
  const wdir = writerDirectory(f.root);

  const spawnBudgets = [];
  const activateBudgets = [];
  const attempts = [];
  let activateAttempt = 0;

  const controller = createIdentityController({
    request: { root: f.root, host: "claude", cwd: f.workspace },
    retryMinIntervalMs: 0,
    spawnWorker() {
      spawnBudgets.push(currentRequestLockBudget());
      const attempt = { resolve: undefined };
      attempts.push(attempt);
      return {
        onResolved(cb) {
          // Simulate async child IPC delivery inheriting the spawn ALS context.
          const bound = AsyncResource.bind(cb);
          attempt.resolve = (id) => queueMicrotask(() => bound(id));
        },
        onError() {},
        onExitWithoutResult() {},
        cancel() {}
      };
    },
    async activate() {
      activateAttempt += 1;
      activateBudgets.push(currentRequestLockBudget());
      if (activateAttempt === 1) {
        return { ok: false, cause: "session_open_failed", message: "mutation_lock_unavailable" };
      }
      await mutationLockAsync(wdir, () => "session-opened", { bothLocks: true });
      return { ok: true, sessionId: "sess:detached-ok" };
    }
  });
  t.after(() => controller.cancel("transport_closed"));

  const resolvedIdentity = {
    instance: "claude:fictitious-detached",
    host: "claude",
    action: "override",
    privateKeyPath: "",
    publicKeyPath: ""
  };

  const firstDone = controller.ensureReady();
  attempts[0].resolve(resolvedIdentity);
  const firstStatus = await firstDone;
  assert.equal(firstStatus.state, "identity_failed");
  assert.equal(firstStatus.cause, "session_open_failed");
  assert.equal(firstStatus.retryable, true);

  // Trigger retry inside participant.callAsync with a request lock budget & signal,
  // then abort the request signal (as HTTP response close does right after identity_pending).
  const reqAbort = new AbortController();
  const reqBudget = { deadline: performance.now() + 8_000, signal: reqAbort.signal };
  const kicked = await participant.callAsync(async () => {
    assert.equal(currentRequestLockBudget(), reqBudget);
    const ok = controller.retry();
    // Caller's own request budget stays intact after retry() returns.
    assert.equal(currentRequestLockBudget(), reqBudget);
    return ok;
  }, reqBudget);
  assert.equal(kicked, true);
  assert.equal(controller.status().state, "identity_pending");

  reqAbort.abort("http_response_closed");
  const secondDone = controller.ensureReady();
  attempts[1].resolve(resolvedIdentity);
  const secondStatus = await secondDone;

  assert.equal(spawnBudgets[1], undefined);
  assert.equal(activateBudgets[1], undefined);
  assert.equal(secondStatus.state, "identity_ready");
  assert.equal(secondStatus.sessionId, "sess:detached-ok");
});

test("#922: commit detaches activate from an active expired/aborted request lock budget", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);
  const participantsDir = join(f.dir, "participants");
  fs.mkdirSync(participantsDir, { mode: 0o700 });
  await Participants.createAsync({
    root: f.root,
    directory: participantsDir,
    marker: { generation: randomUUID(), processIdentity: currentIdentity() }
  });
  const wdir = writerDirectory(f.root);
  let resolveWorker;
  let observedBudget;
  const controller = createIdentityController({
    request: { root: f.root, host: "claude", cwd: f.workspace },
    spawnWorker() {
      return {
        onResolved(cb) { resolveWorker = cb; },
        onError() {},
        onExitWithoutResult() {},
        cancel() {}
      };
    },
    async activate() {
      observedBudget = currentRequestLockBudget();
      await mutationLockAsync(wdir, () => "committed-ok", { bothLocks: true });
      return { ok: true, sessionId: "sess:commit-detached" };
    }
  });
  t.after(() => controller.cancel("transport_closed"));

  const ready = controller.ensureReady();
  const expiredAbort = new AbortController();
  expiredAbort.abort("request_gone");
  withRequestLockBudget({ deadline: performance.now() - 10, signal: expiredAbort.signal }, () => {
    resolveWorker({
      instance: "claude:fictitious-commit",
      host: "claude",
      action: "override",
      privateKeyPath: "",
      publicKeyPath: ""
    });
  });

  const status = await ready;
  assert.equal(observedBudget, undefined);
  assert.equal(status.state, "identity_ready");
  assert.equal(status.sessionId, "sess:commit-detached");
});

test("#922: mutating tool during identity_failed(retryable) returns identity_pending, closes request, and background session open still succeeds", { timeout: 40_000 }, async (t) => {
  const f = makeFixture(t);
  const qualEnv = qualifiedEnvironment(f.dir);
  const central = await f.startCentral({
    ...qualEnv,
    H2A_ROOT: f.root,
    H2A_IDENTITY_RETRY_MIN_MS: "1500"
  });
  const marker = readState(central.markerPath, "marker").value;

  // Hold .presence.lock before initialize: attachAsync takes only .mutation.lock
  // so initialize answers immediately, while attempt 1's openAutoOpenSessionAsync
  // (bothLocks) times out on .presence.lock with mutation_lock_unavailable (retryable:true).
  const wdir = writerDirectory(f.root);
  const presenceHolder = f.trackHolder(await holdFlockInChild(join(wdir, ".presence.lock")));

  const attachment = captureCentralAttachment(
    f.root,
    f.workspace,
    { host: "claude", "auto-open": "true" },
    { CLAUDE_CODE_SESSION_ID: "fictitious-session-922", H2A_IDENTITY_RETRY_MIN_MS: "1500" }
  );
  const attachmentId = attachment.id;
  const auth = { attachmentId, transportEpoch: 1 };
  const encodedAttachment = Buffer.from(JSON.stringify(attachment)).toString("base64url");

  const init = await rpcCall(central, marker, undefined, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fictitious-client", version: "1.0.0" }
  }, { "x-h2a-attachment": encodedAttachment }, auth);
  assert.equal(init.response.status, 200, JSON.stringify(init.body));
  const sessionId = init.response.headers.get("mcp-session-id");
  assert.ok(sessionId);

  const readIdentityStatus = async (id) => {
    const res = await rpcCall(central, marker, sessionId, id, "tools/call", {
      name: "h2a_identity_status",
      arguments: {}
    }, {}, auth);
    assert.equal(res.response.status, 200);
    return JSON.parse(res.body.result.content[0].text);
  };

  // Poll lock-free h2a_identity_status until attempt 1 hits the real lock timeout.
  // Because H2A_IDENTITY_RETRY_MIN_MS is 1500ms, polling observes identity_failed
  // without kicking a retry itself.
  let rpcId = 2;
  let attempt1;
  const deadline1 = performance.now() + 12_000;
  while (performance.now() < deadline1) {
    attempt1 = await readIdentityStatus(rpcId++);
    if (attempt1.state !== "identity_pending") break;
    await delay(150);
  }
  assert.equal(attempt1.state, "identity_failed", JSON.stringify(attempt1));
  assert.equal(attempt1.cause, "session_open_failed", JSON.stringify(attempt1));
  assert.equal(attempt1.message, "mutation_lock_unavailable", JSON.stringify(attempt1));
  assert.equal(attempt1.retryable, true, JSON.stringify(attempt1));

  // Clear the lock contention and let the retry interval elapse so the mutating
  // tool call below is what triggers identity.retry().
  await presenceHolder.release();
  await delay(1_600);

  // Call a mutating tool while identity_failed(retryable:true):
  // it runs inside participant.callAsync's withRequestLockBudget, triggers retry(),
  // returns identity_pending, and closes its HTTP response (aborting the request signal).
  const mutating = await rpcCall(central, marker, sessionId, rpcId++, "tools/call", {
    name: "h2a_blockage_raise",
    arguments: { summary: "fictitious trigger" }
  }, {}, auth);
  assert.equal(mutating.response.status, 200);
  assert.equal(mutating.body.result.isError, true);
  const rawPending = JSON.parse(mutating.body.result.content[0].text);
  const pendingPayload = typeof rawPending.error === "string" && rawPending.error.startsWith("handler_error: ")
    ? JSON.parse(rawPending.error.slice("handler_error: ".length))
    : rawPending;
  assert.equal(pendingPayload.error, "identity_pending");
  assert.equal(pendingPayload.code, "identity_pending");
  assert.equal(pendingPayload.retryable, true);

  // Poll lock-free h2a_identity_status until the background retry settles.
  let attempt2;
  const deadline2 = performance.now() + 12_000;
  while (performance.now() < deadline2) {
    attempt2 = await readIdentityStatus(rpcId++);
    if (attempt2.state !== "identity_pending") break;
    await delay(100);
  }
  assert.equal(attempt2.state, "identity_ready", JSON.stringify(attempt2));
  assert.equal(attempt2.signingAvailable, true);
  assert.equal(typeof attempt2.sessionId, "string");
  assert.ok(attempt2.sessionId.length > 0);
  assert.equal(typeof attempt2.instance, "string");
  assert.ok(attempt2.instance.length > 0);

  // Verify the ownership registry was bound from pending:<id> to the opened sessionId.
  const ownerPath = join(marker.stateDirectory, `ownership-${digest(attachmentId).slice(7)}.json`);
  const owner = readState(ownerPath, "ownership")?.value;
  assert.equal(owner?.presenceSessionId, attempt2.sessionId);
  assert.equal(owner?.expectedInstance, attempt2.instance);
});

test("#922: a real lock timeout still yields the typed busy error", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);
  const participantsDir = join(f.dir, "participants");
  fs.mkdirSync(participantsDir, { mode: 0o700 });
  const participants = await Participants.createAsync({
    root: f.root,
    directory: participantsDir,
    marker: { generation: randomUUID(), processIdentity: currentIdentity() }
  });
  const participant = await participants.attachAsync("att-real-timeout");
  const wdir = writerDirectory(f.root);
  const lockHolder = f.trackHolder(await holdFlockInChild(join(wdir, ".mutation.lock")));

  // 1. Background activation still hits a bounded lock timeout and surfaces mutation_lock_unavailable (retryable:true).
  let resolveWorker;
  const controller = createIdentityController({
    request: { root: f.root, host: "claude", cwd: f.workspace },
    retryMinIntervalMs: 0,
    spawnWorker() {
      return {
        onResolved(cb) { resolveWorker = cb; },
        onError() {},
        onExitWithoutResult() {},
        cancel() {}
      };
    },
    async activate() {
      await mutationLockAsync(wdir, () => "unreachable", { bothLocks: true, timeoutMs: 150 });
      return { ok: true, sessionId: "sess:unreachable" };
    }
  });
  t.after(() => controller.cancel("transport_closed"));

  const ready = controller.ensureReady();
  resolveWorker({
    instance: "claude:fictitious-busy",
    host: "claude",
    action: "override",
    privateKeyPath: "",
    publicKeyPath: ""
  });
  const bgFailed = await ready;
  assert.equal(bgFailed.state, "identity_failed");
  assert.equal(bgFailed.cause, "session_open_failed");
  assert.equal(bgFailed.message, "mutation_lock_unavailable");
  assert.equal(bgFailed.retryable, true);

  // 2. Foreground mutating call under an active request lock budget still rejects with MutationLockUnavailableError.
  await assert.rejects(
    participant.callAsync(
      () => assert.fail("foreground call must not run while lock is held"),
      { deadline: performance.now() + 200, signal: new AbortController().signal }
    ),
    (err) => err instanceof MutationLockUnavailableError && err.code === "mutation_lock_unavailable"
  );

  await lockHolder.release();
});

test("#922: armHeartbeat and NotificationDispatcher.start detach from requestLockBudget after deadline expiry", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);

  // 1. Async openAsync inside a short requestLockBudget: heartbeats after budget expiry must see undefined budget and succeed.
  const asyncAttempts = [];
  const asyncRegistry = new SessionRegistry(f.root, {
    autoHeartbeat: true,
    heartbeatIntervalMs: 40,
    touchAttempted(attempt) {
      asyncAttempts.push({ ...attempt, at: performance.now(), budget: currentRequestLockBudget() });
    }
  });
  t.after(() => asyncRegistry.closeAll());

  const asyncDeadline = performance.now() + 80;
  await withRequestLockBudget({ deadline: asyncDeadline }, () =>
    asyncRegistry.openAsync({ instance: "claude:fictitious-hb-async", pid: process.pid })
  );

  const waitAsync = performance.now() + 5_000;
  while (performance.now() < waitAsync) {
    const post = asyncAttempts.filter((a) => a.at > asyncDeadline + 10);
    if (post.length >= 2) break;
    await delay(25);
  }
  const asyncPost = asyncAttempts.filter((a) => a.at > asyncDeadline + 10);
  assert.ok(asyncPost.length >= 2, `expected >= 2 post-deadline async heartbeats, got ${asyncPost.length}`);
  for (const a of asyncPost) {
    assert.equal(a.budget, undefined, `heartbeat leaked requestLockBudget: ${JSON.stringify(a.budget)}`);
    assert.equal(a.ok, true, `post-deadline async heartbeat failed: ${JSON.stringify(a)}`);
    assert.equal(a.lock, undefined, `post-deadline async heartbeat refused lock: ${JSON.stringify(a)}`);
  }

  // 2. Sync open inside a short requestLockBudget: heartbeats after budget expiry must likewise succeed.
  const syncAttempts = [];
  const syncRegistry = new SessionRegistry(f.root, {
    autoHeartbeat: true,
    heartbeatIntervalMs: 40,
    touchAttempted(attempt) {
      syncAttempts.push({ ...attempt, at: performance.now(), budget: currentRequestLockBudget() });
    }
  });
  t.after(() => syncRegistry.closeAll());

  const syncDeadline = performance.now() + 80;
  withRequestLockBudget({ deadline: syncDeadline }, () =>
    syncRegistry.open({ instance: "claude:fictitious-hb-sync", pid: process.pid })
  );

  const waitSync = performance.now() + 5_000;
  while (performance.now() < waitSync) {
    const post = syncAttempts.filter((a) => a.at > syncDeadline + 10);
    if (post.length >= 2) break;
    await delay(25);
  }
  const syncPost = syncAttempts.filter((a) => a.at > syncDeadline + 10);
  assert.ok(syncPost.length >= 2, `expected >= 2 post-deadline sync heartbeats, got ${syncPost.length}`);
  for (const a of syncPost) {
    assert.equal(a.budget, undefined, `sync heartbeat leaked requestLockBudget: ${JSON.stringify(a.budget)}`);
    assert.equal(a.ok, true, `post-deadline sync heartbeat failed: ${JSON.stringify(a)}`);
    assert.equal(a.lock, undefined, `post-deadline sync heartbeat refused lock: ${JSON.stringify(a)}`);
  }

  // 3. Defense-in-depth: NotificationDispatcher.start() armed under an expired/aborted requestLockBudget must detach.
  const notifyBudgets = [];
  const dispatcher = new NotificationDispatcher(
    { list() { notifyBudgets.push(currentRequestLockBudget()); return []; } },
    {},
    f.root,
    () => ({ accepted: true }),
    25
  );
  t.after(() => dispatcher.stop());

  const expiredAbort = new AbortController();
  expiredAbort.abort("gone");
  withRequestLockBudget({ deadline: performance.now() - 10, signal: expiredAbort.signal }, () => {
    dispatcher.start();
  });

  const waitNotify = performance.now() + 3_000;
  while (performance.now() < waitNotify && notifyBudgets.length < 2) {
    await delay(20);
  }
  assert.ok(notifyBudgets.length >= 2, `expected >= 2 notification ticks, got ${notifyBudgets.length}`);
  for (const b of notifyBudgets) {
    assert.equal(b, undefined, `NotificationDispatcher timer leaked requestLockBudget: ${JSON.stringify(b)}`);
  }
});

test("#922: startMeshReceive detaches from activation and caller requestLockBudget so drain succeeds after expiry", { timeout: 15_000 }, async (t) => {
  const f = makeFixture(t);
  const qualEnv = qualifiedEnvironment(f.dir);
  const meshLockDir = join(f.dir, "mesh-lock");
  fs.mkdirSync(meshLockDir, { recursive: true, mode: 0o700 });

  // 1. Deferred central activation path (activateAsync -> openAutoOpenSessionAsync -> startMeshReceive):
  // both immediate poll and interval ticks must observe currentRequestLockBudget() === undefined.
  const activationDrainBudgets = [];
  let activationLockOk = 0;
  const activationAbort = new AbortController();
  const activationStdin = new PassThrough();
  const activationStdout = new PassThrough();
  const activationStderr = new PassThrough();
  let activationStderrText = "";
  activationStderr.on("data", (chunk) => { activationStderrText += chunk.toString(); });

  let activationServer;
  const activationRun = runMcpStdio({
    root: f.root,
    centralAttachment: true,
    agentPid: process.pid,
    workspaceRoot: f.workspace,
    sessionEnv: { ...qualEnv, H2A_ROOT: f.root, CLAUDE_CODE_SESSION_ID: "fictitious-mesh-922" },
    stdin: activationStdin,
    stdout: activationStdout,
    stderr: activationStderr,
    notifyIntervalMs: 30,
    heartbeatIntervalMs: 40,
    signal: activationAbort.signal,
    onServer: (s) => { activationServer = s; },
    identityRequest: { root: f.root, host: "claude", cwd: f.workspace, providerEnv: { ...qualEnv, H2A_ROOT: f.root, CLAUDE_CODE_SESSION_ID: "fictitious-mesh-922" } },
    identityActivation: {
      async bindMessaging(signer) {
        return {
          instance: signer.instance,
          async drain() {
            activationDrainBudgets.push(currentRequestLockBudget());
            mutationLock(meshLockDir, () => { activationLockOk += 1; });
            return { delivered: [], rejected: [] };
          }
        };
      },
      buildAutoOpen(identity) {
        return { instance: identity.instance, host: "claude" };
      }
    }
  });
  t.after(async () => {
    activationAbort.abort();
    activationStdin.end();
    await Promise.race([activationRun.catch(() => {}), delay(3_000, undefined, { ref: false })]);
  });

  const waitAct = performance.now() + 8_000;
  while (performance.now() < waitAct && activationDrainBudgets.length < 2) {
    await delay(30);
  }
  assert.ok(activationDrainBudgets.length >= 2, `expected >= 2 mesh drains after activation, got ${activationDrainBudgets.length}; status=${activationServer?.callTool?.("h2a_identity_status", {})?.content?.[0]?.text}; stderr=${activationStderrText}`);
  assert.equal(activationDrainBudgets[0], undefined, `initial mesh poll leaked requestLockBudget: ${JSON.stringify(activationDrainBudgets[0])}`);
  assert.equal(activationDrainBudgets[1], undefined, `interval mesh poll leaked requestLockBudget: ${JSON.stringify(activationDrainBudgets[1])}`);
  assert.equal(activationStderrText.includes("cluster-mesh receive failed"), false, activationStderrText);
  assert.ok(activationLockOk >= 2, `expected >= 2 mesh mutationLock writes, got ${activationLockOk}; stderr=${activationStderrText}`);

  // 2. Direct autoOpen + clusterMesh armed inside a short requestLockBudget: drains after expiry must succeed.
  const directDrains = [];
  let directLockOk = 0;
  const directAbort = new AbortController();
  const directStdin = new PassThrough();
  const directStdout = new PassThrough();
  const directStderr = new PassThrough();
  let directStderrText = "";
  directStderr.on("data", (chunk) => { directStderrText += chunk.toString(); });

  const directDeadline = performance.now() + 80;
  const directRun = withRequestLockBudget({ deadline: directDeadline }, () =>
    runMcpStdio({
      root: f.root,
      workspaceRoot: f.workspace,
      sessionEnv: { ...qualEnv, H2A_ROOT: f.root },
      stdin: directStdin,
      stdout: directStdout,
      stderr: directStderr,
      notifyIntervalMs: 30,
      heartbeatIntervalMs: 40,
      signal: directAbort.signal,
      autoOpen: { instance: "claude:fictitious-mesh-direct", host: "claude" },
      clusterMesh: {
        instance: "claude:fictitious-mesh-direct",
        async drain() {
          directDrains.push({ at: performance.now(), budget: currentRequestLockBudget() });
          mutationLock(meshLockDir, () => { directLockOk += 1; });
          return { delivered: [], rejected: [] };
        }
      }
    })
  );
  t.after(async () => {
    directAbort.abort();
    directStdin.end();
    await Promise.race([directRun.catch(() => {}), delay(3_000, undefined, { ref: false })]);
  });

  const waitDirect = performance.now() + 5_000;
  while (performance.now() < waitDirect) {
    const post = directDrains.filter((d) => d.at > directDeadline + 10);
    if (post.length >= 2) break;
    await delay(25);
  }
  const directPost = directDrains.filter((d) => d.at > directDeadline + 10);
  assert.ok(directPost.length >= 2, `expected >= 2 post-deadline mesh drains, got ${directPost.length}; stderr=${directStderrText}`);
  for (const d of directPost) {
    assert.equal(d.budget, undefined, `post-deadline mesh drain leaked requestLockBudget: ${JSON.stringify(d.budget)}`);
  }
  assert.equal(directStderrText.includes("cluster-mesh receive failed"), false, directStderrText);
  assert.ok(directLockOk >= 2, `expected >= 2 mesh mutationLock writes, got ${directLockOk}; stderr=${directStderrText}`);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { NativeTerminalHost } from "../../h2a-runtime/dist/native-terminal/host.js";
import { startNativeTerminalHostServer } from "../../h2a-runtime/dist/native-terminal/server.js";
import { NativeTerminalClient } from "../../h2a-runtime/dist/native-terminal/client.js";
import {
  createLeaseDeadlineClock, createTerminalInput, defaultConnectNativeControlPort, nativeCatalogueSid,
  revokeAllShareOptIns, setShareOptIn, withShareGateDecision
} from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";

const now = 1_700_000_000_000;
const sid = nativeCatalogueSid("fixture");
const send = { operation: "sx.input" };
const answer = decision => ({ operation: "sx.permission", decision });

async function fixture(t, chat = false) {
  const root = mkdtempSync(join(process.env.TMPDIR, "h11-"));
  const socketPath = join(root, "s");
  const writes = [], effects = [], checks = [];
  const subscribe = () => ({ dispose() {} });
  const chatControl = {
    dir: join(root, "fence"), secret: Buffer.alloc(32, 1),
    withAuthority: (_, cmd, run) => withShareGateDecision({
      ...share, shareRevision: cmd.shareRevision, liveChat: true
    }, run),
    bind: (_, cmd) => ({
      pendingId: "pending-" + cmd.id, ready: () => f.ready,
      apply: () => { effects.push(cmd.decision ?? cmd.value); return true; }
    })
  };
  const host = new NativeTerminalHost({
    chatControl: chat ? chatControl : undefined,
    generation: "fixture-gen", replayBytesPerSession: 1024, registryPath: join(root, "registry.json"),
    readLeaderStartTime: () => 1, readApplicationForeground: () => undefined,
    reaper: { isGroupAlive: () => false, killGroup: assert.fail, describeGroup: () => "" },
    spawner: () => ({
      pid: 51000, pgid: 51000, cols: 80, rows: 24, onData: subscribe, onExit: subscribe,
      write: text => writes.push(text), resize() {}, kill() {}
    })
  });
  const server = await startNativeTerminalHostServer({ socketPath, host });
  const local = await NativeTerminalClient.connect(socketPath);
  let input;
  t.after(async () => {
    input?.dispose();
    local.close();
    await server.close({ stopSessions: false });
    rmSync(root, { recursive: true });
  });
  const { id, generation, incarnation } = await local.create({
    id: "fixture", command: "fixture", args: [], cwd: root, env: {}, cols: 80, rows: 24
  });
  const share = { configDir: root, env: { HOME: root }, sid, hostGeneration: generation, incarnation };
  const { shareRevision } = setShareOptIn({ ...share, liveChat: true }).entry;
  const f = { writes, effects, checks, local, boot: 0, allowed: true, revoke: () => revokeAllShareOptIns(share) };
  let clock = createLeaseDeadlineClock({
    wallNow: () => now + f.boot, monoNow: () => f.boot, bootNow: () => f.boot,
    readyServerTimeMs: now, bootWhenAuthWasSentMs: 0, monoWhenAuthWasSentMs: 0,
    qualifiedClock: { bootTimeMs: 0, utcMs: now, utcErrorBoundMs: 5 }
  });
  f.replaceClock = () => { clock = { ...clock }; };
  const port = await defaultConnectNativeControlPort(socketPath);
  f.port = port;
  const validate = port.validateRemoteOperation;
  port.validateRemoteOperation = async (...args) => {
    f.lease = args[0];
    await f.race?.();
    return validate(...args);
  };
  const granted = Promise.withResolvers();
  const attachment = { sid, generation, incarnation, ch: 2, socketPath, shareRevision, nativeId: id,
    ctx: { sendControl: granted.resolve } };
  input = createTerminalInput({
    root, scope: "fixture", connectControlPort: async () => port,
    readDeadlineClock: () => f.missingClock ? undefined : clock,
    runnerAuthority: req => { checks.push(req); return { allowed: f.allowed }; },
    withShareAllowed: (_, cb, frame) => withShareGateDecision({ ...share, ...frame }, cb),
    withLiveChatAllowed: (_, revision, cb) =>
      withShareGateDecision({ ...share, shareRevision: revision, liveChat: true }, cb)
  });
  f.input = input;
  f.terminal = () => input.onRecord(2, {
    t: "term.in", sid, generation, incarnation, epoch: grant.epoch, inSeq: 1, ackThrough: 0,
    origin: "user", dataB64: Buffer.from("terminal").toString("base64")
  });
  f.reuse = () => input.attachChannel(attachment);
  f.reuse();
  input.onRecord(2, { t: "term.ctl", action: "acquire", sid, generation, incarnation, leaseExpiresAtMs: now + 60_000 });
  const grant = await granted.promise;
  assert.equal(grant.state, "granted", JSON.stringify(grant));
  f.run = command => input.withChatLease(2, {
    sid, epoch: grant.epoch, grantExpiresAtMs: now + 10_000, ...command
  }, () => effects.push(command));
  f.ready = true;
  f.dispatch = (cmd = send, payload = { id: grant.epoch + ".abc123", value: " literal " }) =>
    input.withChatLease(2, { sid, epoch: grant.epoch, grantExpiresAtMs: now + 10_000, ...cmd }, payload);
  return f;
}

for (const [name, race] of Object.entries({
  "share revocation": f => f.revoke(),
  "runner revocation": f => { f.allowed = false; },
  "local keyboard takeover": async f => {
    const human = await f.local.acquireController("fixture", "local", "human", { takeover: true });
    await f.local.write(human, "local");
  },
  "grant expiry before lease expiry": f => { f.boot = 10_000; },
  "clock failure": f => { f.boot = NaN; },
  "withdrawn clock": f => { f.missingClock = true; },
  "channel reuse with identical fields": f => f.reuse(),
  "link grace": f => f.input.onLinkLost()
})) {
  for (const command of [send, answer("deny")]) {
    test(`H11 ${command.operation} races ${name} with zero remote effects`, async t => {
      const f = await fixture(t);
      let raced = false;
      f.race = async () => { await race(f); raced = true; };
      assert.equal(await f.run(command), false);
      assert.equal(raced, true);
      assert.deepEqual(f.effects, []);
      assert.deepEqual(f.writes, name.startsWith("local") ? ["local"] : []);
    });
  }
}

test("H11 validates input and one-time decisions on the same controller without PTY input", async t => {
  const f = await fixture(t);
  const commands = [send, answer("allow-once"), answer("deny")];
  for (const cmd of commands) assert.equal(await f.run(cmd), true);
  assert.equal(await f.run(answer("allow-always")), false);
  assert.deepEqual(f.effects, commands);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.checks.slice(1).map(r => r.operation), commands.map(c => c.operation));
  for (const r of f.checks.slice(1)) {
    assert.equal(r.epoch, String(f.lease.epoch));
    assert.equal(r.leaseExpiresAtMs, now + 60_000);
    assert.equal(r.grantExpiresAtMs, now + 10_000);
    assert.equal(r.shareRevision, f.checks[0].shareRevision);
  }
});

test("H11 rejects an old control port, old host, missing verdict or unsupported operation without PTY fallback", async t => {
  const f = await fixture(t);
  for (const validate of [undefined, async () => { throw Error("unknown terminal operation"); }, async () => null]) {
    f.port.validateRemoteOperation = validate;
    assert.equal(await f.run(send), false);
  }
  f.port.validateRemoteOperation = async () => true;
  for (const cmd of [answer("allow"), answer("always"), answer(undefined), { operation: "term.in" },
    { ...send, decision: "deny" }, { ...send, epoch: 14 }, { ...send, grantExpiresAtMs: undefined }]) {
    assert.equal(await f.run(cmd), false);
  }
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.writes, []);
});

test("H11 receiving host requires the owning connection, an exact current remote lease and closed operation", async t => {
  const f = await fixture(t);
  assert.equal(await f.run(send), true);
  const lease = f.lease;
  await assert.rejects(f.local.validateRemoteOperation(lease, "sx.input"), /not owned/);
  await assert.rejects(f.port.validateRemoteOperation({ ...lease, epoch: lease.epoch + 1 }, "sx.input"), /not owned/);
  for (const [op, decision] of [["sx.permission", "allow"], ["sx.permission"], ["sx.input", "deny"], ["write"]]) {
    await assert.rejects(f.port.validateRemoteOperation(lease, op, decision), /invalid remote operation/);
  }
  const human = await f.local.acquireController("fixture", "local", "human", { takeover: true });
  await assert.rejects(f.port.validateRemoteOperation(lease, "sx.input"), /stale/);
  assert.equal(await f.local.validateRemoteOperation(human, "sx.permission", "allow-once"), false);
  assert.deepEqual(f.writes, []);
});

test("H11 checks the captured allocation in the terminal queue before IPC", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  let probes = 0;
  f.race = () => { probes++; started.resolve(); return resume.promise; };
  const first = f.run(send);
  await started.promise;
  const next = f.run(answer("allow-once"));
  await new Promise(resolve => setImmediate(resolve));
  f.reuse();
  resume.resolve();
  assert.deepEqual(await Promise.all([first, next]), [false, false]);
  assert.equal(probes, 1);
  assert.deepEqual(f.effects, []);
});

test("H11 an identical replacement channel cannot inherit the previous allocation's lease", async t => {
  const f = await fixture(t);
  f.reuse();
  assert.equal(await f.run(send), false);
  assert.deepEqual(f.effects, []);
});

test("H11 a qualified clock replaced during validation invalidates the queued grant", async t => {
  const f = await fixture(t);
  f.race = () => { f.replaceClock(); };
  assert.equal(await f.run(send), false);
  assert.deepEqual(f.effects, []);
});

test("H11 a permission queued behind a terminal write cannot outlive revocation", async t => {
  const f = await fixture(t);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const write = f.port.write;
  f.port.write = async (...args) => {
    await write(...args);
    started.resolve();
    await resume.promise;
  };
  f.terminal();
  await started.promise;
  const pending = f.run(answer("allow-always"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.lease, undefined, "IPC validation must wait for the ongoing terminal write");
  f.revoke();
  resume.resolve();
  assert.equal(await pending, false);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.writes, ["terminal"]);
});

function interceptChat(f, afterReserve, beforeApply) {
  const control = f.port.chatControl;
  assert.equal(typeof control, "function");
  f.port.chatControl = async (lease, action) => {
    if (typeof action === "string") {
      await new Promise(resolve => setImmediate(resolve)); // runner has released the share lock
      await beforeApply?.(lease, action);
      return control(lease, action);
    }
    const ticket = await control(lease, action);
    if (typeof ticket === "string") await afterReserve?.(lease, ticket);
    return ticket;
  };
}

test("H12 input and one-time decisions use one socket, no PTY and no repeat effect", async t => {
  const f = await fixture(t, true);
  assert.deepEqual(await Promise.all([f.dispatch(), f.dispatch()]), [true, false]);
  for (const decision of ["deny", "allow-once"]) {
    const payload = { id: "alias-" + decision, value: "b".repeat(64) };
    assert.equal(await f.dispatch(answer(decision), payload), true);
    assert.equal(await f.dispatch(answer(decision), payload), false);
  }
  assert.equal(await f.dispatch(answer("allow-always"), { id: "alias-allow-always", value: "b".repeat(64) }), false);
  assert.deepEqual(f.effects, [" literal ", "deny", "allow-once"]);
  assert.deepEqual(f.writes, []);
});

for (const [name, race] of Object.entries({
  "runner revoked": f => { f.allowed = false; },
  "clock replaced": f => f.replaceClock(),
  "deadline expired": f => { f.boot = 10_000; },
  "channel reused": f => f.reuse(),
  "link lost": f => f.input.onLinkLost(),
  "live share removed": f => f.revoke()
})) {
  test(`H12 rechecks after reservation when ${name}`, async t => {
    const f = await fixture(t, true);
    let reserved = false, applied = false;
    interceptChat(f, () => { reserved = true; race(f); }, () => { applied = true; });
    assert.equal(await f.dispatch(), false);
    assert.equal(reserved, true);
    assert.equal(applied, false);
    assert.deepEqual(f.effects, []);
  });
}

for (const [name, race] of Object.entries({
  "local takeover": f => f.local.acquireController("fixture", "human", "human", { takeover: true }),
  "provider busy": f => { f.ready = false; },
  "share revoked": f => assert.equal(f.revoke().revoked, 1)
})) {
  test(`H12 receiving host refuses after final IPC handoff on ${name}`, async t => {
    const f = await fixture(t, true);
    let received = false;
    interceptChat(f, undefined, async () => { await race(f); received = true; });
    assert.equal(await f.dispatch(), false);
    assert.equal(received, true);
    assert.deepEqual(f.effects, []);
  });
}

test("H12 reservation and dispatch both serialize ahead of a terminal write", async t => {
  const f = await fixture(t, true);
  const started = Promise.withResolvers(), resume = Promise.withResolvers(), written = Promise.withResolvers();
  const write = f.port.write;
  f.port.write = async (...args) => { await write(...args); written.resolve([...f.effects]); };
  interceptChat(f, async (lease, ticket) => {
    await assert.rejects(f.local.chatControl(lease, ticket), /not owned/);
    started.resolve();
    await resume.promise;
  });
  const pending = f.dispatch();
  await started.promise;
  f.terminal();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.writes, []);
  resume.resolve();
  assert.equal(await pending, true);
  assert.deepEqual(await written.promise, [" literal "]);
  assert.deepEqual(f.writes, ["terminal"]);
});

test("H12 no provider or old control port fails closed", async t => {
  const f = await fixture(t);
  assert.equal(await f.dispatch(), false);
  f.port.chatControl = undefined;
  assert.equal(await f.dispatch(), false);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.writes, []);
});

test("H12 a missing receipt is uncertain, replay stays fenced and the queue recovers", async t => {
  const f = await fixture(t, true);
  const control = f.port.chatControl;
  f.port.chatControl = async (...args) => {
    const reply = await control(...args);
    return reply === true ? undefined : reply;
  };
  await assert.rejects(f.dispatch(), /uncertain/);
  f.port.chatControl = control;
  assert.equal(await f.dispatch(), false);
  assert.equal(await f.dispatch(answer("deny"), { id: "next", value: "a".repeat(64) }), true);
  assert.deepEqual(f.effects, [" literal ", "deny"]);
});

test("H12 terminal waits for the receipt and a spent IPC ticket stays inert", async t => {
  const f = await fixture(t, true);
  const applied = Promise.withResolvers(), resume = Promise.withResolvers(), written = Promise.withResolvers();
  const control = f.port.chatControl, write = f.port.write;
  f.port.chatControl = async (lease, action) => {
    const result = await control(lease, action);
    if (result === true) { applied.resolve([lease, action]); await resume.promise; }
    return result;
  };
  f.port.write = async (...args) => { await write(...args); written.resolve(); };
  const pending = f.dispatch();
  const ticket = await applied.promise;
  f.terminal();
  assert.equal(await control(...ticket), false);
  assert.deepEqual(f.writes, []);
  resume.resolve();
  assert.equal(await pending, true);
  await written.promise;
  assert.deepEqual(f.effects, [" literal "]);
  assert.deepEqual(f.writes, ["terminal"]);
});

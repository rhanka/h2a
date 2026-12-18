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
} from "../dist/runtime/remote-agent/index.js";

const now = 1_700_000_000_000;
const sid = nativeCatalogueSid("fixture");
const send = { operation: "sx.input" };
const answer = decision => ({ operation: "sx.permission", decision });

async function fixture(t) {
  const root = mkdtempSync(join(process.env.TMPDIR, "h11-"));
  const socketPath = join(root, "s");
  const writes = [], effects = [], checks = [];
  const subscribe = () => ({ dispose() {} });
  const host = new NativeTerminalHost({
    generation: "fixture-gen", replayBytesPerSession: 1024, registryPath: join(root, "registry.json"),
    readLeaderStartTime: () => 1, readApplicationForeground: () => undefined,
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
  const clock = createLeaseDeadlineClock({
    wallNow: () => now + f.boot, monoNow: () => f.boot, bootNow: () => f.boot,
    readyServerTimeMs: now, bootWhenAuthWasSentMs: 0, monoWhenAuthWasSentMs: 0,
    qualifiedClock: { bootTimeMs: 0, utcMs: now, utcErrorBoundMs: 5 }
  });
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
  f.reuse = () => input.attachChannel(attachment);
  f.reuse();
  input.onRecord(2, { t: "term.ctl", action: "acquire", sid, generation, incarnation, leaseExpiresAtMs: now + 60_000 });
  const grant = await granted.promise;
  assert.equal(grant.state, "granted", JSON.stringify(grant));
  f.run = command => input.withChatLease(2, {
    sid, epoch: grant.epoch, grantExpiresAtMs: now + 10_000, ...command
  }, () => effects.push(command));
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

test("H11 validates input and all three decisions on the same controller without PTY input", async t => {
  const f = await fixture(t);
  const commands = [send, answer("allow-once"), answer("allow-always"), answer("deny")];
  for (const cmd of commands) assert.equal(await f.run(cmd), true);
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

// Run as a real sibling of the CLI. Each case gets a fresh private bus.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { runMcpServe } from "../../dist/index.js";
import { reassertAttachment } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/reassert";
import { deletePresence, readPresence, writePresence, writePresenceSuperseding } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { NotificationDispatcher } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/notifications";

const cliPid = Number(process.argv[2]);
const [provider, replacement] = process.argv[3].split(",").map(Number);
const instance = "muse:saffron:222222222222";
const workspace = { id: "ws:saffron", label: "saffron", path: process.cwd(), host: "muse" };
const launchContext = { cwd: workspace.path, command: "muse", nativePty: { session: "h2a-saffron", cliPid } };
function setup(active = () => true) {
  const root = fs.mkdtempSync(join(process.env.H2A_ROOT + "-", "bus-"));
  const registry = new SessionRegistry(root, { autoHeartbeat: false });
  const reader = registry.open({ instance, host: "Muse", workspace, launchContext });
  const id = reader.sessionId;
  const allowed = registry.armNativeReader(id, active);
  assert.ok(allowed(), "the ordinary current reader is armed");
  const winner = { ...reader, host: "muse", pid: provider, sessionId: "sess:winner" };
  const result = writePresenceSuperseding(root, winner);
  assert.deepEqual(result.superseded, [id]);
  assert.equal(allowed(), false, "ordinary arrival cannot drive across an unconfirmed row loss");
  return { root, registry, id, winner, allowed };
}
fs.mkdirSync(process.env.H2A_ROOT + "-");
function retire({ registry, id, root }) {
  assert.equal(registry.reassertPresence(id).repaired, false);
  assert.equal(registry.holds(id), false);
  assert.deepEqual(registry.list(), []);
  assert.equal(readPresence(root, id), undefined);
}
const future = new Date(Date.now() + 120_000).toISOString();
const stale = new Date(Date.now() - 120_000).toISOString();
const cases = {
  "foreign owner": { pid: process.ppid },
  "dead PID": { pid: 4194305 },
  "recycled PID": { startTime: 1 },
  "CLI itself": { pid: cliPid },
  mirror: { mirroredAt: new Date().toISOString() },
  closed: { state: "closed" },
  opening: { state: "opening" },
  draining: { state: "draining" },
  stale: { heartbeatAt: stale },
  future: { heartbeatAt: future },
  "wrong host": { host: "claude" },
  "relative path": { workspace: { ...workspace, path: "." } },
  "wrong path": { workspace: { ...workspace, path: process.env.HOME } },
  "wrong PTY": { launchContext: { ...launchContext, nativePty: { cliPid, session: "h2a-other" } } },
  "wrong CLI": { launchContext: { ...launchContext, nativePty: { ...launchContext.nativePty, cliPid: replacement } } },
};
for (const [label, patch] of Object.entries(cases)) {
  const fx = setup();
  writePresence(fx.root, { ...fx.winner, ...patch });
  retire(fx);
  writePresence(fx.root, fx.winner);
  assert.equal(fx.registry.retainedInbox(), undefined, label);
  assert.equal(fx.allowed(), false, label);
}
for (const [label, patch] of Object.entries({
  ...cases,
  "changed owner": { pid: replacement },
  "split IDs": { instance: "muse:saffron:333333333333" },
  "wrong workspace": { workspace: { ...workspace, id: "ws:other" } },
  "missing workspace": { workspace: undefined },
  "targetless descendant": { launchContext: undefined },
  "wrong boot": { bootId: "11111111-2222-4333-8444-555555555555" },
  "renamed file": null, "lost winner": null, "unreadable row": null, fork: null, "new ID": null,
})) {
  const fx = setup();
  retire(fx);
  const { registry, allowed, root, winner } = fx;
  assert.equal(registry.retainedInbox(), instance);
  assert.equal(allowed(), true);
  const { path } = writePresence(root, winner);
  if (patch) fs.writeFileSync(path, JSON.stringify({ ...readPresence(root, winner.sessionId), ...patch }));
  if (label === "renamed file") fs.renameSync(path, path + ".other.json");
  if (label === "unreadable row") fs.writeFileSync(path, "{");
  if (label === "lost winner" || label === "new ID") deletePresence(root, winner.sessionId);
  if (label === "fork" || label === "new ID") writePresence(root, { ...winner, sessionId: "sess:fork" });
  assert.equal(registry.retainedInbox(), undefined, label);
  if (label === "renamed file") fs.rmSync(path + ".other.json");
  deletePresence(root, "sess:fork");
  writePresence(root, winner);
  assert.equal(allowed(), false, label + " cannot restart from a later row");
}
for (const [pid, fault] of [[provider, "birth"], [cliPid, "birth"], [process.ppid, "birth"],
  [process.pid, "birth"], [provider, "Z"], [cliPid, "Z"], [process.ppid, "unreadable"]]) {
  const fx = setup();
  retire(fx);
  assert.ok(fx.allowed());
  const read = fs.readFileSync;
  try {
    fs.readFileSync = (path, ...rest) => {
      if (path !== "/proc/" + pid + "/stat") return read(path, ...rest);
      if (fault === "unreadable") throw Error("unavailable proc frame");
      const stat = read(path, "utf8");
      const at = stat.lastIndexOf(")") + 2;
      const fields = stat.slice(at).split(" ");
      if (fault === "Z") fields[0] = "Z";
      else fields[19] = String(Number(fields[19]) + 1);
      return stat.slice(0, at) + fields.join(" ");
    };
    syncBuiltinESMExports();
    assert.equal(fx.allowed(), false, fault);
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
  }
  assert.equal(fx.registry.retainedInbox(), undefined);
}
for (const cause of ["abort", "closeAsync", "shutdown", "close"]) {
  let live = true;
  const { registry, id, allowed } = setup(() => live);
  const pending = registry.reassertPresenceAsync(id);
  let closing;
  if (cause === "abort") live = false;
  if (cause === "closeAsync") closing = registry.closeAsync(id);
  if (cause === "shutdown") registry.closeAll();
  if (cause === "close") registry.close(id);
  assert.equal(allowed(), false, cause);
  await Promise.all([pending, closing]);
  live = true;
  assert.equal(registry.retainedInbox(), undefined, cause);
  assert.equal(allowed(), false, cause);
}
{
  let live = true;
  const { registry, id, root } = setup(() => live);
  await registry.reassertPresenceAsync(id);
  let reads = 0, arrivals = 0;
  const dispatcher = new NotificationDispatcher(registry, { readInbox: () => {
    if (++reads === 1) throw Error("inbox unavailable");
    return [{ id: "mail" }];
  } }, root, () => assert.fail("retired reader emitted an event"), 100);
  dispatcher.setOnInboxArrival(recipient => { assert.equal(recipient, instance); arrivals++; });
  dispatcher.tick();
  assert.equal(arrivals, 0);
  dispatcher.tick();
  assert.equal(arrivals, 1);
  live = false;
  dispatcher.tick();
  live = true;
  dispatcher.tick();
  assert.equal(reads, 2, "target change cancels polling permanently");
}
let held = true;
await reassertAttachment({ sessionId: "sess:reader", instance, workspace }, {
  holds: () => held, publish: () => { held = false; return { repaired: false }; },
  liveInWorkspace: () => assert.fail("retired reader participated in an election"),
  appendClaim: () => assert.fail("retired reader reasserted a claim"),
});

// Exercise actual connection cancellation and failure of the last activation
// step. A pre-existing readiness file makes publication of the ACK fail.
for (const rollback of [false, true]) {
  const root = fs.mkdtempSync(join(process.env.H2A_ROOT + "-", "stdio-"));
  const controller = new AbortController();
  const stdin = new PassThrough();
  const env = {
    ...process.env, H2A_ROOT: root, H2A_MCP_CENTRAL: "0", H2A_NATIVE_PRESENCE_NAME: "saffron",
    H2A_NATIVE_PRESENCE_PID: String(cliPid), H2A_NATIVE_PRESENCE_BINDING: "muse:11111111-1111-4111-8111-111111111111",
    H2A_NATIVE_PTY_SESSION: "h2a-saffron", H2A_NATIVE_TARGET_SESSION: "h2a-saffron",
  };
  if (rollback) {
    env.H2A_MCP_READY_FILE = join(root, "taken");
    env.H2A_MCP_READY_NONCE = "22222222-2222-4222-8222-222222222222";
    fs.writeFileSync(env.H2A_MCP_READY_FILE, "taken");
  }
  let registry, id, allowed;
  const done = runMcpServe({ root, host: "muse", "auto-open": "true", wake: "native" }, {
    stdin, stdout: new PassThrough(), stderr: new PassThrough(), cwd: process.cwd, env, signal: controller.signal,
    onServer(server) {
      registry = server.sessions;
      const arm = registry.armNativeReader.bind(registry);
      registry.armNativeReader = (sid, active) => {
        id = sid;
        allowed = arm(sid, active);
        return allowed;
      };
    },
  });
  try {
    const end = Date.now() + 6000;
    while (!allowed && Date.now() < end) await delay(10);
    assert.ok(allowed, "actual signer activation reached the reader registration");
    if (rollback) {
      assert.equal(registry.holds(id), false);
      assert.equal(readPresence(root, id), undefined);
    } else {
      const [reader] = registry.list();
      assert.ok(allowed());
      const stat = fs.readFileSync(`/proc/${provider}/stat`, "utf8");
      const startTime = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
      writePresenceSuperseding(root, { ...reader, pid: provider, startTime, sessionId: "sess:second" });
      await registry.reassertPresenceAsync(id);
      assert.equal(registry.retainedInbox(), reader.instance);
      controller.abort();
    }
    assert.equal(allowed(), false);
    assert.equal(registry.retainedInbox(), undefined);
  } finally {
    controller.abort();
    stdin.end();
    await done;
  }
}

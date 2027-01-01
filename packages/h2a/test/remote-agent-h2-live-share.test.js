import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runRemoteSessionVerb } from "../dist/cli.js";
import { observeLocks } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks";
import { createCatalogueProjector } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/catalogue-watch";
import { enableRemoteControlServing } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/serving-state";
import { runRemoteControlVerbAsync } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/service";
import { readShareOptIn, resolveShareAllowlistFilePath, setShareOptIn } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/share-allowlist";
import { nativeCatalogueSid } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/wire-ids";

async function fixture(t) {
  const root = mkdtempSync(join(process.env.TMPDIR, "remote-h2-"));
  const native = { id: "fixture", generation: "gen", incarnation: "inc", status: "running", socketPath: "fixture.sock", cliHost: "claude" };
  const sid = nativeCatalogueSid(native.id);
  const options = {
    root, configDir: root, env: { H2A_REMOTE_CONTROL: "1", HOME: root }, session: sid,
    readNativeInventory: async () => ({ complete: true, sessions: [native] }),
    confirm: "on", isInteractive: true, ownerTerminal: () => true, ackTimeoutMs: 0, askConversation: async () => "no-terminal"
  };
  enableRemoteControlServing(root);
  const catalogue = createCatalogueProjector({ ...options, readPresences: () => [] });
  t.after(() => { catalogue.stopWatch(); rmSync(root, { recursive: true }); });
  await new Promise(resolve => catalogue.startWatch(resolve));
  const file = resolveShareAllowlistFilePath(options);
  const entry = () => readShareOptIn({ ...options, sid });
  const on = async (liveChat = true) => {
    const result = await runRemoteControlVerbAsync("on", { ...options, liveChat });
    assert.equal(result.ok, true, result.message);
    return entry().shareRevision;
  };
  const bytes = revision => {
    const sent = [];
    const gate = catalogue.withLiveChatAllowed(sid, revision, () => sent.push(Buffer.from("fixture")));
    assert.equal(gate.allowed, sent.length === 1);
    return Buffer.concat(sent).length;
  };
  return { options, catalogue, sid, file, entry, on, bytes, raw: () => JSON.parse(readFileSync(file)) };
}

test("H2 old v1 terminal records export zero live bytes", async t => {
  const f = await fixture(t);
  const revision = await f.on(false);
  assert.equal(f.raw().version, 1);
  assert.ok(f.catalogue.withShareAllowed(f.sid, () => {}, { shareRevision: revision }).allowed);
  assert.equal(f.bytes(revision), 0);
});

test("H2 explicit --live-chat requires interactive --confirm on and describes shared content", async t => {
  const f = await fixture(t);
  const args = ["remote", "on", f.sid, "--root", f.options.root, "--live-chat"];
  let out = "", err = "";
  const io = { stdout: { write: s => out += s }, stderr: { write: s => err += s } };
  for (const stream of [process.stdin, process.stdout]) {
    const old = Object.getOwnPropertyDescriptor(stream, "isTTY");
    t.after(() => old ? Object.defineProperty(stream, "isTTY", old) : delete stream.isTTY);
    Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
  }
  assert.equal(await runRemoteSessionVerb("on", args, {}, io, f.options), 1);
  assert.match(err, /--confirm on/);
  assert.equal(f.entry(), undefined);
  assert.equal(await runRemoteSessionVerb("on", [...args, "--confirm", "on"], {}, io, f.options), 0);
  assert.match(JSON.parse(out).warning.join(" "), /consent on a local terminal/);
  assert.equal(f.entry().historyRevision, undefined);
  const asked = [];
  const accepted = await runRemoteControlVerbAsync("on", {
    ...f.options, liveChat: true, askConversation: async (_session, tool) => { asked.push(tool); return "accepted"; }
  });
  assert.deepEqual(asked, ["claude"]);
  assert.match(accepted.warning.join(" "), /messages.*replies.*tool/i);
  assert.equal(f.entry().historyRevision, f.entry().shareRevision);
  assert.equal(f.bytes(f.entry().shareRevision), 7);
});

test("H2 migration rotates only the confirmed revision and old readers reject v2", async t => {
  const f = await fixture(t);
  const other = setShareOptIn({ ...f.options, sid: nativeCatalogueSid("other"), hostGeneration: "g", incarnation: "i" }).entry;
  const old = await f.on(false);
  const current = await f.on();
  assert.notEqual(current, old);
  const { version, entries } = f.raw();
  assert.equal(version, 2);
  assert.deepEqual(entries.find(e => e.sid === other.sid), other);
  assert.equal(f.entry().liveChatRevision, current);
  assert.equal(f.bytes(current), 7);
});

test("H2 missing or mismatched revision exports zero bytes even after live re-confirmation", async t => {
  const f = await fixture(t);
  const stale = await f.on();
  await f.on();
  assert.equal(f.bytes(stale), 0);
  assert.equal(f.bytes(undefined), 0);
});

test("H2 malformed or downgraded consent exports zero bytes", async t => {
  const f = await fixture(t);
  const revision = await f.on();
  const entry = f.entry();
  for (const [version, liveChatRevision] of [[2, true], [2, "x".repeat(22)], [1, revision], [2, undefined]]) {
    writeFileSync(f.file, JSON.stringify({ version, entries: [{ ...entry, liveChatRevision }] }));
    assert.equal(f.bytes(revision), 0);
  }
});

test("H2 concurrent off during inventory resolution exports zero bytes", async t => {
  const f = await fixture(t);
  const revision = await f.on();
  const pending = f.catalogue.resolveOpen(f.sid).then(target => {
    assert.ok(target.ok);
    return f.bytes(revision);
  });
  const off = runRemoteControlVerbAsync("off", f.options);
  assert.equal(await pending, 0);
  assert.ok((await off).entryRemoved);
  assert.equal(f.entry(), undefined);
});

test("H2 plain on removes live sharing and confirmed revoke removes the grant", async t => {
  const f = await fixture(t);
  const previous = await f.on();
  const terminal = await f.on(false);
  assert.equal(f.bytes(previous), 0);
  assert.equal(f.bytes(terminal), 0);
  assert.equal(f.raw().version, 1);
  const current = await f.on();
  assert.ok((await runRemoteControlVerbAsync("revoke", { ...f.options, confirm: "revoke" })).ok);
  assert.equal(f.entry(), undefined);
  assert.equal(f.bytes(current), 0);
});

test("H2 concurrent off prevents an in-flight live renewal from restoring consent", async t => {
  const f = await fixture(t);
  await f.on();
  const renewal = runRemoteControlVerbAsync("on", { ...f.options, liveChat: true });
  assert.ok((await runRemoteControlVerbAsync("off", f.options)).entryRemoved);
  assert.equal((await renewal).ok, false);
  assert.equal(f.entry(), undefined);
});

test("H2 concurrent off during first confirmation exports zero bytes even without a previous revision", async t => {
  const f = await fixture(t);
  const first = runRemoteControlVerbAsync("on", { ...f.options, liveChat: true });
  assert.ok((await runRemoteControlVerbAsync("off", f.options)).ok);
  const result = await first;
  assert.equal(f.bytes(f.entry()?.shareRevision), 0);
  assert.equal(result.ok, false);
  assert.equal(f.entry(), undefined);
});

test("H2 removing one of two live shares preserves the other and its revision", async t => {
  const f = await fixture(t);
  const revision = await f.on();
  const other = nativeCatalogueSid("other");
  const second = setShareOptIn({
    configDir: f.options.configDir, sid: other, hostGeneration: "g", incarnation: "i", liveChat: true
  });
  assert.ok(second.ok);
  assert.ok((await runRemoteControlVerbAsync("off", { ...f.options, session: other })).entryRemoved);
  assert.equal(f.raw().version, 4);
  assert.equal(f.bytes(revision), 7);
});

test("H2 requires an interactive confirmation and enqueues inside the revocation lock", async t => {
  const f = await fixture(t);
  const denied = await runRemoteControlVerbAsync("on", { ...f.options, isInteractive: false, liveChat: true });
  assert.equal(denied.reason, "terminal-gate");
  assert.equal(f.entry(), undefined);
  const revision = await f.on();
  const events = [];
  observeLocks(event => events.push(event.lock + ":" + event.event), () =>
    f.catalogue.withLiveChatAllowed(f.sid, revision, () => events.push("enqueue")));
  assert.deepEqual(events, ["remote-control:acquired", "enqueue", "remote-control:released"]);
});

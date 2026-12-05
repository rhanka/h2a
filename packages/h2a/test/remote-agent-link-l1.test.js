// Pilot link L1: the link port, its `pane-link/1` frames and its gate, against the fake site peer. Fictitious data, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createLinkPort, remoteLinkGate, setRemoteControlKillFlag, PANE_LINK_PUBLISH_MAX_BYTES, PANE_LINK_TEXT_MAX_BYTES } from "../dist/runtime/remote-agent/index.js";
import { createFakeLinkPeer, FAKE_LINK_FRAME_TYPES } from "./helpers/remote-link-peer.js";
const base = mkdtempSync(join(process.env.TMPDIR, "link-l1-"));
test.after(() => rmSync(base, { recursive: true, force: true }));
const ON = { H2A_REMOTE_CONTROL: "1" };
const intent = (intentId, more) => ({ intentId, sessionRef: "s-1", remainingMs: 59_000, ...more });

test("the link port has six methods, carries the closed frame set and creates no intent", async () => {
  const peer = createFakeLinkPeer();
  const port = createLinkPort(peer.transport, remoteLinkGate(join(base, "open"), ON));
  assert.deepEqual(Object.keys(port).sort(), ["claimIntents", "close", "publishScreen", "publishSnapshot", "publishTurns", "settleIntent"]);
  assert.deepEqual(await port.publishSnapshot({ schemaVersion: 1, sessions: [{ ref: "s-1" }] }), { ok: true });
  assert.deepEqual(await port.publishTurns("s-1", 0, [{ turnId: "t-1", sequence: 1, role: "assistant", text: "fictitious" }]), { ok: true });
  assert.deepEqual(await port.publishScreen("s-1", "Allow? (y/n)"), { ok: true });
  const good = [intent("i-1", { kind: "send", text: "go on" }), intent("i-2", { kind: "key", key: "Ctrl-C" }), intent("i-3", { kind: "stop" }), intent("i-4", { kind: "answer", decisionRef: "d-1", text: "A" })];
  const bad = [intent("i-5", { kind: "exec", text: "x" }), intent("i-6", { kind: "key", key: "F1" }), intent("i-7", { kind: "send", text: "x".repeat(PANE_LINK_TEXT_MAX_BYTES + 1) }), intent("i-8", { kind: "stop", remainingMs: 0 })];
  for (const one of [...good, ...bad]) peer.createIntent(one);
  assert.deepEqual(await port.claimIntents(null, 0), { ok: true, cursor: "8", intents: good });
  assert.deepEqual([...peer.state.settled], bad.map((one) => [one.intentId, "refused:malformed-intent"]), "a malformed intent is refused, never delivered");
  assert.deepEqual([await port.settleIntent("i-1", { outcome: "done" }), peer.state.settled.get("i-1")], [{ ok: true }, "done"]);
  assert.deepEqual(await port.publishSnapshot({ pad: "x".repeat(PANE_LINK_PUBLISH_MAX_BYTES) }), { ok: false, reason: "snapshot-too-large" });
  assert.deepEqual(await port.publishScreen("s-1", "x".repeat(PANE_LINK_TEXT_MAX_BYTES + 1)), { ok: false, reason: "screen-too-large" });
  assert.deepEqual([...new Set(peer.state.frames.map((frame) => `${frame.v} ${frame.type}`))].sort(), FAKE_LINK_FRAME_TYPES.map((type) => `pane-link/1 ${type}`));
  assert.equal(await port.close().then(() => peer.state.closed), true);
});

test("flag off or kill set refuses every exchange and the transport is not called", async () => {
  const peer = createFakeLinkPeer();
  const root = join(base, "killed");
  const calls = (port) => Promise.all([port.publishSnapshot({}), port.publishTurns("s-1", 0, []), port.publishScreen("s-1", ""), port.claimIntents(null, 0), port.settleIntent("i-1", { outcome: "done" })]);
  for (const [env, reason] of [[{}, "remote-control-disabled"], [{ H2A_REMOTE_CONTROL: "true" }, "remote-control-disabled"], [{ ...ON, H2A_REMOTE_OFF: "1" }, "killed"]]) {
    for (const reply of await calls(createLinkPort(peer.transport, remoteLinkGate(root, env)))) assert.deepEqual(reply, { ok: false, reason });
  }
  const port = createLinkPort(peer.transport, remoteLinkGate(root, ON));
  assert.deepEqual(await port.publishScreen("s-1", "before the kill"), { ok: true });
  setRemoteControlKillFlag(root);
  for (const reply of await calls(port)) assert.deepEqual(reply, { ok: false, reason: "killed" }, "the gate is read at each call");
  assert.equal(peer.state.frames.length, 1, "no refused call reached the transport");
});

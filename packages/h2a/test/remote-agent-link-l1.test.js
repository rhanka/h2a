// Pilot link L1: the link port, its `pane-link/1` frames and its gate, against the fake site peer. Fictitious data, no network.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createLinkPort, remoteLinkGate, setRemoteControlKillFlag, PANE_LINK_PUBLISH_MAX_BYTES, PANE_LINK_TEXT_MAX_BYTES } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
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
  for (const [env, reason] of [[{ H2A_REMOTE_CONTROL: "0" }, "remote-control-disabled"], [{ H2A_REMOTE_CONTROL: "true" }, "remote-control-disabled"], [{ ...ON, H2A_REMOTE_OFF: "1" }, "killed"]]) {
    for (const reply of await calls(createLinkPort(peer.transport, remoteLinkGate(root, env)))) assert.deepEqual(reply, { ok: false, reason });
  }
  const port = createLinkPort(peer.transport, remoteLinkGate(root, ON));
  assert.deepEqual(await port.publishScreen("s-1", "before the kill"), { ok: true });
  setRemoteControlKillFlag(root);
  for (const reply of await calls(port)) assert.deepEqual(reply, { ok: false, reason: "killed" }, "the gate is read at each call");
  assert.equal(peer.state.frames.length, 1, "no refused call reached the transport");
});

test("link bounds outgoing fields and batches before the transport is called", async () => {
  const frames = [];
  const port = linkWithResponse({ ok: true }, (frame) => frames.push(frame));
  const longField = "x".repeat(257);
  const turn = { turnId: "t-1", sequence: 1, role: "assistant" };
  for (const reply of await Promise.all([
    port.claimIntents(longField, 0), port.claimIntents(null, -1), port.claimIntents(null, 0.5),
    port.claimIntents(null, Infinity), port.claimIntents(null, 60_001),
    port.publishScreen("", ""), port.publishTurns(longField, 0, []),
    port.publishTurns("s-1", -1, []), port.publishTurns("s-1", 0, [{ ...turn, turnId: "" }]),
    port.publishTurns("s-1", 0, [{ ...turn, sequence: NaN }]),
    port.publishTurns("s-1", 0, [{ ...turn, role: longField }]),
    port.publishTurns("s-1", 0, Array(257).fill(turn)),
    port.settleIntent(longField, { outcome: "done" }),
    port.settleIntent("i-1", { outcome: "refused", reason: longField })
  ])) assert.equal(reply.ok, false);
  assert.deepEqual(frames, []);
});

function linkWithResponse(reply, onExchange = () => {}) {
  return createLinkPort({
    exchange: async (frame, options) => {
      onExchange(frame, options);
      return options === undefined ? reply : JSON.stringify(reply);
    },
    close: async () => {}
  }, () => undefined);
}

test("claim bounds the decoded batch, cursor and refusal reason and caps the transport response", async () => {
  const stop = intent("i-1", { kind: "stop" });
  const oversized = "x".repeat(PANE_LINK_PUBLISH_MAX_BYTES);
  const replies = [
    [{ ok: true, cursor: "c", intents: Array.from({ length: 65 }, (_, i) => ({ ...stop, intentId: String(i) })) }, "invalid-claim"],
    [{ ok: true, cursor: "é".repeat(129), intents: [stop] }, "invalid-claim"],
    [{ ok: false, reason: "x".repeat(257) }, "link-refused"],
    [{ ok: true, intents: [stop], extra: oversized }, "link-response-too-large"]
  ];
  for (const [body, reason] of replies) {
    let budget;
    const port = linkWithResponse(body, (_frame, options) => { budget = options?.maxResponseBytes; });
    assert.deepEqual(await port.claimIntents(null, 0), { ok: false, reason });
    assert.equal(budget, 64 * 1024);
  }
});

test("snapshot and turns serialization stops before reading values beyond the JSON byte budget", async () => {
  const peer = createFakeLinkPeer();
  const port = createLinkPort(peer.transport, () => undefined);
  const reads = [];
  const payload = {
    pad: "\n".repeat(PANE_LINK_PUBLISH_MAX_BYTES / 2),
    get tail() { reads.push("tail"); return true; }
  };
  assert.deepEqual(await port.publishSnapshot(payload), { ok: false, reason: "snapshot-too-large" });
  const turn = { turnId: "t-1", sequence: 1, role: "assistant", tool: payload };
  assert.deepEqual(await port.publishTurns("s-1", 0, [turn]), { ok: false, reason: "turns-too-large" });
  assert.deepEqual(reads, []);
  assert.deepEqual(peer.state.frames, []);
  assert.deepEqual(await port.publishSnapshot("🧪".repeat(16_383) + "é"), { ok: true });
  assert.deepEqual(await port.publishSnapshot("🧪".repeat(16_384)), { ok: false, reason: "snapshot-too-large" });
});

test("kill between scheduling and exchange prevents the exchange", async () => {
  const peer = createFakeLinkPeer();
  let killed = false;
  const port = createLinkPort(peer.transport, () => killed ? "killed" : undefined);
  queueMicrotask(() => { killed = true; });
  assert.deepEqual(await port.publishScreen("s-1", ""), { ok: false, reason: "killed" });
  assert.deepEqual(peer.state.frames, []);
});

test("kill during claim or a malformed-intent settlement suppresses the entire result", async () => {
  for (const during of ["claim", "settle"]) {
    let killed = false;
    const seen = [];
    const stop = intent("i-1", { kind: "stop" });
    const peer = {
      exchange: async (frame, options) => {
        seen.push(frame.type);
        await Promise.resolve();
        if (frame.type === during) killed = true;
        const reply = frame.type === "claim"
          ? { ok: true, cursor: "next", intents: [stop, intent("i-2", { kind: "invalid" })] }
          : { ok: true };
        return options === undefined ? reply : JSON.stringify(reply);
      },
      close: async () => {}
    };
    const port = createLinkPort(peer, () => killed ? "killed" : undefined);
    assert.deepEqual(await port.claimIntents(null, 0), { ok: false, reason: "killed" });
    assert.deepEqual(seen, during === "claim" ? ["claim"] : ["claim", "settle"]);
  }
});

test("duplicate intent IDs invalidate the whole batch before any settlement or delivery", async () => {
  const stop = intent("i-1", { kind: "stop" });
  for (const kind of ["stop", "invalid"]) {
    const seen = [];
    const port = linkWithResponse({
      ok: true, cursor: "next", intents: [stop, { ...stop, kind }]
    }, (frame) => seen.push(frame.type));
    assert.deepEqual(await port.claimIntents(null, 0), { ok: false, reason: "duplicate-intent" });
    assert.deepEqual(seen, ["claim"]);
  }
});

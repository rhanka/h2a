// Pilot link L2: `pilot-https` against the fake site peer bound on loopback. Fictitious bearer and data, no outside network.
import assert from "node:assert/strict";
import test from "node:test";
import { createLinkPort, createPilotHttpsTransport, PILOT_STATION_BASE, PILOT_STATION_PATHS } from "../dist/runtime/remote-agent/index.js";
import { createFakeLinkPeer, listenFakeLinkPeer, FAKE_LINK_FRAME_TYPES } from "./helpers/remote-link-peer.js";

const BEARER = "fictitious-station-bearer";
const STATION_URLS = FAKE_LINK_FRAME_TYPES.map((type) => `${PILOT_STATION_BASE}/${type}`);
async function setup(credential = () => BEARER) {
  const peer = createFakeLinkPeer();
  const site = await listenFakeLinkPeer(peer, BEARER);
  const delays = [];
  const transport = createPilotHttpsTransport({ server: `${site.origin}/ignored/path?x=1`, credential, sleep: async (ms) => void delays.push(ms) });
  return { peer, site, delays, transport, port: createLinkPort(transport, () => undefined) };
}

test("pilot-https sends the bearer to the station group of its bound server only, through the closed path list", async () => {
  const { peer, site, port, transport } = await setup();
  try {
    assert.deepEqual(Object.values(PILOT_STATION_PATHS).map((path) => PILOT_STATION_BASE + path).sort(), STATION_URLS, "one path per frame type");
    assert.equal(STATION_URLS.some((url) => /intent/i.test(url)), false, "no path creates an intent");
    assert.deepEqual(await port.publishSnapshot({ schemaVersion: 1, sessions: [] }), { ok: true });
    assert.deepEqual(await port.publishTurns("s-1", 0, [{ turnId: "t-1", sequence: 1, role: "user", text: "fictitious" }]), { ok: true });
    assert.deepEqual(await port.publishScreen("s-1", "$ "), { ok: true });
    const queued = { intentId: "i-1", sessionRef: "s-1", remainingMs: 58_000, kind: "key", key: "Enter" };
    peer.createIntent(queued);
    assert.deepEqual(await port.claimIntents("0", 25_000), { ok: true, cursor: "1", intents: [queued] }, "the claim is a long poll with a cursor");
    assert.deepEqual(peer.state.frames.at(-1), { v: "pane-link/1", type: "claim", cursor: "0", waitMs: 25_000 });
    assert.deepEqual(await port.settleIntent("i-1", { outcome: "done" }), { ok: true });
    assert.deepEqual(await transport.exchange({ v: "pane-link/1", type: "intent", kind: "send", text: "x" }), { ok: false, reason: "unknown-frame" });
    assert.deepEqual(site.requests.map((request) => request.url).sort(), STATION_URLS, "five requests, all inside the station group");
    assert.ok(site.requests.every((request) => request.method === "POST" && request.authorization === `Bearer ${BEARER}`));
    assert.throws(() => createPilotHttpsTransport({ server: "http://site.example", credential: () => BEARER }), /must be https/);
  } finally { await site.close(); }
});

test("pilot-https backs off after a failure, refuses a redirect and stops at close", async () => {
  let bearer = BEARER;
  const { site, delays, port } = await setup(async () => bearer);
  try {
    site.faults.push(503, 307, 404);
    assert.deepEqual(await port.publishScreen("s-1", "a"), { ok: false, reason: "http-503" });
    assert.deepEqual(await port.publishScreen("s-1", "b"), { ok: false, reason: "link-unavailable" }, "a redirect is refused, not followed");
    assert.deepEqual(await port.publishScreen("s-1", "c"), { ok: false, reason: "http-404" });
    assert.deepEqual(await port.publishScreen("s-1", "d"), { ok: true });
    assert.deepEqual(delays, [1_000, 2_000, 4_000], "each failure doubles the wait before the next exchange");
    assert.deepEqual(await port.publishScreen("s-1", "e"), { ok: true });
    assert.equal(delays.length, 3, "an answer resets the backoff");
    assert.equal(site.requests.some((request) => !STATION_URLS.includes(request.url)), false, "the bearer never left the station group");
    bearer = "another-fictitious-bearer";
    assert.deepEqual(await port.claimIntents(null, 0), { ok: false, reason: "http-401" });
    bearer = undefined;
    const before = site.requests.length;
    assert.deepEqual(await port.claimIntents(null, 0), { ok: false, reason: "sign-in-required" });
    await port.close();
    assert.deepEqual(await port.publishScreen("s-1", "f"), { ok: false, reason: "link-closed" });
    assert.equal(site.requests.length, before, "no request without a bearer, none after close");
  } finally { await site.close(); }
});

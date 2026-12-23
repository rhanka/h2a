// Pilot link L2: `pilot-https` against the fake site peer bound on loopback. Fictitious bearer and data, no outside network.
import assert from "node:assert/strict";
import test from "node:test";
import { createLinkPort, createPilotHttpsTransport, PANE_LINK_PUBLISH_MAX_BYTES, PILOT_REQUEST_TIMEOUT_MS, PILOT_STATION_BASE, PILOT_STATION_PATHS } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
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
    assert.deepEqual(await transport.exchange({ v: "pane-link/1", type: "intent", kind: "send", text: "x" }, {
      maxResponseBytes: PANE_LINK_PUBLISH_MAX_BYTES, beforeExchange: () => undefined
    }), { ok: false, reason: "unknown-frame" });
    assert.deepEqual(site.requests.map((request) => request.url).sort(), STATION_URLS, "five requests, all inside the station group");
    assert.ok(site.requests.every((request) => request.method === "POST" && request.authorization === `Bearer ${BEARER}`));
    assert.throws(() => createPilotHttpsTransport({ server: "http://site.example", credential: () => BEARER }), /must be https/);
  } finally { await site.close(); }
});

test("pilot-https cancels an oversized streamed response without Content-Length", { timeout: 2_000 }, async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(PANE_LINK_PUBLISH_MAX_BYTES));
      controller.enqueue(Uint8Array.of(32));
    },
    cancel() { cancelled = true; }
  });
  const response = new Response(body);
  assert.equal(response.headers.has("content-length"), false);
  const transport = createPilotHttpsTransport({ server: "https://site.example", credential: () => BEARER, fetch: async () => response });
  const port = createLinkPort(transport, () => undefined);
  assert.deepEqual(await port.publishScreen("s-1", "$ "), { ok: false, reason: "link-response-too-large" });
  assert.equal(cancelled, true);
});

test("pilot-https bounds the wait for a stalled credential", { timeout: 2_000 }, async (t) => {
  const deadline = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => deadline.signal);
  const started = Promise.withResolvers();
  const post = t.mock.fn();
  const transport = createPilotHttpsTransport({
    server: "https://site.example", fetch: post,
    credential: () => { started.resolve(); return new Promise(() => {}); }
  });
  const port = createLinkPort(transport, () => undefined);
  const pending = port.publishScreen("s-1", "$ ");
  await started.promise;
  deadline.abort(new DOMException("Timed out", "TimeoutError"));
  assert.deepEqual(await pending, { ok: false, reason: "link-unavailable" });
  assert.equal(timeout.mock.calls[0].arguments[0], PILOT_REQUEST_TIMEOUT_MS);
  assert.equal(post.mock.callCount(), 0);
});

test("pilot-https stops waiting on close and ignores a late credential", { timeout: 2_000 }, async (t) => {
  const started = Promise.withResolvers();
  const token = Promise.withResolvers();
  const post = t.mock.fn();
  const transport = createPilotHttpsTransport({
    server: "https://site.example", fetch: post,
    credential: () => { started.resolve(); return token.promise; }
  });
  const port = createLinkPort(transport, () => undefined);
  const pending = port.publishScreen("s-1", "$ ");
  await started.promise;
  await port.close();
  assert.deepEqual(await pending, { ok: false, reason: "link-closed" });
  token.resolve(BEARER);
  await new Promise(setImmediate);
  assert.equal(post.mock.callCount(), 0);
});

test("pilot-https checks the L1 gate again after credential preparation", async (t) => {
  let refused;
  const post = t.mock.fn();
  const transport = createPilotHttpsTransport({
    server: "https://site.example", fetch: post,
    credential: async () => { refused = "killed"; return BEARER; }
  });
  const port = createLinkPort(transport, () => refused);
  assert.deepEqual(await port.publishScreen("s-1", "$ "), { ok: false, reason: "killed" });
  assert.equal(post.mock.callCount(), 0);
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

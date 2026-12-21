/**
 * TEST-ONLY fake site peer for the pilot link (`pane-link/1`), outside `dist/`: it keeps the frames it received, an intent
 * queue and the settlements. `createIntent` stands for the web route group: a method of the fake, not a frame.
 */
import { createServer } from "node:http";
import { PANE_LINK_PUBLISH_MAX_BYTES } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/link-port";

export const FAKE_LINK_FRAME_TYPES = ["claim", "screen", "settle", "snapshot", "turns"];
export function createFakeLinkPeer() {
  const state = { frames: [], queue: [], claimed: [], settled: new Map(), closed: false };
  const exchange = async (frame, { maxResponseBytes, beforeExchange }) => {
    const stopped = beforeExchange();
    if (stopped !== undefined) return { ok: false, reason: stopped };
    state.frames.push(frame);
    if (frame?.v !== "pane-link/1" || !FAKE_LINK_FRAME_TYPES.includes(frame.type)) return { ok: false, reason: "unknown-frame" };
    if (frame.type === "settle") state.settled.set(frame.intentId, frame.outcome === "done" ? "done" : `${frame.outcome}:${frame.reason}`);
    if (frame.type !== "claim") return '{"ok":true}';
    state.claimed.push(...state.queue);
    const reply = JSON.stringify({ ok: true, cursor: String(state.claimed.length), intents: state.queue.splice(0) });
    return Buffer.byteLength(reply) <= maxResponseBytes ? reply : { ok: false, reason: "link-response-too-large" };
  };
  return { state, transport: { exchange, close: async () => { state.closed = true; } }, createIntent: (intent) => void state.queue.push(intent) };
}

/**
 * Binds the fake peer to a loopback HTTP server that mounts the station route group only: one POST path per frame type,
 * the bearer checked, 404 for anything else. `faults` holds the statuses to answer first, 307 pointing at the web group.
 */
export async function listenFakeLinkPeer(peer, bearer) {
  const requests = [];
  const faults = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ method: req.method, url: req.url, authorization: req.headers.authorization });
    const known = req.method === "POST" && FAKE_LINK_FRAME_TYPES.some((type) => req.url === `/api/v1/pane/link/v1/station/${type}`);
    const status = faults.shift() ?? (!known ? 404 : req.headers.authorization !== `Bearer ${bearer}` ? 401 : 200);
    res.writeHead(status, status === 307 ? { location: "/api/v1/pane/link/v1/web/intents" } : { "content-type": "application/json" });
    if (status !== 200) return res.end("not json");
    const reply = await peer.transport.exchange(JSON.parse(raw), {
      maxResponseBytes: PANE_LINK_PUBLISH_MAX_BYTES, beforeExchange: () => undefined
    });
    res.end(typeof reply === "string" ? reply : JSON.stringify(reply));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  return { requests, faults, origin: `http://127.0.0.1:${server.address().port}`, close };
}

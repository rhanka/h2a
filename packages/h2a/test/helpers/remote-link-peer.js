/**
 * TEST-ONLY fake site peer for the pilot link (`pane-link/1`), outside `dist/`: it keeps the frames it received, an intent
 * queue and the settlements. `createIntent` stands for the web route group: a method of the fake, not a frame.
 */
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

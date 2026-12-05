/**
 * Pilot link port (rc2 L1): the one seam between the remote agent and a site-side pane link store. Six methods and none
 * creates an intent (C1): an intent is born on the web route group only and reaches the station through `claimIntents`
 * of its own link. Frames are `pane-link/1`; turns keep `turnId` and `afterSequence`, the shape of the session turn wire,
 * so the trunk can carry them at DB-01. Fallback F1: the snapshot is an opaque JSON value bounded to 64 KiB, nothing comes
 * from pane-core. The gate is read again before every exchange: flag off or kill set refuses, the transport is not called.
 */
import { isRemoteControlEnabled, isRemoteControlKilledByEnv, REMOTE_CONTROL_DISABLED_REASON } from "./flag.js";
import { readRemoteControlKillFlag } from "./service.js";

export const PANE_LINK_VERSION = "pane-link/1" as const;
export const PANE_LINK_PUBLISH_MAX_BYTES = 64 * 1024; // a snapshot, or one batch of turns, as JSON text
export const PANE_LINK_TEXT_MAX_BYTES = 8 * 1024; // a screen tail, or the text of a `send` or `answer` intent
export const PANE_LINK_KEYS = ["Enter", "Esc", "Ctrl-C", "Up", "Down", "Left", "Right", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;
export type PaneLinkTurn = Readonly<{ turnId: string; sequence: number; role: string; text?: string; tool?: unknown }>;
/** A claimed intent. `remainingMs` is computed by the site: the station never compares its wall clock. */
export type PaneLinkIntent = Readonly<{ intentId: string; sessionRef: string; remainingMs: number }>
  & Readonly<{ kind: "send"; text: string } | { kind: "key"; key: (typeof PANE_LINK_KEYS)[number] } | { kind: "stop" } | { kind: "answer"; decisionRef: string; text: string }>;
export type PaneLinkSettlement = Readonly<{ outcome: "done" } | { outcome: "refused" | "expired"; reason: string }>;
/** Station frames, a closed set: publish, claim, settle. No member creates an intent. */
export type PaneLinkFrame = Readonly<{ v: typeof PANE_LINK_VERSION }> & Readonly<
  | { type: "snapshot"; snapshot: unknown }
  | { type: "turns"; sessionRef: string; afterSequence: number; turns: readonly PaneLinkTurn[] }
  | { type: "screen"; sessionRef: string; text: string }
  | { type: "claim"; cursor: string | null; waitMs: number }
  | ({ type: "settle"; intentId: string } & PaneLinkSettlement)>;
export type LinkRefusal = Readonly<{ ok: false; reason: string }>;
export type LinkAck = Readonly<{ ok: true }> | LinkRefusal;
export type LinkClaim = Readonly<{ ok: true; cursor: string | null; intents: readonly PaneLinkIntent[] }> | LinkRefusal;
/** An adapter carries frames and nothing else: `pilot-https` now, the trunk at DB-01. */
export type LinkTransport = Readonly<{ exchange(frame: PaneLinkFrame): Promise<unknown>; close(): Promise<void> }>;
export type LinkGate = () => string | undefined; // the refusal reason, or `undefined` when the link may be used
export interface LinkPort {
  publishSnapshot(snapshot: unknown): Promise<LinkAck>;
  publishTurns(sessionRef: string, afterSequence: number, turns: readonly PaneLinkTurn[]): Promise<LinkAck>;
  publishScreen(sessionRef: string, text: string): Promise<LinkAck>;
  claimIntents(cursor: string | null, waitMs: number): Promise<LinkClaim>;
  settleIntent(intentId: string, settlement: PaneLinkSettlement): Promise<LinkAck>;
  close(): Promise<void>;
}

/** Flag, then kill by environment or by file, read at each call. */
export function remoteLinkGate(root: string, env: Readonly<Record<string, string | undefined>> = process.env): LinkGate {
  return () => (!isRemoteControlEnabled(env) ? REMOTE_CONTROL_DISABLED_REASON : isRemoteControlKilledByEnv(env) || readRemoteControlKillFlag(root).kill ? "killed" : undefined);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= 256;
const isText = (value: unknown): value is string => typeof value === "string" && Buffer.byteLength(value, "utf8") <= PANE_LINK_TEXT_MAX_BYTES;
const jsonBytes = (value: unknown): number => { try { return Buffer.byteLength(JSON.stringify(value), "utf8"); } catch { return Number.POSITIVE_INFINITY; } };

/** Reads one claimed intent off the wire: the four closed kinds, bounded text, closed key list, at most 60 s left. */
export function readPaneLinkIntent(value: unknown): PaneLinkIntent | undefined {
  if (!isRecord(value) || !isId(value.intentId) || !isId(value.sessionRef) || typeof value.remainingMs !== "number" || !(value.remainingMs > 0 && value.remainingMs <= 60_000)) return undefined;
  const base = { intentId: value.intentId, sessionRef: value.sessionRef, remainingMs: value.remainingMs };
  const key = PANE_LINK_KEYS.find((candidate) => candidate === value.key);
  if (value.kind === "send" && isText(value.text) && value.text !== "") return { ...base, kind: "send", text: value.text };
  if (value.kind === "key" && key !== undefined) return { ...base, kind: "key", key };
  if (value.kind === "stop") return { ...base, kind: "stop" };
  if (value.kind === "answer" && isId(value.decisionRef) && isText(value.text)) return { ...base, kind: "answer", decisionRef: value.decisionRef, text: value.text };
  return undefined;
}

export function createLinkPort(transport: LinkTransport, gate: LinkGate): LinkPort {
  const v = PANE_LINK_VERSION;
  const send = async (frame: PaneLinkFrame, bytes = 0, max = 0): Promise<(Record<string, unknown> & { ok: true }) | LinkRefusal> => {
    const refused = gate() ?? (bytes > max ? `${frame.type}-too-large` : undefined);
    const reply: unknown = refused !== undefined ? { reason: refused } : await Promise.resolve().then(() => transport.exchange(frame)).catch(() => ({ reason: "link-unavailable" }));
    if (isRecord(reply) && reply.ok === true) return reply as Record<string, unknown> & { ok: true };
    return { ok: false, reason: isRecord(reply) && typeof reply.reason === "string" ? reply.reason : "link-refused" };
  };
  const ack = (frame: PaneLinkFrame, bytes?: number, max?: number): Promise<LinkAck> => send(frame, bytes, max).then((reply) => (reply.ok ? { ok: true } : reply));
  const settleIntent: LinkPort["settleIntent"] = (intentId, settlement) => ack({ v, type: "settle", intentId, ...settlement });
  return {
    publishSnapshot: (snapshot) => ack({ v, type: "snapshot", snapshot }, jsonBytes(snapshot), PANE_LINK_PUBLISH_MAX_BYTES),
    publishTurns: (sessionRef, afterSequence, turns) => ack({ v, type: "turns", sessionRef, afterSequence, turns }, jsonBytes(turns), PANE_LINK_PUBLISH_MAX_BYTES),
    publishScreen: (sessionRef, text) => ack({ v, type: "screen", sessionRef, text }, Buffer.byteLength(text, "utf8"), PANE_LINK_TEXT_MAX_BYTES),
    claimIntents: async (cursor, waitMs) => {
      const reply = await send({ v, type: "claim", cursor, waitMs });
      if (!reply.ok) return reply;
      const raws: readonly unknown[] = Array.isArray(reply.intents) ? reply.intents : [];
      for (const raw of raws) if (readPaneLinkIntent(raw) === undefined && isRecord(raw) && isId(raw.intentId)) await settleIntent(raw.intentId, { outcome: "refused", reason: "malformed-intent" });
      return { ok: true, cursor: typeof reply.cursor === "string" ? reply.cursor : cursor, intents: raws.map(readPaneLinkIntent).filter((intent) => intent !== undefined) };
    },
    settleIntent,
    close: () => transport.close()
  };
}

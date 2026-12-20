/**
 * Web lanes H2: the lane rows and rolling usage counts the pane and `webjob list` share.
 * Every value comes from a closed set, so an address or a header-like string never renders.
 */
import { ACCOUNTS, HOLD_REASONS, OUTCOMES_V2, QUEUES_V2, isActive } from "./webjobs-schema.js";
import type { ProjectionSnapshot } from "./webjobs-fold.js";
import type { ExternalJobRecord } from "./webjobs-schema.js";

export interface WebLaneRow { lane: string; queue: string; slot: number | null; account: string; state: string;
  elapsedMs: number; holdReason: string | null }
export interface WebLaneUsage { model: string; account: string; last3h: number; last24h: number; cost: "N-A" | "$0" }

const STATES: readonly string[] = ["queued", "running", ...OUTCOMES_V2, "stale"];
const closed = (set: readonly string[], value: unknown) => (set.includes(value as string) ? (value as string) : "unknown");
const HOUR = 3_600_000;

/** One row per lane (queue, slot): the active job owns it, else the latest one enqueued. */
export function projectWebLanes(view: Pick<ProjectionSnapshot, "records">, nowMs: number) {
  const lanes = new Map<string, { row: WebLaneRow; record: ExternalJobRecord }>();
  const usage = new Map<string, WebLaneUsage>();
  for (const record of view.records.values()) {
    if (record.source !== "web-queue") continue;
    const queue = closed(QUEUES_V2, record.queue), account = closed(ACCOUNTS, record.account);
    const slot = Number.isSafeInteger(record.slot) && record.slot! >= 1 && record.slot! <= 12 ? record.slot! : null;
    const state = closed(STATES, record.state), lane = slot === null ? queue : `${queue}#${slot}`;
    const hold = record.holdReason ?? (isActive(record.state) ? undefined : record.state);
    const row: WebLaneRow = { lane, queue, slot, account, state, elapsedMs: Math.max(0, Number(record.durationMs) || 0),
      holdReason: hold !== undefined && HOLD_REASONS.includes(hold as never) ? hold : null };
    const held = lanes.get(lane)?.record;
    if (held === undefined || rank(record) > rank(held)) lanes.set(lane, { row, record });
    const ageMs = nowMs - Date.parse(record.enqueuedAt);
    if (!(ageMs >= 0 && ageMs <= 24 * HOUR)) continue;
    const model = closed(QUEUES_V2, record.model), key = `${model} ${account}`;
    const entry = usage.get(key) ?? { model, account, last3h: 0, last24h: 0, cost: model === "gemini-helium" ? "$0" : "N-A" };
    entry.last24h += 1;
    if (ageMs <= 3 * HOUR) entry.last3h += 1;
    usage.set(key, entry);
  }
  const byKey = <T>(key: (item: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : 1);
  return { lanes: [...lanes.values()].map(entry => entry.row).sort(byKey(row => row.lane)),
    usage: [...usage.values()].sort(byKey(item => `${item.model} ${item.account}`)) };
}

/* An active job outranks any ended one; ties go to the latest enqueue. */
const rank = (record: ExternalJobRecord) => (isActive(record.state) ? 1e15 : 0) + (Date.parse(record.enqueuedAt) || 0);

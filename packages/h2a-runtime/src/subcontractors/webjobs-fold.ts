/**
 * Pure read side of `subcontractors/webjobs.jsonl`: fold journal events into
 * current records, derive the stale sweep and apply the pane retention window
 * (DELTA r2 §3.3/§5.1/§5.3, r3 §2.2/§3.3/§5.1, r4 §2.2).
 *
 * Nothing here writes: a stale state is DERIVED on every read, so a pane
 * refresh mutates no disk.
 */
import { parseJournal, readJournal } from "./webjobs-journal.js";
import { KEY, parseWebjobEvent } from "./webjobs-schema.js";
import type { ExternalJobOutcome, ExternalJobRecord, ExternalJobSource, ExternalJobState, ProcessIdentity,
  StaleReason, WebjobGrantScope } from "./webjobs-schema.js";

export const STALE_RUN_MS = 30 * 60_000, STALE_QUEUE_MS = 2 * 3_600_000;
export const PANE_RETENTION_MS = 30 * 60_000, PANE_TERMINAL_ROWS = 8;

/** `isAlive` undefined means the reader cannot probe, so it claims no stale verdict. */
export interface FoldOptions { nowMs: number; bootId: string; isAlive?: (proc: ProcessIdentity) => boolean; clockMs?: number
  /* The enrolled key of an `agentUuid`; the write path refuses an unenrolled reporter pair. */
  keyOwner?: (agentUuid: string) => string | undefined }
export interface TombstoneRecord { v: 1; event: "tombstone"; jobId: string; scopedKey: string; regHash: string;
  source: ExternalJobSource; reporterUuid: string; authScope: WebjobGrantScope; lastSeq: number;
  state: ExternalJobState; outcome?: ExternalJobOutcome; exitCode?: number; expiresAt: string }
export interface ProjectionSnapshot {
  records: ReadonlyMap<string, ExternalJobRecord>; rows: readonly ExternalJobRecord[];
  tombstones: ReadonlyMap<string, TombstoneRecord>; lines: number; bytes: number; watermarkMs: number;
}

const WINDOW_MS = 24 * 3_600_000, SKEW_MS = 5 * 60_000;
export const isActive = (state: ExternalJobState) => state === "queued" || state === "running";
/** r4 §2.2(1): the registration window, checked only for an unseen key. */
export const keyInWindow = (key: string, nowMs: number): boolean => {
  const epoch = Number(key.slice(0, 13));
  return KEY.test(key) && nowMs - WINDOW_MS <= epoch && epoch <= nowMs + SKEW_MS;
};

const elapsed = (anchor: string, end: string) => Math.max(0, Date.parse(end) - Date.parse(anchor));

/** Fold journal events into current records. Pure: never mutates disk. */
export function foldWebjobs(root: string, options: FoldOptions): ProjectionSnapshot {
  const records = new Map<string, ExternalJobRecord>(), tombstones = new Map<string, TombstoneRecord>();
  const text = readJournal(root).text, events = parseJournal(text);
  const watermarkMs = events.reduce<number>((max, raw) => {
    const stamp = (raw as { watermarkMs?: unknown }).watermarkMs;
    return typeof stamp === "number" && stamp > max ? stamp : max;
  }, 0);
  for (const raw of events) {
    const parsed = parseWebjobEvent(raw);
    if (!parsed.ok) continue;
    const event = parsed.event;
    if (event.event === "watermark") continue;
    /* Compaction output: a snapshot restores a live record verbatim (inc 4). */
    if (event.event === "snapshot") { records.set(event.record.jobId, { ...event.record }); continue; }
    /* A tombstone is the replay-only residue of a compacted job (inc 4). */
    if (event.event === "tombstone") {
      if (!records.has(event.jobId)) tombstones.set(event.jobId, { ...event });
      continue;
    }
    const record = records.get(event.jobId);
    if (event.event === "enqueue" || event.event === "init-start") {
      if (record) continue;
      const mesh = event.event === "init-start";
      records.set(event.jobId, { jobId: event.jobId, scopedKey: event.scopedKey, regHash: event.regHash, source: event.source,
        conductorUuid: event.conductorUuid, reporterUuid: event.reporterUuid, reporterKeyId: event.reporterKeyId,
        authScope: event.authScope, ...(event.event === "enqueue" ? { queue: event.queue } : {}),
        ...(event.order === undefined ? {} : { order: event.order }),
        model: event.model, label: event.label, proc: event.proc, lastSeq: 0, enqueuedAt: event.at,
        state: mesh ? "running" : "queued", ...(mesh ? { startedAt: event.at } : {}), lastSeenAt: event.at, durationMs: 0 });
      continue;
    }
    if (!record || !isActive(record.state)) continue;
    if (event.event === "start") Object.assign(record, { state: "running", startedAt: event.at, lastSeenAt: event.at, proc: event.proc });
    else if (event.event === "heartbeat") Object.assign(record, { lastSeq: event.seq, lastSeenAt: event.at });
    else if (event.event === "stale") Object.assign(record, { state: "stale", staleReason: event.reason, effectiveEndAt: event.effectiveEndAt });
    else Object.assign(record, { state: event.outcome, outcome: event.outcome, endedAt: event.at, effectiveEndAt: event.at,
      ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }) });
  }
  for (const record of records.values()) {
    const anchor = record.startedAt ?? record.enqueuedAt, seenMs = Date.parse(record.lastSeenAt);
    if (!isActive(record.state)) { record.durationMs = elapsed(anchor, record.effectiveEndAt ?? record.lastSeenAt); continue; }
    const ceiling = record.state === "running" ? STALE_RUN_MS : STALE_QUEUE_MS;
    const reason: StaleReason | undefined = record.proc.bootId !== options.bootId ? "reboot"
      : options.isAlive?.(record.proc) === false ? "pid-dead"
      : options.nowMs - seenMs > ceiling ? "silence-timeout" : undefined;
    const endMs = reason === "reboot" ? seenMs : reason === undefined ? options.nowMs : seenMs + ceiling;
    if (reason) Object.assign(record, { state: "stale", staleReason: reason, effectiveEndAt: new Date(endMs).toISOString() });
    record.durationMs = elapsed(anchor, new Date(endMs).toISOString());
  }
  return { records, rows: [], tombstones, lines: events.length, bytes: Buffer.byteLength(text, "utf8"), watermarkMs };
}

/** Folded records with the pane retention window and row cap applied (r2 §5.3). */
export function projectWebjobs(root: string, options: FoldOptions): ProjectionSnapshot {
  const folded = foldWebjobs(root, options), ended = (record: ExternalJobRecord) => record.effectiveEndAt ?? record.lastSeenAt;
  const all = [...folded.records.values()];
  const recent = all.filter(record => !isActive(record.state) && options.nowMs - Date.parse(ended(record)) <= PANE_RETENTION_MS)
    .sort((left, right) => Date.parse(ended(right)) - Date.parse(ended(left)));
  return { ...folded, rows: [...all.filter(record => isActive(record.state)), ...recent.slice(0, PANE_TERMINAL_ROWS)] };
}

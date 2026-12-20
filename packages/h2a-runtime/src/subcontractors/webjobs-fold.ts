/**
 * Pure read side of `subcontractors/webjobs.jsonl`: fold journal events into
 * current records, derive the stale sweep and apply the pane retention window
 * (DELTA r2 §3.3/§5.1/§5.3, r3 §2.2/§3.3/§5.1, r4 §2.2).
 *
 * Nothing here writes: a stale state is DERIVED on every read, so a pane
 * refresh mutates no disk.
 */
import { createHash } from "node:crypto";

import { parseJournal, readJournal } from "./webjobs-journal.js";
import { KEY, QUEUES, isActive, mapExitCode, parseWebjobEvent } from "./webjobs-schema.js";
import type { ExternalJobRecord, ExternalJobState, ProcessIdentity, StaleReason, TombstoneEvent,
  WebjobMutation, WebjobVersion } from "./webjobs-schema.js";

/*
 * Key, hash and event builders (QA-4). They are pure, so they live with the pure
 * half of the module: `jobIdFor` stays in the schema, which needs it to check every
 * event envelope, and the journal keeps only what touches a descriptor.
 */
export const scopedKeyFor = (signerUuid: string, key: string) => `${signerUuid}:${key}`;
export const registerHash = (parts: readonly unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** A registration's identity; a v2 slot or account joins it only when present, so every v1 hash is unchanged. */
export const registrationHash = (mutation: WebjobMutation) => registerHash([mutation.reporterUuid, mutation.conductorUuid,
  mutation.source ?? "web-queue", mutation.queue ?? null, mutation.model, mutation.label, mutation.order ?? null, mutation.proc,
  mutation.authScope, ...(mutation.slot === undefined && mutation.account === undefined ? [] : [mutation.slot ?? null, mutation.account ?? null])]);

/** Build the event one mutation appends; `floor` is the folded record's version, so a v2 job never writes a v1 line. */
export function mutationEvent(mutation: WebjobMutation, ids: { scopedKey: string; jobId: string; at: string }, floor: WebjobVersion = 1): unknown {
  const proc = mutation.proc!, monoMs = Date.parse(ids.at);
  /* Schema v2 (H1b): a v2 key, queue or model makes a v2 line; the schema alone judges each value. */
  const extra = Object.fromEntries((["slot", "account", "holdReason"] as const).flatMap(name => mutation[name] === undefined ? [] : [[name, mutation[name]]]));
  const v = floor === 2 || Object.keys(extra).length > 0 || [mutation.model, mutation.queue].some(id => id !== undefined && !QUEUES.includes(id as never)) ? 2 : 1;
  if (mutation.kind === "end") {
    return { v, event: "end", scopedKey: ids.scopedKey, jobId: ids.jobId, at: ids.at, reporterUuid: mutation.reporterUuid,
      outcome: mapExitCode(mutation.exitCode!, v), ...(mutation.exitCode === undefined ? {} : { exitCode: mutation.exitCode }), ...extra };
  }
  if (mutation.kind === "start" || mutation.kind === "heartbeat") {
    const tail = { scopedKey: ids.scopedKey, jobId: ids.jobId, at: ids.at, monoMs, reporterUuid: mutation.reporterUuid, proc };
    return mutation.kind === "start" ? { v, event: "start", ...tail } : { v, event: "heartbeat", seq: mutation.seq, ...tail };
  }
  const source = mutation.source ?? "web-queue";
  const base = { v, event: mutation.kind, scopedKey: ids.scopedKey, jobId: ids.jobId,
    regHash: registrationHash(mutation),
    source, at: ids.at, monoMs, conductorUuid: mutation.conductorUuid, reporterUuid: mutation.reporterUuid,
    reporterKeyId: mutation.reporterKeyId, authScope: mutation.authScope, model: mutation.model, label: mutation.label, proc };
  return mutation.kind === "enqueue" ? { ...base, queue: mutation.queue, order: mutation.order, ...extra }
    : { ...base, ...(mutation.order === undefined ? {} : { order: mutation.order }) };
}

export const STALE_RUN_MS = 30 * 60_000, STALE_QUEUE_MS = 2 * 3_600_000;
export const PANE_RETENTION_MS = 30 * 60_000, PANE_TERMINAL_ROWS = 8;

/**
 * `isAlive` undefined means the reader cannot probe, so it claims no stale verdict.
 * `bootId` undefined means the reader cannot tell boots apart, so it claims no
 * `reboot`: a host without procfs still gets a truthful pane instead of a wrong one.
 */
export interface FoldOptions { nowMs: number; bootId: string | undefined; isAlive?: (proc: ProcessIdentity) => boolean; clockMs?: number
  /* The enrolled key of an `agentUuid`; the write path refuses an unenrolled reporter pair. */
  keyOwner?: (agentUuid: string) => string | undefined }
/** A write always names its boot, so the mutation path narrows what the read side allows. */
export interface WriteOptions extends Omit<FoldOptions, "bootId"> { bootId: string }
/** The schema owns the only tombstone shape, and it already carries `jobId`. */
export type TombstoneRecord = TombstoneEvent;
export interface ProjectionSnapshot {
  records: ReadonlyMap<string, ExternalJobRecord>; rows: readonly ExternalJobRecord[];
  tombstones: ReadonlyMap<string, TombstoneRecord>; lines: number; bytes: number; watermarkMs: number;
  /* True when the journal is unreadable or wider than 0600: an empty view would be a lie. */
  unsafe: boolean;
}

const WINDOW_MS = 24 * 3_600_000, SKEW_MS = 5 * 60_000;
/** r4 §2.2(1): the registration window, checked only for an unseen key. */
export const keyInWindow = (key: string, nowMs: number): boolean => {
  const epoch = Number(key.slice(0, 13));
  return KEY.test(key) && nowMs - WINDOW_MS <= epoch && epoch <= nowMs + SKEW_MS;
};

const elapsed = (anchor: string, end: string) => Math.max(0, Date.parse(end) - Date.parse(anchor));

/** Fold journal events into current records. Pure: never mutates disk. */
export function foldWebjobs(root: string, options: FoldOptions): ProjectionSnapshot {
  const records = new Map<string, ExternalJobRecord>(), tombstones = new Map<string, TombstoneRecord>();
  const { text, unsafe } = readJournal(root), events = parseJournal(text);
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
        ...(event.event === "enqueue" && event.slot !== undefined ? { slot: event.slot } : {}),
        ...(event.event === "enqueue" && event.account !== undefined ? { account: event.account } : {}),
        model: event.model, label: event.label, proc: event.proc, lastSeq: 0, enqueuedAt: event.at,
        state: mesh ? "running" : "queued", ...(mesh ? { startedAt: event.at } : {}), lastSeenAt: event.at, durationMs: 0 });
      continue;
    }
    if (!record || !isActive(record.state)) continue;
    if (event.event === "start") Object.assign(record, { state: "running", startedAt: event.at, lastSeenAt: event.at, proc: event.proc });
    else if (event.event === "heartbeat") Object.assign(record, { lastSeq: event.seq, lastSeenAt: event.at });
    else if (event.event === "stale") Object.assign(record, { state: "stale", staleReason: event.reason, effectiveEndAt: event.effectiveEndAt });
    else Object.assign(record, { state: event.outcome, outcome: event.outcome, endedAt: event.at, effectiveEndAt: event.at,
      ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
      ...(event.holdReason === undefined ? {} : { holdReason: event.holdReason }) });
  }
  for (const record of records.values()) {
    const anchor = record.startedAt ?? record.enqueuedAt, seenMs = Date.parse(record.lastSeenAt);
    if (!isActive(record.state)) { record.durationMs = elapsed(anchor, record.effectiveEndAt ?? record.lastSeenAt); continue; }
    const ceiling = record.state === "running" ? STALE_RUN_MS : STALE_QUEUE_MS;
    /* An absent `bootId` means this host cannot tell boots apart, so it claims no `reboot`. */
    const reason: StaleReason | undefined = options.bootId !== undefined && record.proc.bootId !== options.bootId ? "reboot"
      : options.isAlive?.(record.proc) === false ? "pid-dead"
      : options.nowMs - seenMs > ceiling ? "silence-timeout" : undefined;
    const endMs = reason === "reboot" ? seenMs : reason === undefined ? options.nowMs : seenMs + ceiling;
    /* A record whose clock cannot be parsed has no derivable end: report it without
       one instead of raising from a pure read (`toISOString` throws on NaN). */
    if (!Number.isFinite(endMs)) continue;
    if (reason) Object.assign(record, { state: "stale", staleReason: reason, effectiveEndAt: new Date(endMs).toISOString() });
    record.durationMs = elapsed(anchor, new Date(endMs).toISOString());
  }
  return { records, rows: [], tombstones, lines: events.length, bytes: Buffer.byteLength(text, "utf8"), watermarkMs, unsafe };
}

/** Folded records with the pane retention window and row cap applied (r2 §5.3). */
export function projectWebjobs(root: string, options: FoldOptions): ProjectionSnapshot {
  const folded = foldWebjobs(root, options), ended = (record: ExternalJobRecord) => record.effectiveEndAt ?? record.lastSeenAt;
  const all = [...folded.records.values()];
  const recent = all.filter(record => !isActive(record.state) && options.nowMs - Date.parse(ended(record)) <= PANE_RETENTION_MS)
    .sort((left, right) => Date.parse(ended(right)) - Date.parse(ended(left)));
  return { ...folded, rows: [...all.filter(record => isActive(record.state)), ...recent.slice(0, PANE_TERMINAL_ROWS)] };
}

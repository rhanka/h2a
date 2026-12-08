/**
 * Read-time reducer, derived stale sweep and replay matrix for
 * `subcontractors/webjobs.jsonl` (DELTA r2 §3.3/§5.1/§5.3, r3 §2.2/§3.3/§5.1,
 * r4 §2.2). Folding is pure: a stale state is DERIVED on every read and never
 * written back, so a pane refresh mutates nothing.
 */
import { appendLine, createJournal, mutationEvent, parseJournal, readJournal, recoverTail, registerHash, scopedKeyFor, webjobPaths } from "./webjobs-journal.js";
import { jobIdFor, keyInWindow, mapExitCode, parseWebjobEvent, serializeStale, serializeWebjobEvent } from "./webjobs-schema.js";
import type { ExternalJobRecord, ExternalJobState, ProcessIdentity, StaleReason, WebjobCode, WebjobMutation } from "./webjobs-schema.js";

export * from "./webjobs-schema.js";
export { appendLine, createJournal, mutationEvent, parseJournal, readJournal, recoverTail, registerHash, scopedKeyFor, webjobPaths } from "./webjobs-journal.js";
export const STALE_RUN_MS = 30 * 60_000, STALE_QUEUE_MS = 2 * 3_600_000;
export const PANE_RETENTION_MS = 30 * 60_000, PANE_TERMINAL_ROWS = 8;

export interface WebjobResult { code: WebjobCode; jobId?: string; state?: ExternalJobState; deduped?: boolean }
/** `isAlive` undefined means the reader cannot probe, so it claims no stale verdict; `clockMs` defaults to `nowMs`. */
export interface FoldOptions { nowMs: number; bootId: string; isAlive?: (proc: ProcessIdentity) => boolean; clockMs?: number }
export interface ProjectionSnapshot { records: ReadonlyMap<string, ExternalJobRecord>; rows: readonly ExternalJobRecord[] }

const isActive = (state: ExternalJobState) => state === "queued" || state === "running";
const elapsed = (anchor: string, end: string) => Math.max(0, Date.parse(end) - Date.parse(anchor));

/** Fold journal events into current records. Pure: never mutates disk. */
export function foldWebjobs(root: string, options: FoldOptions): ProjectionSnapshot {
  const records = new Map<string, ExternalJobRecord>();
  for (const raw of parseJournal(readJournal(root).text)) {
    const parsed = parseWebjobEvent(raw);
    if (!parsed.ok) continue;
    const event = parsed.event;
    if (event.event === "watermark") continue;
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
    else if (event.event === "stale") Object.assign(record, { state: "stale" as ExternalJobState, staleReason: event.reason, effectiveEndAt: event.effectiveEndAt });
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
    if (reason) Object.assign(record, { state: "stale" as ExternalJobState, staleReason: reason, effectiveEndAt: new Date(endMs).toISOString() });
    record.durationMs = elapsed(anchor, new Date(endMs).toISOString());
  }
  return { records, rows: [] };
}

/** Folded records with the pane retention window and row cap applied (r2 §5.3). */
export function projectWebjobs(root: string, options: FoldOptions): ProjectionSnapshot {
  const folded = foldWebjobs(root, options), ended = (record: ExternalJobRecord) => record.effectiveEndAt ?? record.lastSeenAt;
  const all = [...folded.records.values()];
  const recent = all.filter(record => !isActive(record.state) && options.nowMs - Date.parse(ended(record)) <= PANE_RETENTION_MS)
    .sort((left, right) => Date.parse(ended(right)) - Date.parse(ended(left)));
  return { ...folded, rows: [...all.filter(record => isActive(record.state)), ...recent.slice(0, PANE_TERMINAL_ROWS)] };
}

/** 0 = exact replay (deduped), 1 = legal transition, 65 = conflict. */
function transition(record: ExternalJobRecord, mutation: WebjobMutation): 0 | 1 | 65 {
  const sameProc = record.proc.pid === mutation.proc?.pid && record.proc.pidStartTime === mutation.proc.pidStartTime;
  if (mutation.kind === "end") {
    if (record.state === "stale") return 65;
    if (isActive(record.state)) return 1;
    return record.exitCode === mutation.exitCode && mapExitCode(mutation.exitCode!) === record.outcome ? 0 : 65;
  }
  /* A registration that already landed is a replay only when its metadata is identical (r1 §35). */
  if (mutation.kind === "enqueue" || mutation.kind === "init-start") {
    if (record.state !== "queued" && record.state !== "running") return 65;
    const identical = mutation.kind === "enqueue" && record.regHash === registerHash([mutation.reporterUuid, mutation.conductorUuid,
      mutation.source ?? "web-queue", mutation.queue ?? null, mutation.model, mutation.label, mutation.order ?? null,
      mutation.proc, mutation.authScope]);
    return identical ? 0 : 65;
  }
  if (record.state !== "queued" && !isActive(record.state)) return 65;
  if (mutation.kind === "heartbeat") {
    if (record.state !== "running" || !sameProc) return 65;
    return mutation.seq === record.lastSeq ? 0 : (mutation.seq! > record.lastSeq ? 1 : 65);
  }
  /* r2 §34: an identical `start` replay on a running job is a no-op, not a transition. */
  if (record.state === "running") return sameProc ? 0 : 65;
  return sameProc ? 1 : 65;
}

/** Replay matrix (r3 §2.2, r4 §2.2(1)) for one already-authorized mutation. */
export function commitWebjob(root: string, mutation: WebjobMutation, deps: FoldOptions): WebjobResult {
  const scopedKey = scopedKeyFor(mutation.reporterUuid, mutation.key), jobId = jobIdFor(scopedKey);
  const nowMs = deps.clockMs ?? deps.nowMs, at = new Date(nowMs).toISOString();
  const serialized = serializeWebjobEvent(mutationEvent(mutation, { scopedKey, jobId, at }));
  if (!serialized.ok) return { code: serialized.code };
  /* An unsafe journal is an I/O fault, not an empty one: never fold it as "no records". */
  if (readJournal(root).unsafe) return { code: 1 };
  const folded = foldWebjobs(root, { ...deps, nowMs });
  const target = folded.records.get(jobId);
  /* r4 §16 Step 1: reporter affinity is judged before state, so resolve the raw key first. */
  const owner = [...folded.records.values()].find(record => record.scopedKey.endsWith(`:${mutation.key}`));
  if (owner !== undefined && owner.reporterUuid !== mutation.reporterUuid) return { code: 77, state: owner.state };
  const registered = mutation.kind === "enqueue" || mutation.kind === "init-start";
  /* r4 §2.2(1): the key window gates only an unseen registration. */
  if (target === undefined && !(registered && keyInWindow(mutation.key, nowMs))) return { code: 65 };
  /* r3 §2.2 Step 2: an expired active job persists its absorbing `stale` before the `65`. */
  if (target !== undefined && target.state === "stale") {
    const line = serializeStale(target, target.staleReason ?? "silence-timeout", at, target.effectiveEndAt ?? at);
    if (line === undefined) return { code: 64 };
    createJournal(root, nowMs);
    recoverTail(root);
    return appendLine(root, line) === 0 ? { code: 65, state: "stale" } : { code: 1 };
  }
  const verdict = target === undefined ? 1 : transition(target, mutation);
  if (verdict === 0) { createJournal(root, nowMs); return { code: 0, jobId, state: target!.state, deduped: true }; }
  if (verdict !== 1) return { code: verdict, state: target!.state };
  createJournal(root, nowMs);
  recoverTail(root);
  const appended = appendLine(root, serialized.line);
  if (appended !== 0) return { code: appended };
  const next: ExternalJobState = mutation.kind === "end" ? mapExitCode(mutation.exitCode!)!
    : mutation.kind === "enqueue" ? "queued" : "running";
  return { code: 0, jobId, state: next, deduped: false };
}

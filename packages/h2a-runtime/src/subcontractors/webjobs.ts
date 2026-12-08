/**
 * Read-time reducer and derived stale sweep for `subcontractors/webjobs.jsonl`
 * (DELTA r2/r3/r4 §3.3, §5.1, §5.3), plus the mutation commit that applies the
 * replay matrix (§2.2) to one already-authorized verb.
 *
 * Folding is pure: stale states are DERIVED on every read and never written
 * back by the projector, so a pane refresh mutates nothing.
 */
import { readFileSync } from "node:fs";
import { appendWebjobLine, createWebjobJournal, parseJournal as parseLines, readWebjobJournal, recoverWebjobTail } from "./webjobs-journal.js";
import { jobIdFor, keyInWindow, mapExitCode, parseWebjobEvent, registrationEvent, scopedKeyFor, serializeWebjobEvent } from "./webjobs-schema.js";
import type { ExternalJobRecord, ExternalJobState, ProcessIdentity, StaleReason, WebjobCode, WebjobMutation } from "./webjobs-schema.js";

/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* The re-exports below forward `parseJournal` from the journal module; the
 * local alias keeps the reducer call sites unambiguous. */
export * from "./webjobs-schema.js";
export { appendWebjobLine, createWebjobJournal, readWebjobJournal, recoverWebjobTail, webjobPaths } from "./webjobs-journal.js";
export const STALE_RUN_MS = 30 * 60_000, STALE_QUEUE_MS = 2 * 3_600_000;
export const PANE_RETENTION_MS = 30 * 60_000, PANE_TERMINAL_ROWS = 8;
/* Echo policy (§2.4.3): a success result may name the job; a refusal echoes nothing. */
export interface WebjobResult { code: WebjobCode; jobId?: string; state?: ExternalJobState; deduped?: boolean; detail?: string }
export interface FoldOptions { nowMs: number; bootId: string;
  /** Liveness oracle; `undefined` means "the reader cannot probe" (frozen duration, no stale claim). */
  isAlive?: (proc: ProcessIdentity) => boolean;
  /** Clock behind every `at` field written by a commit; defaults to `nowMs`. */
  clockMs?: number }
export interface ProjectionSnapshot { records: ReadonlyMap<string, ExternalJobRecord>;
  rows: readonly ExternalJobRecord[]; watermarkMs: number }

/** Boot identity of the machine reading the journal, read once per process (§5.1(1)). */
let cachedBootId: string | undefined;
function currentBootId(): string {
  if (cachedBootId === undefined) {
    try { cachedBootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { cachedBootId = ""; }
  }
  return cachedBootId;
}
/** True only when the process is provably gone: missing, zombie/exiting, or a recycled pid (§5.1(1)). */
export function processIsDead(proc: ProcessIdentity, bootId: string): boolean {
  if (proc.bootId !== bootId) return true;
  /* A reader that is not this machine cannot speak for a remote pid (§5.1(1)): it
   * only sweeps a process whose boot is the one this build reads. */
  if (bootId !== currentBootId()) return false;
  let stat: string;
  try { stat = readFileSync(`/proc/${String(proc.pid)}/stat`, "utf8"); } catch { return true; }
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  /* Field 22 of /proc/<pid>/stat is the process start time (1-based), i.e. index 19 here. */
  return fields[0] === "Z" || fields[0] === "X" || fields[19] !== proc.pidStartTime;
}
const isActive = (state: ExternalJobState) => state === "queued" || state === "running";
const elapsed = (anchor: string, end: string) => Math.max(0, Date.parse(end) - Date.parse(anchor));

/** Fold the journal into current records. Pure: never mutates disk. */
export function foldWebjobs(events: readonly unknown[], options: FoldOptions): ProjectionSnapshot {
  const records = new Map<string, ExternalJobRecord>(), nowIso = new Date(options.nowMs).toISOString();
  const alive = options.isAlive === undefined ? undefined : (proc: ProcessIdentity) => options.isAlive!(proc);
  let watermarkMs = 0;
  for (const raw of events) {
    const parsed = parseWebjobEvent(raw);
    if (!parsed.ok) continue;
    const event = parsed.event, record = records.get(event.jobId);
    if (event.event === "enqueue" || event.event === "init-start") {
      if (record) continue;
      records.set(event.jobId, { jobId: event.jobId, scopedKey: event.scopedKey, regHash: event.regHash, source: event.source,
        conductorUuid: event.conductorUuid, reporterUuid: event.reporterUuid, reporterKeyId: event.reporterKeyId,
        authScope: event.authScope, ...(event.event === "enqueue" ? { queue: event.queue, order: event.order } : {}),
        ...(event.event === "init-start" && event.order !== undefined ? { order: event.order } : {}),
        model: event.model, label: event.label, proc: event.proc, lastSeq: 0, enqueuedAt: event.at,
        state: event.event === "enqueue" ? "queued" : "running",
        ...(event.event === "init-start" ? { startedAt: event.at } : {}), lastSeenAt: event.at, durationMs: 0 });
      continue;
    }
    if (!record || !isActive(record.state)) continue;
    if (event.event === "start") Object.assign(record, { state: "running", startedAt: event.at, lastSeenAt: event.at, proc: event.proc });
    else if (event.event === "heartbeat") Object.assign(record, { lastSeq: event.seq, lastSeenAt: event.at });
    else Object.assign(record, { state: event.outcome, outcome: event.outcome, endedAt: event.at, effectiveEndAt: event.at,
      ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }) });
  }
  for (const record of records.values()) {
    const anchor = record.startedAt ?? record.enqueuedAt;
    if (!isActive(record.state)) { record.durationMs = elapsed(anchor, record.effectiveEndAt ?? record.lastSeenAt); continue; }
    watermarkMs = Math.max(watermarkMs, Date.parse(record.lastSeenAt));
    const ceiling = record.state === "running" ? STALE_RUN_MS : STALE_QUEUE_MS;
    const endedBy = (atMs: number) => new Date(atMs).toISOString();
    const reason: StaleReason | undefined = record.proc.bootId !== options.bootId ? "reboot"
      : alive?.(record.proc) === false ? "pid-dead"
      : options.nowMs - Date.parse(record.lastSeenAt) > ceiling ? "silence-timeout" : undefined;
    const effectiveEndMs = reason === "reboot" ? Date.parse(record.lastSeenAt)
      : reason === undefined ? undefined : Date.parse(record.lastSeenAt) + ceiling;
    record.state = reason ? "stale" : record.state;
    if (reason) Object.assign(record, { staleReason: reason, effectiveEndAt: endedBy(effectiveEndMs!) });
    record.durationMs = elapsed(anchor, effectiveEndMs === undefined ? nowIso : endedBy(effectiveEndMs));
  }
  return { records, rows: [], watermarkMs };
}
/** Parsed events of the journal on disk; the watermark line is not an event. */
const readEvents = (root: string): unknown[] => parseLines(readWebjobJournal(root).text);
/** Disk read for the live probe: liveness is when the journal is consulted for writes. */
const readWebjobs = (root: string, options: FoldOptions): ProjectionSnapshot =>
  foldWebjobs(readEvents(root), { ...options, isAlive: proc => !processIsDead(proc, currentBootId()) });
/** Pure fold of the journal on disk: never mutates the journal, never signals a process. */
export const tailWebjobs = (root: string, options: FoldOptions): ProjectionSnapshot =>
  foldWebjobs(readEvents(root), options);
/** Derived records with the pane retention window and row cap applied (§5.3). */
export function projectWebjobs(root: string, options: FoldOptions): ProjectionSnapshot {
  const folded = tailWebjobs(root, options), ended = (record: ExternalJobRecord) => record.effectiveEndAt ?? record.lastSeenAt;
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
    /* A duplicate terminal event is the same outcome and the same exit code (§2.2(4));
     * the same exit code alone is enough, since the outcome is its pure function. */
    return record.exitCode === mutation.exitCode ? 0 : 65;
  }
  if (mutation.kind === "heartbeat") {
    if (record.state !== "running" || !sameProc) return 65;
    return mutation.seq === record.lastSeq ? 0 : (mutation.seq! > record.lastSeq ? 1 : 65);
  }
  if (mutation.kind === "start" && record.state === "queued") return sameProc ? 1 : 65;
  return mutation.kind === "start" ? 0 : 65;
}
/** Static, payload-free diagnostic for a refused transition. */
const diagnostic = (verdict: 65): string => verdict === 65 ? "conflicting replay or transition" : "rejected";
/** Replay matrix (§2.2) and transitions (§2.3) for one already-authorized mutation. */
export function commitWebjobMutation(root: string, mutation: WebjobMutation, deps: FoldOptions): WebjobResult {
  const scopedKey = scopedKeyFor(mutation.reporterUuid, mutation.key), jobId = jobIdFor(scopedKey);
  const at = new Date(deps.clockMs ?? deps.nowMs).toISOString(), report = (code: WebjobCode, extra: Omit<WebjobResult, "code"> = {}): WebjobResult =>
    ({ code, ...(code === 0 ? { jobId } : {}), ...extra });
  const event = mutation.kind === "end"
    ? { v: 1, event: "end", scopedKey, jobId, at, reporterUuid: mutation.reporterUuid, outcome: mapExitCode(mutation.exitCode!)!,
        ...(mutation.exitCode === undefined ? {} : { exitCode: mutation.exitCode }) }
    : registrationEvent(mutation, { scopedKey, jobId, at });
  const serialized = serializeWebjobEvent(event);
  if (!serialized.ok) return report(serialized.code);
  const target = readWebjobs(root, deps).records.get(jobId);
  if (process.env.WJ_DEBUG === "1") { const evs = readEvents(root); const one = [...foldWebjobs(evs, { nowMs: deps.nowMs, bootId: deps.bootId }).records.values()][0]; if (one !== undefined) console.info("DBG", evs.length, JSON.stringify(one.state), JSON.stringify(processIsDead(one.proc, deps.bootId)), JSON.stringify(one.proc)); }
  const registered = mutation.kind === "enqueue" || mutation.kind === "init-start";
  if (registered && !target && !keyInWindow(mutation.key, deps.nowMs)) return report(65, { detail: "key outside the registration window" });
  if (!registered && !target) return report(65, { detail: "unknown key" });
  const local = target !== undefined && target.reporterUuid !== mutation.reporterUuid;
  if (local) return report(77, { detail: "reporter affinity" });
  /* Outcome precedence: schema (64), unknown key (65), affinity (77), then replay/transition (§2.2). */
  const verdict = target === undefined ? 1 : transition(target, mutation);
  if (verdict === 0) { createWebjobJournal(root, deps.nowMs); return report(0, { state: target!.state, deduped: true }); }
  if (verdict !== 1) return report(verdict, { state: target!.state, detail: diagnostic(verdict) });
  createWebjobJournal(root, deps.nowMs);
  recoverWebjobTail(root);
  const appended = appendWebjobLine(root, serialized.line, deps.nowMs);
  if (appended !== 0) return report(appended);
  const next: ExternalJobState = mutation.kind === "end" ? mapExitCode(mutation.exitCode!)!
    : mutation.kind === "enqueue" ? "queued" : "running";
  return report(0, { state: next, deduped: false });
}

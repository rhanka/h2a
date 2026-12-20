/**
 * Write side of `subcontractors/webjobs.jsonl`: the replay matrix and the
 * capacity gate in front of the append (DELTA r2 §3.3, r3 §2.2/§5.2, r4 §2.2).
 * The read side lives in `webjobs-fold.ts`.
 */
import { appendLine, createJournal, readJournal, recoverTail, syncAll, withJournalLock } from "./webjobs-journal.js";
import { admitWrite, compactJournal, lineBytes, replayTombstone } from "./webjobs-compact.js";
import type { CompactDeps } from "./webjobs-compact.js";
import { foldWebjobs, keyInWindow, mutationEvent, registrationHash, scopedKeyFor } from "./webjobs-fold.js";
import type { ProjectionSnapshot, WriteOptions } from "./webjobs-fold.js";
import { assertReporterKey, isActive, isOutcome, jobIdFor, mapExitCode, recordVersion, serializeWebjobEvent } from "./webjobs-schema.js";
import type { ExternalJobOutcome, ExternalJobRecord, ExternalJobSource, ExternalJobState, StaleReason, WebjobCode,
  WebjobMutation } from "./webjobs-schema.js";

export * from "./webjobs-schema.js";
export * from "./webjobs-compact.js";
export * from "./webjobs-fold.js";
export * from "./webjobs-lanes.js";
export { appendLine, createJournal, parseJournal, readJournal, recoverTail, syncAll, webjobPaths,
  withJournalLock } from "./webjobs-journal.js";

export interface WebjobResult { code: WebjobCode; jobId?: string; state?: ExternalJobState; deduped?: boolean }

/** Rewrite the journal as watermark + snapshots + tombstones (r3 §5.2(3), inc 4). */
export const compactWebjobs = (root: string, deps: CompactDeps): 0 | 1 => compactJournal(root, deps, foldWebjobs);

/** 0 = exact replay (deduped), 1 = legal transition, 65 = conflict; `outcome` is the candidate line's own. */
function transition(record: ExternalJobRecord, mutation: WebjobMutation, outcome: ExternalJobOutcome | undefined): 0 | 1 | 65 {
  const sameProc = record.proc.pid === mutation.proc?.pid && record.proc.pidStartTime === mutation.proc.pidStartTime;
  if (mutation.kind === "end") {
    if (record.state === "stale") return 65;
    if (isActive(record.state)) return 1;
    return record.exitCode === mutation.exitCode && record.holdReason === mutation.holdReason && outcome === record.outcome ? 0 : 65;
  }
  /* A registration that already landed is a replay only when its metadata is identical (r1 §35). */
  if (mutation.kind === "enqueue" || mutation.kind === "init-start") {
    /* r4 §2.2(2) is bijective: `enqueue` is web-queue, `init-start` is llm-mesh. */
    if (record.source !== (mutation.kind === "enqueue" ? "web-queue" : "llm-mesh")) return 65;
    if (record.state !== "queued" && record.state !== "running") return 65;
    return record.regHash === registrationHash(mutation) ? 0 : 65;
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

/** Append one validated line through the creation, tail-recovery and sync barrier. */
function write(root: string, nowMs: number, line: string): 0 | 1 {
  if (createJournal(root, nowMs).code !== 0) return 1;
  if (recoverTail(root).code !== 0) return 1;
  return appendLine(root, line);
}

/**
 * The whole write transaction under `webjobs.jsonl.lock` (r3 §1.2). Every step
 * below re-reads or rewrites the journal, so none of it may run unlocked: two
 * concurrent `enqueue`s could otherwise both see `size === 0`, both write a
 * watermark, and lose an acknowledged line to a concurrent `ftruncate`.
 * `deps.keyOwner` names the key of the instance a reporter claims to be.
 */
export function commitWebjob(root: string, mutation: WebjobMutation, deps: WriteOptions): WebjobResult {
  /* The lock is taken first, outside the barrier: a lock we cannot take is a `75`. */
  if (createJournal(root, deps.nowMs).code !== 0) return { code: 1 };
  return withJournalLock(root, "held", () => commitLocked(root, mutation, deps)) ?? { code: 75 };
}

/** Replay matrix (r3 §2.2, r4 §2.2(1)) for one already-authorized mutation. */
function commitLocked(root: string, mutation: WebjobMutation, deps: WriteOptions): WebjobResult {
  const scopedKey = scopedKeyFor(mutation.reporterUuid, mutation.key), jobId = jobIdFor(scopedKey);
  /* r3 §5.2(2): `effectiveNowMs` never rewinds, so a wall-clock rollback cannot rewind `at`. */
  const wallMs = deps.clockMs ?? deps.nowMs;
  const prior = foldWebjobs(root, { ...deps, nowMs: wallMs }), known = prior.records.get(jobId);
  const nowMs = Math.max(wallMs, prior.watermarkMs), at = new Date(nowMs).toISOString();
  /* Review #1201: the line version comes from the folded record (or its tombstone), never from the mutation alone. */
  const candidate = mutationEvent(mutation, { scopedKey, jobId, at }, known ? recordVersion(known) : prior.tombstones.get(jobId)?.v);
  const outcome = (candidate as { outcome?: ExternalJobOutcome }).outcome;
  /* P0: a registration may only report as the instance its own key belongs to. */
  if (!assertReporterKey(candidate, agentUuid => deps.keyOwner?.(agentUuid))) return { code: 64 };
  const serialized = serializeWebjobEvent(candidate);
  if (!serialized.ok) return { code: serialized.code };
  /* An unsafe journal is an I/O fault, not an empty one: never fold it as "no records". */
  if (readJournal(root).unsafe) return { code: 1 };
  const folded = foldWebjobs(root, { ...deps, nowMs });
  /* r3 §5.2(1): inline compaction first, then `75` if non-reserved capacity is still gone. */
  const capacity = admitWrite(root, folded, mutation.kind, lineBytes(serialized.line), { nowMs, bootId: deps.bootId }, foldWebjobs);
  /* r4 §3.1(2): the compaction `rename` is only durable once the barrier has run. */
  if (capacity === 75) return { code: syncAll(root) === 0 ? 75 : 1 };
  if (capacity !== 0) return { code: capacity };
  const target = folded.records.get(jobId);
  /* r4 §16 Step 1: reporter affinity is judged before state, so resolve the raw key first. */
  const owner = [...folded.records.values()].find(record => record.scopedKey.endsWith(`:${mutation.key}`));
  if (owner !== undefined && owner.reporterUuid !== mutation.reporterUuid) return { code: 77, state: owner.state };
  /* r4 §2.2(1): a retained tombstone resolves an existing key and replays it (inc 4). */
  const stone = target === undefined ? folded.tombstones.get(jobId) : undefined;
  if (stone !== undefined) return replayTombstone(stone, { ...mutation, outcome }, jobId);
  const registered = mutation.kind === "enqueue" || mutation.kind === "init-start";
  /* r4 §2.2(1): the key window gates only an unseen registration. */
  if (target === undefined && !(registered && keyInWindow(mutation.key, nowMs))) return { code: 65 };
  /* r3 §2.2 Step 2: an expired active job persists its absorbing `stale` before the `65`. */
  if (target !== undefined && target.state === "stale") {
    const line = serializeStale(target, target.staleReason ?? "silence-timeout", at, target.effectiveEndAt ?? at);
    if (line === undefined) return { code: 64 };
    return write(root, nowMs, line) === 0 ? { code: 65, state: "stale" } : { code: 1 };
  }
  const verdict = target === undefined ? 1 : transition(target, mutation, outcome);
  if (verdict === 0) { createJournal(root, nowMs); return { code: 0, jobId, state: target!.state, deduped: true }; }
  if (verdict !== 1) return { code: verdict, state: target!.state };
  const appended = write(root, nowMs, serialized.line);
  if (appended !== 0) return { code: appended };
  const next: ExternalJobState = mutation.kind === "end" ? outcome! : mutation.kind === "enqueue" ? "queued" : "running";
  return { code: 0, jobId, state: next, deduped: false };
}

export type { ProjectionSnapshot };

export function validateEndFlags(input: { source: ExternalJobSource; exitCode?: number; outcome?: unknown }): 0 | 64 {
  const mapped = input.exitCode === undefined ? undefined : mapExitCode(input.exitCode);
  if (input.exitCode !== undefined && mapped === undefined) return 64;
  if (input.outcome !== undefined && !isOutcome(input.outcome)) return 64;
  if (mapped !== undefined && input.outcome !== undefined && mapped !== input.outcome) return 64;
  if (input.source === "web-queue") return mapped === undefined ? 64 : 0;
  return mapped === undefined && input.outcome === undefined ? 64 : 0;
}

/** Serialize the absorbing `stale` line the writer persists before returning `65` (r3 §2.2 Step 2). */
export function serializeStale(record: { scopedKey: string; jobId: string }, reason: StaleReason, at: string, effectiveEndAt: string): string | undefined {
  const serialized = serializeWebjobEvent({ v: 1, event: "stale", scopedKey: record.scopedKey, jobId: record.jobId, at, effectiveEndAt, reason });
  return serialized.ok ? serialized.line : undefined;
}

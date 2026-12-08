/**
 * Journal capacity, atomic compaction and replay tombstones for
 * `subcontractors/webjobs.jsonl` (DELTA r3 §5.2, r2 §5.2, r4 §6).
 *
 * Compaction keeps every live `ExternalJobRecord` as one line, retains a
 * `tombstone` per compacted job until its replay window closes, and re-emits the
 * durable `watermark` as line 1. The swap is `0600` + `fdatasync` + `rename`.
 */
import { constants, closeSync, fdatasyncSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

import { webjobPaths } from "./webjobs-journal.js";
import { keyEpochMs, mapExitCode, watermarkEvent } from "./webjobs-schema.js";
import type { ExternalJobRecord, ExternalJobSource } from "./webjobs-schema.js";

export const MAX_JOURNAL_RECORDS = 8_192, SOFT_JOURNAL_RECORDS = 6_144, MAX_ACTIVE_JOBS = 256;
export const MAX_JOURNAL_BYTES = 12 * 1_048_576, PER_JOB_TERMINAL_RESERVE_BYTES = 512;
export const TOMBSTONE_MS = 24 * 3_600_000 + 5 * 60_000;
const SOFT_BYTES = 9 * 1_048_576;

export interface Tombstone {
  v: 1; event: "tombstone"; scopedKey: string; jobId: string; source: ExternalJobSource;
  reporterUuid: string; authScope: string; regHash: string; lastSeq: number;
  state: ExternalJobRecord["state"]; outcome?: string; exitCode?: number; expiresAt: string;
}
const isActive = (record: ExternalJobRecord) => record.state === "queued" || record.state === "running";
export const lineBytes = (value: unknown) => Buffer.byteLength(`${JSON.stringify(value)}\n`, "utf8");

/** Compacted projection of one record; timestamps are already resolved by the fold. */
export const snapshotOf = (record: ExternalJobRecord) => ({ v: 1, event: "snapshot", record });
/** A compacted job survives as one tombstone until `max(keyEpochMs, terminal) + 24h + 5m`. */
export const tombstoneOf = (record: ExternalJobRecord, expiresAt: string): Tombstone => ({
  v: 1, event: "tombstone", scopedKey: record.scopedKey, jobId: record.jobId, source: record.source,
  reporterUuid: record.reporterUuid, authScope: record.authScope, regHash: record.regHash, lastSeq: record.lastSeq,
  state: record.state, ...(record.outcome === undefined ? {} : { outcome: record.outcome }),
  ...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }), expiresAt,
});

export interface CapacityInput { records: number; bytes: number; active: number; lineBytes: number; terminal: boolean }
export type CapacityVerdict = "ok" | "compact" | 75;

/**
 * r3 §5.2(1): active jobs hold a `(1 record, 512 B)` reserve that registrations,
 * `start` and `heartbeat` may not consume. Terminal events spend their own job's
 * reserve, so they are never refused here.
 */
export function admit(input: CapacityInput): CapacityVerdict {
  if (input.terminal) return "ok";
  /* A registration makes one more active job, so the ceiling counts the incoming one. */
  if (input.active + 1 > MAX_ACTIVE_JOBS) return 75;
  const records = input.records + 1, bytes = input.bytes + input.lineBytes;
  const reservedRecords = records + input.active, reservedBytes = bytes + input.active * PER_JOB_TERMINAL_RESERVE_BYTES;
  if (reservedRecords <= MAX_JOURNAL_RECORDS && reservedBytes <= MAX_JOURNAL_BYTES) return "ok";
  /* Non-reserved capacity is gone: inline compaction runs once, then `75` decides. */
  return "compact";
}

/** True when the journal has crossed a soft watermark and compaction is due. */
export const needsCompaction = (records: number, bytes: number): boolean =>
  records > SOFT_JOURNAL_RECORDS || bytes > SOFT_BYTES;

export interface CompactDeps { nowMs: number; bootId: string; force?: boolean }

/**
 * Rewrite the journal as `watermark`, one `snapshot` per live record and one
 * `tombstone` per compacted job, then atomically swap it in. Returns `0` on a
 * completed swap, `1` on any I/O fault.
 */
export function writeCompacted(root: string, lines: readonly string[], nowMs: number): 0 | 1 {
  const paths = webjobPaths(root), tmp = join(paths.dir, `webjobs.jsonl.tmp.${process.pid}`);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    const body = Buffer.from([JSON.stringify(watermarkEvent(nowMs)), ...lines].join("\n") + "\n", "utf8");
    writeSync(fd, body, 0, body.byteLength, 0);
    fdatasyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, paths.journal);
    const dir = openSync(paths.dir, constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(dir); } finally { closeSync(dir); }
    return 0;
  } catch {
    if (fd !== undefined) closeSync(fd);
    try { rmSync(tmp, { force: true }); } catch { /* already gone */ }
    return 1;
  }
}


/** The reducer supplies the fold, so compaction never imports it back (no cycle). */
export interface FoldView {
  records: ReadonlyMap<string, ExternalJobRecord>;
  tombstones: ReadonlyMap<string, Tombstone>;
  lines: number; bytes: number;
}
export type FoldFn = (root: string, options: { nowMs: number; bootId: string }) => FoldView;

/** Rewrite the journal as watermark + snapshots + tombstones (r3 §5.2(3), inc 4). */
export function compactJournal(root: string, deps: CompactDeps, fold: FoldFn): 0 | 1 {
  const view = fold(root, { nowMs: deps.nowMs, bootId: deps.bootId });
  if (!deps.force && !needsCompaction(view.lines, view.bytes)) return 0;
  const lines: unknown[] = [...view.records.values()].map(snapshotOf);
  for (const record of view.records.values()) {
    /* A live job is carried by its snapshot; only a finished one retires to a tombstone. */
    if (isActive(record)) continue;
    const keyMs = keyEpochMs(record.scopedKey.slice(37)), endMs = Date.parse(record.effectiveEndAt ?? record.lastSeenAt);
    lines.push(tombstoneOf(record, new Date(Math.max(keyMs, endMs) + TOMBSTONE_MS).toISOString()));
  }
  /* An unexpired tombstone from an earlier pass survives this one (replay stays lossless). */
  for (const [jobId, stone] of view.tombstones) {
    if (deps.nowMs <= Date.parse(stone.expiresAt) && !view.records.has(jobId)) lines.push({ ...stone, jobId });
  }
  return writeCompacted(root, lines.map(line => JSON.stringify(line)), deps.nowMs);
}

/**
 * r3 §5.2(1) admission: terminal events spend their own job's reserve, every
 * other write compacts inline first and is then refused with `75`.
 */
export function admitWrite(root: string, view: FoldView, kind: string, size: number, deps: CompactDeps, fold: FoldFn): 0 | 1 | 75 {
  const active = (candidate: FoldView) => [...candidate.records.values()].filter(record => isActive(record)).length;
  const input = { records: view.lines, bytes: view.bytes, active: active(view), lineBytes: size, terminal: kind === "end" };
  if (admit(input) === "ok") return 0;
  if (compactJournal(root, { ...deps, force: true }, fold) !== 0) return 1;
  const after = fold(root, { nowMs: deps.nowMs, bootId: deps.bootId });
  return admit({ ...input, records: after.lines, bytes: after.bytes, active: active(after) }) === "ok" ? 0 : 75;
}

/**
 * r4 §2.2(1) Step 3 on a compacted job: only an identical `end` replays, and only
 * for the reporter that owns the tombstone. Everything else is a `65` conflict.
 */
export function replayTombstone(stone: Tombstone, mutation: { reporterUuid: string; kind: string; exitCode?: number }, jobId: string): { code: 0 | 65; jobId: string; state: ExternalJobRecord["state"]; deduped?: boolean } {
  const mapped = mutation.exitCode === undefined ? undefined : mapExitCode(mutation.exitCode);
  const replay = stone.reporterUuid === mutation.reporterUuid && mutation.kind === "end" &&
    stone.exitCode === mutation.exitCode && mapped === stone.outcome;
  return replay ? { code: 0, jobId, state: stone.state, deduped: true } : { code: 65, jobId, state: stone.state };
}

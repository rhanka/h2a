/**
 * Linux `/proc` identity reader and the background expiry sweep (QA-4 inc 7,
 * r2 §5.1, r3 §3.3).
 *
 * The tuple `(bootId, pid, pidStartTime)` is what makes a liveness probe mean
 * anything: a pid alone is recycled, a start time alone is per-boot. A job is
 * dead when its pid is gone, ZOMBIE, or belongs to an earlier boot.
 *
 * The sweep only ever APPENDS an absorbing `stale`, through the same locked
 * journal path every mutation uses, and writes nothing when nothing expired —
 * a pane refresh must never mutate disk (r2 §5.1.3).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { appendLine, createJournal, parseJournal, readJournal, recoverTail, withJournalLock } from "./webjobs-journal.js";
import { foldWebjobs } from "./webjobs-fold.js";
import { isActive, serializeWebjobEvent } from "./webjobs-schema.js";
import type { ExternalJobRecord, ProcessIdentity, StaleReason, WebjobCode } from "./webjobs-schema.js";

/** r2 §5.1.2: a job may never run longer than four monotonic hours. */
export const MAX_JOB_LIFETIME_MS = 4 * 3_600_000;

/** An identity plus the liveness verdict the same `/proc` read already carries. */
export interface LiveProcess extends ProcessIdentity { alive: boolean }

/** The kernel boot id (the ruling's path); a test tree plants the same path under its own root. */
const BOOT_ID_PATH = "sys/kernel/random/boot_id";

/**
 * `/proc/<pid>/stat` field 22 is the start time. The `comm` field (2) is
 * parenthesised and may contain spaces and `)`, so field 3 onward is taken after
 * the LAST `)`. Field 3 is the state: `Z` is a reaped-but-unwaited child, which
 * is not alive even though `/proc` still lists it (r2 §5.1.1).
 */
export function readProcessIdentity(pid: number, options: { procRoot?: string } = {}): LiveProcess | undefined {
  const procRoot = options.procRoot ?? "/proc";
  try {
    const stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const startTime = rest[19], state = rest[0];
    if (startTime === undefined || !/^[0-9]{1,20}$/u.test(startTime)) return undefined;
    const bootId = readFileSync(join(procRoot, BOOT_ID_PATH), "utf8").trim();
    if (!/^[!-~]{1,64}$/u.test(bootId)) return undefined;
    return { bootId, pid, pidStartTime: startTime, alive: state !== "Z" };
  } catch { return undefined; }
}

/** The probe the fold and the sweep share: absent pid, zombie and other boot are all dead. */
export const isProcessAlive = (proc: ProcessIdentity): boolean => {
  const live = readProcessIdentity(proc.pid);
  return live !== undefined && live.alive && live.bootId === proc.bootId && live.pidStartTime === proc.pidStartTime;
};

export interface SweepOptions {
  nowMs: number;
  /** Absent means this host cannot tell boots apart, so it never claims `reboot`. */
  bootId: string | undefined;
  isAlive?: (proc: ProcessIdentity) => boolean;
  /** Test seam: the lock primitive, so a contended lock is observable as `75`. */
  withLock?: <T>(root: string, grantsLockHeld: "held" | "sweep", critical: () => T) => T | undefined;
}
export interface SweepResult { code: WebjobCode; stale: number }

/** Why an expired job is stale, in the order r2 §5.1 judges them. */
function expiryReason(record: ExternalJobRecord, options: SweepOptions, alive: (proc: ProcessIdentity) => boolean): StaleReason | undefined {
  if (record.proc.bootId !== options.bootId) return "reboot";
  if (!alive(record.proc)) return "pid-dead";
  if (options.nowMs - Date.parse(record.enqueuedAt) > MAX_JOB_LIFETIME_MS) return "max-lifetime";
  /* The fold DERIVED the silence deadline; the first sweep persists it, later ones skip it. */
  return record.state === "stale" ? record.staleReason ?? "silence-timeout" : undefined;
}

/**
 * Persist one absorbing `stale` per expired job, under `webjobs.jsonl.lock`
 * (r3 §3.3: at startup and every 5 s). Never throws: a lock it cannot take is `75`.
 */
export function sweepExpiredWebjobs(root: string, options: SweepOptions): SweepResult {
  const folded = foldWebjobs(root, { nowMs: options.nowMs, bootId: options.bootId,
    ...(options.isAlive === undefined ? {} : { isAlive: options.isAlive }) });
  /* An absorbing `stale` already on disk is final: re-appending it would double the line. */
  const persisted = new Set(parseJournal(readJournal(root).text)
    .flatMap(raw => ((raw as { event?: unknown }).event === "stale" ? [String((raw as { jobId?: unknown }).jobId)] : [])));
  const expired = [...folded.records.entries()]
    .filter(([jobId, record]) => !persisted.has(jobId) && (isActive(record.state) || record.state === "stale"))
    .map(([jobId, record]) => ({ jobId, record, reason: expiryReason(record, options, options.isAlive ?? isProcessAlive) }))
    .filter((entry): entry is { jobId: string; record: ExternalJobRecord; reason: StaleReason } => entry.reason !== undefined);
  if (expired.length === 0) return { code: 0, stale: 0 };
  const written = (options.withLock ?? withJournalLock)(root, "sweep", (): SweepResult => {
    if (createJournal(root, options.nowMs).code !== 0 || recoverTail(root).code !== 0) return { code: 1, stale: 0 };
    let count = 0;
    for (const { record, reason } of expired) {
      /* A reboot ended the job when it was last seen; otherwise the cap bounds the effective end. */
      const endMs = reason === "reboot" ? Date.parse(record.lastSeenAt)
        : Math.min(options.nowMs, Date.parse(record.enqueuedAt) + MAX_JOB_LIFETIME_MS);
      /* `toISOString` raises on a non-finite time, and this callback runs under the
         lock: a record it cannot stamp is an I/O fault (`1`), never a throw. */
      if (!Number.isFinite(endMs)) return { code: 1, stale: 0 };
      const line = serializeWebjobEvent({ v: 1, event: "stale", scopedKey: record.scopedKey, jobId: record.jobId,
        at: new Date(options.nowMs).toISOString(), effectiveEndAt: new Date(endMs).toISOString(), reason });
      if (!line.ok) return { code: line.code, stale: 0 };
      if (appendLine(root, line.line) !== 0) return { code: 1, stale: 0 };
      count += 1;
    }
    return { code: 0, stale: count };
  });
  return written ?? { code: 75, stale: 0 };
}

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { guardTestStateWrite } from "./test-state-guard.js";

/**
 * Lot 4 (`H-LANE-TRACK-BIND`) — the independent dispatch inventory.
 *
 * `lanes.jsonl` (`lane-journal.ts`) records the LANE's lifecycle facts, and it is
 * written at several points by several owners (create intent, store lease, close).
 * It cannot answer the question this lot exists to answer: which jobs were
 * DISPATCHED, under which isolation, against which Track baseline. So the
 * inventory is a separate, append-only file — one line per dispatched job — that
 * nothing in the lane journal can rewrite.
 *
 * The field list is the spec's exactly (`PLAN-local-validation.md:60`, h-cond spec,
 * outside this repository); it is exported as `DISPATCH_FIELDS` so tests and readers
 * bind to the inventory rather than restate it. Coverage of 100% of `worktree` and
 * `read-live` lanes is a property of the CALL SITE: every dispatch funnels through
 * `openDispatch`. A record missing any identity field, or carrying no baseline
 * commit, is refused there before the append — an anonymous dispatch is not a
 * dispatch this lot can account for. Closing an unknown or already-closed job is
 * refused for the same reason: the inventory must never invent a lifecycle.
 */

/** The two isolation modes a lane can be dispatched under. */
export const ISOLATION_MODES = ["worktree", "read-live"] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

/** The spec's ten fields, in spec order (same source: h-cond spec line 60). */
export const DISPATCH_FIELDS = [
  "jobId",
  "laneId",
  "actorId",
  "mandateId",
  "isolationMode",
  "repoRoot",
  "worktreePath",
  "baselineOid",
  "startedAt",
  "endedAt",
] as const;

export type DispatchRecord = {
  jobId: string; laneId: string; actorId: string; mandateId: string; isolationMode: IsolationMode;
  repoRoot: string; worktreePath: string; baselineOid: string; startedAt: string; endedAt: string | null;
};

const JOURNAL = "jobs-dispatch.jsonl";

const journalPath = (root: string): string => join(root, JOURNAL);

/** An identity field must be present and non-blank: an unnamed dispatch is unauditable. */
function assertField(record: Partial<DispatchRecord>, field: keyof DispatchRecord): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`dispatch record refused: ${field} is required and must be non-blank`);
  }
  return value;
}

function assertIsolationMode(value: unknown): IsolationMode {
  if (!ISOLATION_MODES.includes(value as IsolationMode)) {
    throw new Error(
      `dispatch record refused: isolationMode must be one of ${ISOLATION_MODES.join(" | ")} (got ${String(value)})`,
    );
  }
  return value as IsolationMode;
}

/**
 * Read the inventory, folding each close onto its open. An interrupted append leaves
 * the cut record first and the next complete one after it on the same line: that line
 * is re-parsed from its last `{"jobId":`, as the lane journal does. Dropping the whole
 * line instead would lose the open of a live job and make it unaddressable.
 */
export function readDispatches(root: string): DispatchRecord[] {
  let contents: string;
  try {
    contents = readFileSync(journalPath(root), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return [];
  }
  const byJob = new Map<string, DispatchRecord>();
  for (const line of contents.split("\n")) {
    if (!line) continue;
    let row: DispatchRecord | undefined;
    try {
      row = JSON.parse(line) as DispatchRecord;
    } catch {
      // Cut mid-append: the next record was written right after it. Re-parse the tail.
      const next = line.lastIndexOf('{"jobId":');
      if (next <= 0) continue;
      try {
        row = JSON.parse(line.slice(next)) as DispatchRecord;
      } catch {
        continue;
      }
    }
    if (typeof row?.jobId !== "string") continue;
    const open = byJob.get(row.jobId)?.endedAt === null && row.endedAt === null;
    byJob.set(row.jobId, open ? byJob.get(row.jobId)! : row);
  }
  return [...byJob.values()];
}
/** Append the open record of a dispatched job. Never rewrites an existing line. */
export function openDispatch(
  record: Omit<DispatchRecord, "endedAt">,
  root: string,
): DispatchRecord {
  const row: DispatchRecord = {
    jobId: assertField(record, "jobId"),
    laneId: assertField(record, "laneId"),
    actorId: assertField(record, "actorId"),
    mandateId: assertField(record, "mandateId"),
    isolationMode: assertIsolationMode(record.isolationMode),
    repoRoot: assertField(record, "repoRoot"),
    worktreePath: assertField(record, "worktreePath"),
    baselineOid: assertField(record, "baselineOid"),
    startedAt: assertField(record, "startedAt"),
    endedAt: null,
  };
  append(row, root);
  return row;
}

/**
 * Append the closing record of an open job. Refuses an unknown or already-closed
 * job. Finding the open re-parses the whole inventory (O(n) per close, O(n²) over
 * the file's life): acceptable at one line per job, and an index is the adopt
 * step's concern (increment 4), not this reader's.
 */
export function closeDispatch(
  record: Pick<DispatchRecord, "jobId" | "endedAt"> & { endedAt: string },
  root: string,
): void {
  const endedAt = assertField(record, "endedAt");
  const open = readDispatches(root).find((row) => row.jobId === record.jobId);
  if (!open) throw new Error(`dispatch close refused: unknown jobId ${record.jobId}`);
  if (open.endedAt !== null) throw new Error(`dispatch close refused: ${record.jobId} is already closed`);
  append({ ...open, endedAt }, root);
}

function append(row: DispatchRecord, root: string): void {
  const path = journalPath(root);
  guardTestStateWrite(path);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
}

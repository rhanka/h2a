/**
 * Byte-level access to `subcontractors/webjobs.jsonl` (DELTA r2 §3.1, r4 §3.1):
 * open, truncate a torn tail, append one pre-validated line and run the
 * `fsync(root) -> fdatasync(journal) -> fsync(subcontractors)` barrier.
 *
 * Every handle is opened `O_NOFOLLOW`, the journal is forced to `0600`, and a
 * sync failure surfaces as code `1` without acknowledging the mutation.
 */
import { spawnSync } from "node:child_process";
import { closeSync, constants, fchmodSync, fdatasyncSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync,
  readSync, statSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { mapExitCode, watermarkEvent } from "./webjobs-schema.js";
import type { WebjobMutation } from "./webjobs-schema.js";

/*
 * Key, hash and event builders (QA-4): they belong to the write path, not to the
 * closed validator, so they live beside the journal that appends their output.
 * `jobIdFor` stays in the schema, which needs it to check every event envelope.
 */
export const scopedKeyFor = (signerUuid: string, key: string) => `${signerUuid}:${key}`;
export const registerHash = (parts: readonly unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** Build the event one mutation appends; `start`/`heartbeat` carry no registration metadata. */
export function mutationEvent(mutation: WebjobMutation, ids: { scopedKey: string; jobId: string; at: string }): unknown {
  const proc = mutation.proc!, monoMs = Date.parse(ids.at);
  if (mutation.kind === "end") {
    return { v: 1, event: "end", scopedKey: ids.scopedKey, jobId: ids.jobId, at: ids.at, reporterUuid: mutation.reporterUuid,
      outcome: mapExitCode(mutation.exitCode!), ...(mutation.exitCode === undefined ? {} : { exitCode: mutation.exitCode }) };
  }
  if (mutation.kind === "start" || mutation.kind === "heartbeat") {
    const tail = { scopedKey: ids.scopedKey, jobId: ids.jobId, at: ids.at, monoMs, reporterUuid: mutation.reporterUuid, proc };
    return mutation.kind === "start" ? { v: 1, event: "start", ...tail } : { v: 1, event: "heartbeat", seq: mutation.seq, ...tail };
  }
  const source = mutation.source ?? "web-queue";
  const base = { v: 1, event: mutation.kind, scopedKey: ids.scopedKey, jobId: ids.jobId,
    regHash: registerHash([mutation.reporterUuid, mutation.conductorUuid, source, mutation.queue ?? null, mutation.model,
      mutation.label, mutation.order ?? null, proc, mutation.authScope]),
    source, at: ids.at, monoMs, conductorUuid: mutation.conductorUuid, reporterUuid: mutation.reporterUuid,
    reporterKeyId: mutation.reporterKeyId, authScope: mutation.authScope, model: mutation.model, label: mutation.label, proc };
  return mutation.kind === "enqueue" ? { ...base, queue: mutation.queue, order: mutation.order }
    : { ...base, ...(mutation.order === undefined ? {} : { order: mutation.order }) };
}

/** `code: 1` means a sync failed, so the caller must not acknowledge the mutation. */
export interface SyncOutcome { code: 0 | 1 }

export const webjobPaths = (root: string) => {
  const dir = join(root, "subcontractors");
  return { dir, journal: join(dir, "webjobs.jsonl"), lock: join(dir, "webjobs.jsonl.lock") };
};
/** A directory entry only becomes durable once its parent entry is synced too (r4 §3.1). */
const syncDir = (path: string): 0 | 1 => {
  let fd: number | undefined;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY); fsyncSync(fd); return 0; }
  catch { return 1; }
  finally { if (fd !== undefined) closeSync(fd); }
};
/**
 * r4 §3.1(2) barrier, in the normative order and never silent: the root entry
 * first, then the journal's own data, then the `subcontractors/` entry. An
 * unreadable directory or a failed `fsync` returns `1`, so a mutation is never
 * acknowledged on the strength of a barrier that did not run.
 */
export const syncAll = (root: string): 0 | 1 => {
  if (syncDir(root) !== 0 || syncDir(webjobPaths(root).dir) !== 0) return 1;
  try {
    const fd = openSync(webjobPaths(root).journal, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { fsyncSync(fd); } finally { closeSync(fd); }
    return 0;
  } catch { return 1; }
};

export const parseJournal = (text: string): unknown[] =>
  text.split("\n").filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as unknown]; } catch { return []; } });

/* r2 §5.2(3): a contended lock retries 5 times at 20 ms before the caller sees `75`. */
const LOCK_ATTEMPTS = 5, LOCK_BACKOFF_MS = 20;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** util-linux `flock`, resolved from a fixed absolute allow-list and never from `PATH`. */
const FLOCK_TOOLS = ["/usr/bin/flock", "/bin/flock"] as const;
/** An executable this UID cannot replace through its file or its directory. */
const flockTool = (): string | undefined => FLOCK_TOOLS.find(candidate => {
  try {
    return !(statSync(candidate).mode & 0o022) && !(statSync(dirname(candidate)).mode & 0o022) &&
      statSync(candidate).uid !== process.getuid?.();
  } catch { return false; }
});
/** `LOCK_EX|LOCK_NB` on the open lock file: the child inherits the fd as `3`. */
const flockTry = (tool: string, fd: number): boolean =>
  spawnSync(tool, ["--exclusive", "--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", fd], env: {} }).status === 0;

/**
 * r3 §1.2 lock contract: `grants.lock` -> `webjobs.jsonl.lock`, acquired in that
 * order and released in reverse. The lock is a private `0600` regular file opened
 * `O_NOFOLLOW`; contention returns `undefined` (the caller answers `75`) rather
 * than spinning, so a stuck writer can never wedge a pane.
 * `grantsLockHeld` is the writer's declaration that it already holds the outer
 * lock; acquiring the inner one without it would invert the order.
 */
export function withJournalLock<T>(root: string, grantsLockHeld: boolean, critical: () => T): T | undefined {
  if (!grantsLockHeld) throw new Error("lock_order_violation: grants.lock must be held before webjobs.jsonl.lock");
  const tool = flockTool();
  if (tool === undefined) throw new Error("webjob_lock_unqualified: no qualified util-linux flock in /usr/bin or /bin");
  mkdirSync(webjobPaths(root).dir, { recursive: true, mode: 0o700 });
  const fd = openSync(webjobPaths(root).lock, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      if (flockTry(tool, fd)) return critical();
      sleepSync(LOCK_BACKOFF_MS);
    }
    return undefined;
  } finally { closeSync(fd); }
}

/**
 * Read the journal, refusing a symlink and any mode wider than 0600. A missing
 * journal is empty; an unreadable or unsafe one raises `unsafe` so the caller
 * can report an I/O fault instead of mistaking it for "no records yet".
 */
export function readJournal(root: string): { text: string; torn: boolean; unsafe: boolean } {
  let fd: number;
  try { fd = openSync(webjobPaths(root).journal, constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) {
    return { text: "", torn: false, unsafe: (error as NodeJS.ErrnoException).code !== "ENOENT" };
  }
  try {
    const { size, mode } = fstatSync(fd);
    if ((mode & 0o777) !== 0o600) return { text: "", torn: false, unsafe: true };
    const buffer = Buffer.alloc(size);
    let read = 0, next = 0;
    while (read < size && (next = readSync(fd, buffer, read, size - read, read)) > 0) read += next;
    const text = buffer.subarray(0, read).toString("utf8");
    return { text, torn: text.length > 0 && !text.endsWith("\n"), unsafe: false };
  } finally { closeSync(fd); }
}

/** Create the journal (0600) with its line-1 watermark when absent or empty (r4 §3.1(1)). */
export function createJournal(root: string, nowMs: number): SyncOutcome & { created: boolean } {
  let fd: number;
  try {
    mkdirSync(webjobPaths(root).dir, { recursive: true, mode: 0o700 });
    fd = openSync(webjobPaths(root).journal, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  } catch { return { created: false, code: 1 }; }
  try {
    fchmodSync(fd, 0o600);
    const created = fstatSync(fd).size === 0;
    if (created) writeSync(fd, `${JSON.stringify(watermarkEvent(nowMs))}\n`);
    try { fdatasyncSync(fd); } catch { return { created, code: 1 }; }
    return { created, code: syncAll(root) };
  } finally { closeSync(fd); }
}

/** Truncate an incomplete tail back to the last complete valid line (r2 §3.1(2)). */
export function recoverTail(root: string): SyncOutcome & { recovered: boolean } {
  const { text, torn } = readJournal(root);
  if (!torn) return { recovered: false, code: 0 };
  const complete = text.split("\n").filter(Boolean).slice(0, -1);
  const body = complete.length === 0 ? "" : `${complete.join("\n")}\n`;
  const fd = openSync(webjobPaths(root).journal, constants.O_WRONLY | constants.O_NOFOLLOW);
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, Buffer.from(body, "utf8"), 0, Buffer.byteLength(body, "utf8"), 0);
    try { fdatasyncSync(fd); } catch { return { recovered: true, code: 1 }; }
  } finally { closeSync(fd); }
  return { recovered: true, code: syncAll(root) };
}

/** Append one pre-validated line, then run the durability barrier. */
export function appendLine(root: string, line: string): 0 | 1 {
  try {
    const fd = openSync(webjobPaths(root).journal, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, `${line}\n`); fdatasyncSync(fd); } finally { closeSync(fd); }
    return syncAll(root);
  } catch { return 1; }
}

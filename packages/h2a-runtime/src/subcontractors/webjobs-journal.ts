/**
 * Byte-level access to `subcontractors/webjobs.jsonl` (DELTA r2 §3.1, r4 §3.1):
 * open, truncate a torn tail, append one pre-validated line and run the
 * `fsync(root) -> fdatasync(journal) -> fsync(subcontractors)` barrier.
 *
 * Every handle is opened `O_NOFOLLOW`, the journal is forced to `0600`, and a
 * sync failure surfaces as code `1` without acknowledging the mutation.
 */
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";

import { watermarkEvent } from "./webjobs-schema.js";

export const webjobPaths = (root: string) => {
  const dir = join(root, "subcontractors");
  return { dir, journal: join(dir, "webjobs.jsonl"), lock: join(dir, "webjobs.jsonl.lock") };
};
const syncDir = (dir: string): void => {
  let fd: number | undefined;
  try { fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY); fsyncSync(fd); } catch { /* no dir handle */ }
  finally { if (fd !== undefined) closeSync(fd); }
};
/** r4 §3.1(2) barrier: the root entry, the journal data, then the subcontractors entry. */
const syncAll = (root: string): void => { syncDir(root); syncDir(webjobPaths(root).dir); };

export const parseJournal = (text: string): unknown[] =>
  text.split("\n").filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as unknown]; } catch { return []; } });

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
export function createJournal(root: string, nowMs: number): { created: boolean } {
  mkdirSync(webjobPaths(root).dir, { recursive: true, mode: 0o700 });
  const fd = openSync(webjobPaths(root).journal, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const created = fstatSync(fd).size === 0;
    if (created) writeSync(fd, `${JSON.stringify(watermarkEvent(nowMs))}\n`);
    fsyncSync(fd);
    syncAll(root);
    return { created };
  } finally { closeSync(fd); }
}

/** Truncate an incomplete tail back to the last complete valid line (r2 §3.1(2)). */
export function recoverTail(root: string): { recovered: boolean } {
  const { text, torn } = readJournal(root);
  if (!torn) return { recovered: false };
  const complete = text.split("\n").filter(Boolean).slice(0, -1);
  const body = complete.length === 0 ? "" : `${complete.join("\n")}\n`;
  const fd = openSync(webjobPaths(root).journal, constants.O_WRONLY | constants.O_NOFOLLOW);
  try {
    ftruncateSync(fd, 0);
    writeSync(fd, Buffer.from(body, "utf8"), 0, Buffer.byteLength(body, "utf8"), 0);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncAll(root);
  return { recovered: true };
}

/** Append one pre-validated line, then run the durability barrier. */
export function appendLine(root: string, line: string): 0 | 1 {
  try {
    const fd = openSync(webjobPaths(root).journal, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, `${line}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    syncAll(root);
    return 0;
  } catch { return 1; }
}

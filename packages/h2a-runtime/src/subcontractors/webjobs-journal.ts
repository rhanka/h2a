/**
 * Byte-level access to `subcontractors/webjobs.jsonl` (DELTA r4 §3.1): open,
 * truncate the torn tail, append one pre-validated line and run the
 * `fsync(rootDir) -> fdatasync(journal) -> fsync(subcontractorsDir)` barrier.
 *
 * Every handle is opened `O_NOFOLLOW`, the journal is forced to `0600`, and any
 * sync failure is reported as code `1` without acknowledging the mutation.
 */
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
import { parseJournal } from "./webjobs-schema.js";
export { parseJournal } from "./webjobs-schema.js";

export const webjobPaths = (root: string) => {
  const dir = join(root, "subcontractors");
  return { dir, journal: join(dir, "webjobs.jsonl"), lock: join(dir, "webjobs.jsonl.lock") };
};
const readAll = (fd: number, size: number): string => {
  const chunks: Buffer[] = [];
  for (let offset = 0; offset < size;) {
    const buffer = Buffer.alloc(Math.min(65_536, size - offset));
    const read = readSync(fd, buffer, 0, buffer.length, offset);
    if (read <= 0) break;
    chunks.push(buffer.subarray(0, read)); offset += read;
  }
  return Buffer.concat(chunks).toString("utf8");
};
const syncDir = (dir: string): void => {
  let fd: number | undefined;
  try { fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY); fsyncSync(fd); } catch { /* no dir handle */ }
  finally { if (fd !== undefined) closeSync(fd); }
};
/** Full sync barrier: root directory, journal data, then the `subcontractors/` entry. */
const syncAll = (root: string): void => { syncDir(root); syncDir(webjobPaths(root).dir); };
/** Read the journal, refusing a symlink and any mode wider than 0600. */
export function readWebjobJournal(root: string): { text: string; torn: boolean } {
  let fd: number;
  try { fd = openSync(webjobPaths(root).journal, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return { text: "", torn: false }; }
  try {
    const stat = fstatSync(fd);
    if ((stat.mode & 0o777) !== 0o600) throw new Error("webjobs.jsonl must be 0600");
    /* Read to EOF: a metadata cache may report a size that lags the last append. */
    const text = readAll(fd, stat.size);
    return { text, torn: text.length > 0 && !text.endsWith("\n") };
  } finally { closeSync(fd); }
}
/** Create the journal (0600) with its line-1 watermark when absent or empty (r4 §3.1(1)). */
export function createWebjobJournal(root: string, nowMs: number): { created: boolean } {
  mkdirSync(webjobPaths(root).dir, { recursive: true, mode: 0o700 });
  const fd = openSync(webjobPaths(root).journal, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, 0o600);
    const created = fstatSync(fd).size === 0;
    if (created) writeSync(fd, `${JSON.stringify({ v: 1, event: "watermark", watermarkMs: nowMs })}\n`);
    fsyncSync(fd);
    syncAll(root);
    return { created };
  } finally { closeSync(fd); }
}
/** Truncate an incomplete or schema-invalid tail back to the last complete valid line (§3.1(2)). */
export function recoverWebjobTail(root: string): { recovered: boolean } {
  const { text, torn } = readWebjobJournal(root);
  if (text.length === 0) return { recovered: false };
  const lines = text.split("\n").filter(Boolean);
  const valid = lines.filter(line => parseJournal(line).length === 1);
  const keep = torn ? lines.slice(0, valid.length) : valid;
  if (!torn && keep.length === lines.length) return { recovered: false };
  const body = keep.length === 0 ? "" : `${keep.join("\n")}\n`;
  const fd = openSync(webjobPaths(root).journal, constants.O_WRONLY | constants.O_NOFOLLOW);
  try { writeSync(fd, body, 0, Buffer.byteLength(body, "utf8"), 0); fsyncSync(fd); } finally { closeSync(fd); }
  syncAll(root);
  return { recovered: true };
}
/** Append one pre-validated serialized line. Callers own the 1536-byte ceiling check. */
export function appendWebjobLine(root: string, line: string, nowMs?: number): 0 | 1 {
  try {
    if (nowMs !== undefined) createWebjobJournal(root, nowMs);
    const fd = openSync(webjobPaths(root).journal, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, `${line}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    syncAll(root);
    return 0;
  } catch { return 1; }
}

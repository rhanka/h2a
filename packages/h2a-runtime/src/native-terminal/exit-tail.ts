import { randomUUID } from "node:crypto";
import { linkSync, renameSync, rmSync, writeFileSync } from "node:fs";

const EXIT_TAIL_MAX_BYTES = 64 * 1024;

/** Publish private output atomically. A readiness fallback must preserve a host capture. */
export function writeNativeExitTail(path: string, text: string, fallback = false): boolean {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const bytes = Buffer.from(`${text}\n`);
    let start = Math.max(0, bytes.length - EXIT_TAIL_MAX_BYTES);
    // Advance past any UTF-8 continuation bytes at the cut.
    while ((bytes[start]! & 0xc0) === 0x80) start++;
    writeFileSync(temporary, bytes.subarray(start), { mode: 0o600, flag: "wx" });
    if (fallback) linkSync(temporary, path);
    else renameSync(temporary, path);
    return true;
  } catch (error) {
    return fallback && (error as NodeJS.ErrnoException).code === "EEXIST";
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* Best effort. */ }
  }
}

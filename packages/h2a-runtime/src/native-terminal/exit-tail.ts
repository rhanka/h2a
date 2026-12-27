import { randomUUID } from "node:crypto";
import { linkSync, renameSync, rmSync, writeFileSync } from "node:fs";

/** Publish private output atomically. A readiness fallback must preserve a host capture. */
export function writeNativeExitTail(path: string, text: string, fallback = false): boolean {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${text}\n`, { mode: 0o600, flag: "wx" });
    if (fallback) linkSync(temporary, path);
    else renameSync(temporary, path);
    return true;
  } catch (error) {
    return fallback && (error as NodeJS.ErrnoException).code === "EEXIST";
  } finally {
    try { rmSync(temporary, { force: true }); } catch { /* Best effort. */ }
  }
}

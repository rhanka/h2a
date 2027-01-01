/**
 * The first real limit tail of a CLI, saved on the station: Vibe and Muse limit lines are unverified, and
 * the sample that closes the gap is the first one a station actually sees.
 *
 * Staging area of `@sentropic/pane-core/node` (fleet). Free of h2a: the host supplies a private directory.
 * The tail is a real screen and may quote a conversation: it stays on the station, mode 0600.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Saves the tail once per CLI, never replacing the first sample. Returns the path when this call saved it. */
export function saveFirstLimitTail(dir: string, cli: string, tail: string): string | undefined {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(cli) || tail === "") return undefined;
  const path = join(dir, `${cli}-limit-tail.txt`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { writeFileSync(path, `${tail}\n`, { mode: 0o600, flag: "wx" }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return undefined;
    throw error;
  }
  return path;
}

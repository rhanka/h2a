/** Station side of `AccountPort`. Staging area of `@sentropic/pane-core/node` (fleet), free of h2a: the host supplies the paths. */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { AccountStateV1 } from "../account.js";
import { accountRows, type AccountPort, type AccountRowOptions } from "../account-port.js";
import { recordAccountObservations } from "./account-store.js";

/** The last `maxBytes` of a file and its modification time: a refresh reads evidence without loading a long conversation. */
export function readEvidenceTail(path: string, maxBytes = 262_144): { text: string; modifiedAt: number } {
  const file = openSync(path, "r");
  try {
    const { size, mtimeMs } = fstatSync(file);
    const buffer = Buffer.alloc(Math.min(size, maxBytes));
    readSync(file, buffer, 0, buffer.length, size - buffer.length);
    return { text: buffer.toString("utf8"), modifiedAt: mtimeMs };
  } finally { closeSync(file); }
}

/** One refresh: observe through the port, keep the observations in `account-state.json`, return the rows the fleet status carries. */
export function refreshAccountRows(port: AccountPort, statePath: string, now: number, options: AccountRowOptions = {}): AccountStateV1[] {
  return accountRows(recordAccountObservations(statePath, port.observe(now)), now, options);
}

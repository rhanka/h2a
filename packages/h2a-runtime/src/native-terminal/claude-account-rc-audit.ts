/** Lot 4 durable pre-action audit for RC terminal actions (RULING R4, #768).
 * One 0600 JSONL record per decision, appended and fsynced BEFORE the action
 * it authorizes: no durable record, no terminal action. Narrow content — who,
 * which action, the exact R5 tuple, when, the decision — never credentials,
 * tokens or terminal contents (R4). Helper semantics mirror
 * `packages/h2a/src/runtime/identity/durable.ts`, not importable here
 * (`@sentropic/h2a` depends on this package).
 */
import { closeSync, constants as fsConstants, existsSync, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";

import type { ClaudeRcOptInTuple } from "./claude-account-rc-observe.js";

export const CLAUDE_RC_PRE_ACTION_AUDIT_SCHEMA = "h2a.claude-rc-pre-action-audit.v1" as const;

export type ClaudeRcPreActionAuditRecord = Readonly<{
  schema: typeof CLAUDE_RC_PRE_ACTION_AUDIT_SCHEMA;
  actor: string;
  action: string;
  decision: "allowed";
  decidedAt: string;
  optIn: ClaudeRcOptInTuple;
}>;

export type ClaudeRcPreActionAuditSink = (record: ClaudeRcPreActionAuditRecord) => void | Promise<void>;

/** PIPE_BUF: one O_APPEND write of at most this many bytes stays atomic. */
const AUDIT_LINE_BOUND = 4096;
const auditFailure = (what: string) => Object.assign(new Error(`claude rc pre-action audit ${what}`), { code: "EIO" });
function syncDirectory(dir: string): void {
  if (process.platform === "win32") return; // cannot open a directory for fsync
  const fd = openSync(dir, fsConstants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
/** A created directory needs its PARENT entry durable too (finding 2). */
function ensureDurableDirectory(dir: string): void {
  if (existsSync(dir)) return;
  const parent = dirname(dir);
  if (parent !== dir) ensureDurableDirectory(parent);
  mkdirSync(dir, { mode: 0o700 });
  syncDirectory(parent);
}
/** One write of a bounded line, or a throw (review finding 1): `writeSync` may
 * land FEWER bytes than asked without throwing, and a second O_APPEND write can
 * glue the tail onto another record — so the fragment is terminated. */
function appendLine(fd: number, line: string): void {
  const data = Buffer.from(line), written = writeSync(fd, data, 0, data.length);
  if (written === data.length) return;
  writeSync(fd, Buffer.from("\n"));
  throw auditFailure(`short write: ${written}/${data.length} bytes`);
}

/** Append one record; return only once it and its directory entry are durable.
 * Any throw means "no record": the caller must not act. */
export function appendClaudeRcPreActionAudit(path: string, record: ClaudeRcPreActionAuditRecord): void {
  const line = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(line, "utf8") > AUDIT_LINE_BOUND) throw auditFailure("record exceeds the atomic-append bound");
  const directory = dirname(path);
  ensureDurableDirectory(directory);
  const fd = openSync(path, fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW, 0o600);
  try {
    appendLine(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  syncDirectory(directory);
}

/** Lot 4 durable pre-action audit for RC terminal actions (RULING R4, #768).
 *
 * One record per decision, appended and fsynced BEFORE the action it
 * authorizes: `runClaudeRcTerminalAction` performs zero terminal actions when
 * no record can be made durable. Layout is this repository's private-journal
 * layout (`jobs-dispatch.jsonl`, `lane-journal.ts`, `subagent-audit.jsonl`):
 * 0600, one compact JSON object per line, appended, never rewritten. The
 * barrier mirrors `appendDurable` in
 * `packages/h2a/src/runtime/identity/durable.ts` (file fsync, then parent
 * directory fsync); that helper is not importable here because
 * `@sentropic/h2a` depends on this package.
 *
 * Content is deliberately narrow — who acted, which action, the exact R5
 * `(sessionId, hostGeneration, incarnation)` tuple, when, and the decision.
 * Never credentials, tokens or terminal contents (R4).
 */
import { closeSync, constants as fsConstants, fsyncSync, mkdirSync, openSync, writeSync } from "node:fs";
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

export type ClaudeRcPreActionAuditSink = (record: ClaudeRcPreActionAuditRecord) => void;

/** Append one record and return only once the record and its directory entry
 * are durable. Any throw means "no record": the caller must not act. */
export function appendClaudeRcPreActionAudit(path: string, record: ClaudeRcPreActionAuditRecord): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = openSync(path, fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`, null, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  // Windows cannot open a directory for fsync: the file barrier is all it has.
  if (process.platform === "win32") return;
  const directoryFd = openSync(directory, fsConstants.O_RDONLY);
  try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
}

import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";

import { withWriterMutation } from "../handover/mutation.js";
import { dossierLedgerPath } from "./focus-dossier-ledger.js";

/** One row of the merged Pages `artifacts_comments_list` output (sentropic-apps #111). */
export interface PagesComment {
  readonly commentId: string; readonly threadId: string; readonly anchor: string; readonly threadReleaseId: string | null;
  readonly principal: string; readonly isOwner: boolean; readonly attribution: unknown; readonly via: string;
  readonly createdAt: string; readonly editedAt: string | null; readonly archived: boolean; readonly body: string;
}
/** Seam over the publish MCP session (C3); tests inject a fake, never a real Pages endpoint. */
export interface DossierCommentsClient {
  list(input: { artifactId: string; since?: string; limit: number }):
    Promise<{ items: PagesComment[]; nextCursor: string | null; truncated: boolean }>;
}
export interface PollerClock { now(): number; sleep(ms: number): Promise<void> }

type Ledger = { open?: boolean; closeAfter?: string; allowedResponders?: "owner" | string[]; otherComments?: number; [k: string]: unknown };
type Cursor = { since?: string; others?: Record<string, string> };

const PAGE = 100;
const MAX_PAGES = 50;
const OVERLAP_MS = 120_000;
const SAFE_ID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const running = new Set<string>();

const stateDir = (root: string, ...parts: string[]) => join(root, "dossier-return", ...parts);
export const readJson = <T>(path: string, fallback: T): T => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return fallback; } };
const activity = (c: PagesComment) => c.editedAt ?? c.createdAt;
const dedupeKey = (c: PagesComment) => `${c.commentId}@${c.editedAt ?? "orig"}`;
// The key stays the C6 dedupe key; the file name only swaps characters some filesystems refuse (":").
const entryFile = (key: string) => `${key.replace(/[^A-Za-z0-9.@_-]/g, "_")}.json`;

/** Atomic and fsynced: the entry is on disk before anything depending on it (the cursor) moves. */
export function writeDurable(path: string, value: unknown): void {
  const dir = join(path, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp.${process.pid}.${randomUUID()}`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try { writeSync(fd, `${JSON.stringify(value, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  try { const d = openSync(dir, "r"); try { fsyncSync(d); } finally { closeSync(d); } } catch { /* no dir fsync on this platform */ }
}

function allowed(ledger: Ledger, c: PagesComment): boolean {
  const who = ledger.allowedResponders ?? "owner";
  return who === "owner" ? c.isOwner === true : Array.isArray(who) && who.includes(c.principal);
}

/** Writes one allowed comment as a `pulled` entry (C6); an edit or archive supersedes the previous entry of the same
 * comment, pulled or already deposited (C6.1). */
function deposit(outbox: string, c: PagesComment, nowMs: number): void {
  const key = dedupeKey(c);
  const path = join(outbox, entryFile(key));
  if (existsSync(path)) return;
  const prefix = `${entryFile(`${c.commentId}@`).slice(0, -5)}`;
  const previous = existsSync(outbox) ? readdirSync(outbox).filter(f => f.startsWith(prefix) && f.endsWith(".json"))
    .map(f => ({ f, e: readJson<{ state?: string; comment?: PagesComment }>(join(outbox, f), {}) }))
    .filter(p => ["pulled", "deposited"].includes(p.e.state ?? "") && p.e.comment) : [];
  const older = previous.sort((a, b) => activity(a.e.comment!).localeCompare(activity(b.e.comment!))).at(-1);
  writeDurable(path, {
    v: 1, state: "pulled", pulledAt: new Date(nowMs).toISOString(), dedupeKey: key, comment: c,
    ...(older ? { supersedes: { commentId: c.commentId, editedAt: older.e.comment!.editedAt },
      notice: c.archived && !older.e.comment!.archived ? "archived" : "edited" } : {})
  });
  if (older) writeDurable(join(outbox, older.f), { ...older.e, state: "superseded", supersededAt: new Date(nowMs).toISOString() });
}

function updateLedger(root: string, artifactId: string, patch: (l: Ledger) => Ledger): void {
  withWriterMutation(root, "dossier-return", () => {
    const path = dossierLedgerPath(root, artifactId);
    const ledger = readJson<Ledger | null>(path, null);
    if (ledger) writeDurable(path, patch(ledger));
  });
}

/**
 * One poll of one artifact (C3). The cursor is persisted only after every item of the page is in
 * the outbox, so a crash in between redelivers the page (at-least-once; dedupe on the entry key).
 * Bodies of principals outside `allowedResponders` are counted, never written.
 */
export async function pollDossierOnce(root: string, artifactId: string, client: DossierCommentsClient, nowMs: number):
  Promise<{ status: "closed" | "polled"; pulled: number }> {
  if (!SAFE_ID.test(artifactId)) throw new Error("dossier_return_invalid_artifact");
  const ledger = readJson<Ledger | null>(dossierLedgerPath(root, artifactId), null);
  if (!ledger || ledger.open === false || (ledger.closeAfter && Date.parse(ledger.closeAfter) <= nowMs)) return { status: "closed", pulled: 0 };
  const cursorPath = stateDir(root, "cursor", `${artifactId}.json`);
  let pulled = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const cursor = readJson<Cursor>(cursorPath, {});
    const result = await client.list({ artifactId, ...(cursor.since ? { since: cursor.since } : {}), limit: PAGE });
    const others = { ...cursor.others };
    let newOthers = 0;
    withWriterMutation(root, "dossier-return", () => {
      for (const c of result.items) {
        if (!SAFE_ID.test(c.commentId)) continue;
        if (allowed(ledger, c)) { deposit(stateDir(root, "outbox", artifactId), c, nowMs); pulled++; continue; }
        if (!others[dedupeKey(c)]) { others[dedupeKey(c)] = activity(c); newOthers++; }
      }
      const since = result.nextCursor ?? cursor.since;
      // The cursor is opaque (Pages: base64url [1, t, c]); prune against the newest activity seen minus 2 x overlap.
      const floor = Math.max(...[...Object.values(others), ...result.items.map(activity)].map(Date.parse)) - 2 * OVERLAP_MS;
      const kept = Object.fromEntries(Object.entries(others).filter(([, at]) => Date.parse(at) >= floor));
      writeDurable(cursorPath, { ...(since ? { since } : {}), others: kept });
    });
    if (newOthers || result.truncated || ledger.authRequired) {
      updateLedger(root, artifactId, l => ({ ...l, otherComments: (l.otherComments ?? 0) + newOthers,
        ...(result.truncated ? { truncated: true } : {}), authRequired: false }));
    }
    if (result.items.length < PAGE || !result.nextCursor) break;
  }
  return { status: "polled", pulled };
}

/** Root poller loop (C3): single-flight per root, interval polling, bounded exponential backoff per artifact. */
export async function runDossierPoller(root: string, options: { client: DossierCommentsClient; clock: PollerClock;
  signal: AbortSignal; intervalMs?: number; maxBackoffMs?: number }): Promise<void> {
  if (running.has(root)) return;
  running.add(root);
  const { client, clock, signal, intervalMs = 60_000, maxBackoffMs = 960_000 } = options;
  const backoff = new Map<string, { failures: number; until: number }>();
  try {
    while (!signal.aborted) {
      const dir = stateDir(root, "ledger");
      const ids = existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(".json")).map(f => f.slice(0, -5)) : [];
      for (const id of ids) {
        const now = clock.now();
        if ((backoff.get(id)?.until ?? 0) > now) continue;
        try {
          await pollDossierOnce(root, id, client, now);
          backoff.delete(id);
        } catch (error) {
          const failures = (backoff.get(id)?.failures ?? 0) + 1;
          backoff.set(id, { failures, until: now + Math.min(intervalMs * 2 ** failures, maxBackoffMs) });
          const code = String((error as { code?: unknown })?.code ?? "");
          if (/auth|unauthori[sz]ed|forbidden|401|403/i.test(code)) updateLedger(root, id, l => ({ ...l, authRequired: true }));
        }
      }
      await clock.sleep(intervalMs);
    }
  } finally {
    running.delete(root);
  }
}

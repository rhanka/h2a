/** Lot 3 (RULING session-proxy R11-R13, §7, Refs #771): durable operation journal + lifecycle locking.
 * One operation per logical session: PREFLIGHT → PREPARED → STOPPING → RESUMING → VERIFYING → COMMITTED, or
 * FAILED with a precise reason. The per-session lock is acquired before the first transition and held by the
 * operation incarnation; the journal is rewritten atomically (0600 tmp, fsync, rename, dir fsync). A crash
 * leaves the last journaled state plus an orphaned lock: recovery reports it, explicit takeover (current
 * incarnation + revision, dead holder) re-acquires the lock — nothing is ever launched blindly. Journal and
 * locking only: no relaunch, no input to any live session. Fictitious data only in tests. */
import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { guardTestStateMove, guardTestStateWrite } from "../test-state-guard.js";
export const OPERATION_STATES = ["PREFLIGHT", "PREPARED", "STOPPING", "RESUMING", "VERIFYING", "COMMITTED", "FAILED"] as const;
export type OperationState = (typeof OPERATION_STATES)[number]; export type OperationKind = "apply" | "rollback";
export type OperationReason = "invalid_request" | "journal_corrupt" | "storage_failed" | "operation_in_progress" | "operation_not_found" | "stale_incarnation" | "stale_session_revision" | "invalid_transition" | "lock_not_held";
export type OperationHistoryEntry = Readonly<{ state: OperationState; at: number }>;
export type OperationRecord = Readonly<{ operationId: string; sessionId: string; incarnation: string; kind: OperationKind; requestId: string; state: OperationState; revision: number; createdAt: number; updatedAt: number; failureReason: string | null; history: readonly OperationHistoryEntry[] }>;
export type BeginOperationRequest = Readonly<{ sessionId: string; operationId: string; requestId: string; kind: OperationKind; incarnation: string }>;
export type BeginResult = Readonly<{ ok: true; operation: OperationRecord; lockToken: string }> | Readonly<{ ok: false; reason: OperationReason; operation: OperationRecord | null }>;
export type AdvanceOperationRequest = Readonly<{ sessionId: string; operationId: string; incarnation: string; lockToken: string; expectedRevision: number; toState: OperationState; failureReason?: string | null }>;
export type AdvanceResult = Readonly<{ ok: true; operation: OperationRecord }> | Readonly<{ ok: false; reason: OperationReason; operation: OperationRecord | null }>;
export type LoadResult = Readonly<{ ok: true; operation: OperationRecord | null }> | Readonly<{ ok: false; reason: OperationReason; operation: null }>;
export type PidAlive = (pid: number) => boolean;
export type OperationRecovery = Readonly<{ status: "none" | "journal_corrupt"; operation: null }> | Readonly<{ status: "committed" | "failed" | "in_progress"; operation: OperationRecord }> | Readonly<{ status: "recoverable"; operation: OperationRecord; staleIncarnation: boolean }>;
const FLOW: readonly OperationState[] = OPERATION_STATES.slice(0, 6), TERMINAL: readonly string[] = ["COMMITTED", "FAILED"], ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
type Journal = Map<string, OperationRecord[]>;
type LockInfo = Readonly<{ sessionId: string; operationId: string; incarnation: string; pid: number; nonce: string; acquiredAt: number }>;
type LockState = Readonly<{ kind: "absent" }> | Readonly<{ kind: "corrupt" }> | Readonly<{ kind: "present"; info: LockInfo }>;
const asRecord = (v: unknown): Readonly<Record<string, unknown>> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Readonly<Record<string, unknown>> : null);
const cleanId = (v: unknown): string | null => (typeof v === "string" && ID_RE.test(v) ? v : null); const nowOk = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const cleanFailure = (v: unknown): string | null => { const t = typeof v === "string" ? v.trim() : ""; return t.length >= 1 && t.length <= 200 && !/[\u0000-\u001f\u007f]/.test(t) ? t : null; };
const pub = (o: OperationRecord): OperationRecord => Object.freeze({ ...o, history: Object.freeze(o.history.map((h) => Object.freeze({ ...h }))) });
const latestOf = (j: Journal, sid: string): OperationRecord | null => { const l = j.get(sid); return l && l.length > 0 ? l[l.length - 1]! : null; };
const defaultPidAlive: PidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as { code?: unknown }).code === "EPERM"; } };
/** Per-session lock file beside the journal; session ids pass ID_RE before use, so no traversal. */ export function operationLockPath(journalPath: string, sessionId: string): string { return `${journalPath}.${sessionId}.lock`; }
function writeAll(fd: number, text: string): void { const bytes = Buffer.from(text);
  for (let off = 0; off < bytes.length;) { const n = writeSync(fd, bytes, off, bytes.length - off); if (n <= 0) throw new Error("journal write made no progress"); off += n; } }
function storedOp(raw: unknown, sid: string): OperationRecord | null {
  const r = asRecord(raw), oid = r ? cleanId(r.operationId) : null, inc = r ? cleanId(r.incarnation) : null, rid = r ? cleanId(r.requestId) : null;
  if (!r || !oid || !inc || !rid || r.sessionId !== sid || (r.kind !== "apply" && r.kind !== "rollback")) return null;
  if (!(OPERATION_STATES as readonly string[]).includes(r.state as string)) return null; if (typeof r.revision !== "number" || !Number.isInteger(r.revision) || r.revision < 1) return null;
  if (!nowOk(r.createdAt) || !nowOk(r.updatedAt) || !Array.isArray(r.history) || r.history.length !== r.revision) return null;
  const failure = r.state === "FAILED" ? cleanFailure(r.failureReason) : (r.failureReason === null ? null : ""); if (r.state === "FAILED" ? !failure : failure !== null) return null;
  const history: OperationHistoryEntry[] = []; for (const h of r.history) { const rec = asRecord(h); if (!rec || !(OPERATION_STATES as readonly string[]).includes(rec.state as string) || !nowOk(rec.at)) return null; history.push({ state: rec.state as OperationState, at: rec.at }); }
  if (history[history.length - 1]?.state !== r.state) return null;
  return { operationId: oid, sessionId: sid, incarnation: inc, kind: r.kind as OperationKind, requestId: rid, state: r.state as OperationState, revision: r.revision, createdAt: r.createdAt, updatedAt: r.updatedAt, failureReason: failure, history }; }
function loadJournal(path: string): Journal | null {
  let text: string; try { text = readFileSync(path, "utf8"); } catch (e) { return (e as { code?: unknown }).code === "ENOENT" ? new Map() : null; }
  let parsed: unknown; try { parsed = JSON.parse(text) as unknown; } catch { return null; }
  const root = asRecord(parsed), sessions = root ? asRecord(root.sessions) : null; if (!root || root.version !== 1 || !sessions) return null;
  const journal: Journal = new Map(); for (const key of Object.keys(sessions)) {
    const sid = cleanId(key), rawList = sessions[key]; if (!sid || !Array.isArray(rawList) || rawList.length === 0) return null;
    const ops: OperationRecord[] = [], seen = new Set<string>(); for (const raw of rawList) { const op = storedOp(raw, sid); if (!op || seen.has(op.operationId)) return null; seen.add(op.operationId); ops.push(op); }
    if (!ops.slice(0, -1).every((o) => TERMINAL.includes(o.state))) return null; journal.set(sid, ops); }
  return journal; }
function saveJournal(path: string, journal: Journal): boolean {
  const tmp = `${path}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`; try {
    guardTestStateWrite(dirname(path)); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); guardTestStateWrite(tmp);
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeAll(fd, `${JSON.stringify({ version: 1, sessions: Object.fromEntries(journal) }, null, 2)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    guardTestStateMove(tmp, path); renameSync(tmp, path);
    try { const dfd = openSync(dirname(path), "r"); try { fsyncSync(dfd); } finally { closeSync(dfd); } } catch { /* dir fsync is best effort */ }
    return true; } catch { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } return false; } }
function readLock(path: string, sid: string): LockState {
  let text: string; try { text = readFileSync(operationLockPath(path, sid), "utf8"); } catch (e) { return (e as { code?: unknown }).code === "ENOENT" ? { kind: "absent" } : { kind: "corrupt" }; }
  let parsed: unknown; try { parsed = JSON.parse(text) as unknown; } catch { return { kind: "corrupt" }; }
  const r = asRecord(parsed), oid = r ? cleanId(r.operationId) : null, inc = r ? cleanId(r.incarnation) : null;
  if (!r || r.sessionId !== sid || !oid || !inc || typeof r.pid !== "number" || !Number.isInteger(r.pid) || r.pid < 1 || typeof r.nonce !== "string" || r.nonce.length === 0 || !nowOk(r.acquiredAt)) return { kind: "corrupt" };
  return { kind: "present", info: { sessionId: sid, operationId: oid, incarnation: inc, pid: r.pid, nonce: r.nonce, acquiredAt: r.acquiredAt } }; }
function acquireLock(path: string, sid: string, oid: string, inc: string, now: number): Readonly<{ ok: true; info: LockInfo }> | Readonly<{ ok: false; reason: "operation_in_progress" | "storage_failed" }> {
  const lockPath = operationLockPath(path, sid), info: LockInfo = { sessionId: sid, operationId: oid, incarnation: inc, pid: process.pid, nonce: randomUUID(), acquiredAt: now }; let fd: number;
  try { guardTestStateWrite(dirname(path)); mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); guardTestStateWrite(lockPath); fd = openSync(lockPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
  catch (e) { return { ok: false, reason: (e as { code?: unknown }).code === "EEXIST" ? "operation_in_progress" : "storage_failed" }; }
  try { writeAll(fd, JSON.stringify(info)); fsyncSync(fd); } catch { try { closeSync(fd); } catch { /* ignore */ } try { rmSync(lockPath, { force: true }); } catch { /* ignore */ } return { ok: false, reason: "storage_failed" }; }
  closeSync(fd); return { ok: true, info }; }
function removeLock(path: string, sid: string, nonce: string, oid: string): boolean { const lock = readLock(path, sid);
  if (lock.kind !== "present" || lock.info.nonce !== nonce || lock.info.operationId !== oid) return false;
  try { guardTestStateWrite(operationLockPath(path, sid)); unlinkSync(operationLockPath(path, sid)); return true; } catch { return false; } }
/** Acquire the lifecycle lock and persist a new operation in PREFLIGHT. A committed operationId replays unchanged. */ export function beginOperation(path: string, req: BeginOperationRequest, now: number): BeginResult {
  const sid = cleanId(req?.sessionId), oid = cleanId(req?.operationId), rid = cleanId(req?.requestId), inc = cleanId(req?.incarnation);
  if (!sid || !oid || !rid || !inc || (req.kind !== "apply" && req.kind !== "rollback") || !nowOk(now)) return { ok: false, reason: "invalid_request", operation: null };
  const before = loadJournal(path); if (!before) return { ok: false, reason: "journal_corrupt", operation: null };
  const lock = acquireLock(path, sid, oid, inc, now);
  if (!lock.ok) { const cur = latestOf(before, sid); return { ok: false, reason: lock.reason, operation: cur ? pub(cur) : null }; }
  const drop = (): void => { removeLock(path, sid, lock.info.nonce, oid); }, journal = loadJournal(path);
  if (!journal) { drop(); return { ok: false, reason: "journal_corrupt", operation: null }; }
  const raced = (journal.get(sid) ?? []).find((o) => o.operationId === oid), active = latestOf(journal, sid);
  if (raced?.state === "COMMITTED") { drop(); return { ok: true, operation: pub(raced), lockToken: "" }; }
  if (raced) { drop(); return { ok: false, reason: "operation_in_progress", operation: pub(raced) }; }
  if (active && !TERMINAL.includes(active.state)) { drop(); return { ok: false, reason: "operation_in_progress", operation: pub(active) }; }
  const op: OperationRecord = { operationId: oid, sessionId: sid, incarnation: inc, kind: req.kind, requestId: rid, state: "PREFLIGHT", revision: 1, createdAt: now, updatedAt: now, failureReason: null, history: [{ state: "PREFLIGHT", at: now }] };
  const list = journal.get(sid) ?? []; list.push(op); journal.set(sid, list);
  if (!saveJournal(path, journal)) { drop(); return { ok: false, reason: "storage_failed", operation: null }; }
  return { ok: true, operation: pub(op), lockToken: lock.info.nonce }; }
/** Advance one transition as the lock holder of the operation incarnation. COMMITTED/FAILED release the lock. */ export function advanceOperation(path: string, req: AdvanceOperationRequest, now: number): AdvanceResult {
  const sid = cleanId(req?.sessionId), oid = cleanId(req?.operationId), inc = cleanId(req?.incarnation);
  const failure = req?.toState === "FAILED" ? cleanFailure(req.failureReason) : (req?.failureReason == null ? null : "");
  if (!sid || !oid || !inc || req.expectedRevision < 1 || !Number.isInteger(req.expectedRevision) || !nowOk(now) || !(OPERATION_STATES as readonly string[]).includes(req.toState)) return { ok: false, reason: "invalid_request", operation: null };
  if (req.toState === "FAILED" ? !failure : failure !== null) return { ok: false, reason: "invalid_request", operation: null };
  const journal = loadJournal(path); if (!journal) return { ok: false, reason: "journal_corrupt", operation: null };
  const list = journal.get(sid) ?? [], op = list.find((o) => o.operationId === oid);
  if (!op) return { ok: false, reason: "operation_not_found", operation: null };
  if (TERMINAL.includes(op.state)) return { ok: false, reason: "invalid_transition", operation: pub(op) };
  const lock = readLock(path, sid); if (lock.kind !== "present" || lock.info.nonce !== req.lockToken || lock.info.operationId !== oid) return { ok: false, reason: "lock_not_held", operation: pub(op) };
  if (inc !== op.incarnation) return { ok: false, reason: "stale_incarnation", operation: pub(op) };
  if (req.expectedRevision !== op.revision) return { ok: false, reason: "stale_session_revision", operation: pub(op) };
  if (req.toState !== "FAILED" && FLOW.indexOf(req.toState) !== FLOW.indexOf(op.state) + 1) return { ok: false, reason: "invalid_transition", operation: pub(op) };
  const next: OperationRecord = { ...op, state: req.toState, revision: op.revision + 1, updatedAt: now, failureReason: req.toState === "FAILED" ? failure : null, history: [...op.history, { state: req.toState, at: now }] }; list[list.indexOf(op)] = next;
  if (!saveJournal(path, journal)) return { ok: false, reason: "storage_failed", operation: pub(op) };
  if (TERMINAL.includes(req.toState)) removeLock(path, sid, req.lockToken, oid);
  return { ok: true, operation: pub(next) }; }
/** Latest journaled operation for a session (status after reconnect), or null when none exists. */ export function loadOperation(path: string, sessionId: string): LoadResult {
  const sid = cleanId(sessionId), journal = sid ? loadJournal(path) : null;
  if (!sid || !journal) return { ok: false, reason: sid ? "journal_corrupt" : "invalid_request", operation: null };
  const op = latestOf(journal, sid); return { ok: true, operation: op ? pub(op) : null }; }
/** Release the lifecycle lock only when the caller presents the holder nonce for that operation. */ export function releaseOperationLock(path: string, req: Readonly<{ sessionId: string; operationId: string; lockToken: string }>): Readonly<{ ok: true }> | Readonly<{ ok: false; reason: OperationReason }> {
  const sid = cleanId(req?.sessionId), oid = cleanId(req?.operationId);
  if (!sid || !oid || typeof req.lockToken !== "string" || req.lockToken === "") return { ok: false, reason: "invalid_request" };
  return removeLock(path, sid, req.lockToken, oid) ? { ok: true } : { ok: false, reason: "lock_not_held" }; }
/** Classify the latest operation after a crash without mutating anything: live holder, unreachable lock, or recoverable orphan. */ export function recoverOperation(path: string, sessionId: string, opts?: Readonly<{ incarnation?: string; pidAlive?: PidAlive }>): OperationRecovery {
  const sid = cleanId(sessionId), journal = sid ? loadJournal(path) : null;
  if (!sid || !journal) return { status: "journal_corrupt", operation: null };
  const op = latestOf(journal, sid); if (!op) return { status: "none", operation: null };
  if (op.state === "COMMITTED") return { status: "committed", operation: pub(op) }; if (op.state === "FAILED") return { status: "failed", operation: pub(op) };
  const lock = readLock(path, sid), alive = opts?.pidAlive ?? defaultPidAlive;
  if (lock.kind === "corrupt" || (lock.kind === "present" && lock.info.operationId === op.operationId && alive(lock.info.pid))) return { status: "in_progress", operation: pub(op) };
  return { status: "recoverable", operation: pub(op), staleIncarnation: opts?.incarnation !== undefined && opts.incarnation !== op.incarnation }; }
/** Explicit recovery takeover: re-acquire the lock for the journaled operation only (dead/absent holder, current incarnation + revision). */ export function takeOverOperation(path: string, sessionId: string, req: Readonly<{ incarnation: string; expectedRevision: number; now: number; pidAlive?: PidAlive }>): BeginResult {
  const sid = cleanId(sessionId), inc = cleanId(req?.incarnation);
  if (!sid || !inc || !Number.isInteger(req.expectedRevision) || req.expectedRevision < 1 || !nowOk(req.now)) return { ok: false, reason: "invalid_request", operation: null };
  const journal = loadJournal(path); if (!journal) return { ok: false, reason: "journal_corrupt", operation: null };
  const op = latestOf(journal, sid); if (!op) return { ok: false, reason: "operation_not_found", operation: null };
  if (TERMINAL.includes(op.state)) return { ok: false, reason: "invalid_transition", operation: pub(op) };
  if (inc !== op.incarnation) return { ok: false, reason: "stale_incarnation", operation: pub(op) };
  if (req.expectedRevision !== op.revision) return { ok: false, reason: "stale_session_revision", operation: pub(op) };
  const lock = readLock(path, sid), alive = req.pidAlive ?? defaultPidAlive;
  if (lock.kind === "corrupt" || (lock.kind === "present" && (lock.info.operationId !== op.operationId || alive(lock.info.pid)))) return { ok: false, reason: "operation_in_progress", operation: pub(op) };
  if (lock.kind === "present" && !removeLock(path, sid, lock.info.nonce, op.operationId)) return { ok: false, reason: "operation_in_progress", operation: pub(op) };
  const acquired = acquireLock(path, sid, op.operationId, inc, req.now);
  if (!acquired.ok) return { ok: false, reason: acquired.reason, operation: pub(op) };
  return { ok: true, operation: pub(op), lockToken: acquired.info.nonce }; }

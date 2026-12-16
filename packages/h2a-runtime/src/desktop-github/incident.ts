/** Shared fleet incident (V03): one suspension file under $XDG_RUNTIME_DIR (§5). */
import { constants } from "node:fs";
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, unlinkSync, writeFileSync, writeSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { readProcessStartTime, readSelfProcessStartTime } from "../proc-identity.js";
export const TEMPORARY_REASONS = new Set(["KEYRING_LOCKED", "KEYRING_UNAVAILABLE", "KEYRING_TIMEOUT"]);
export type TemporaryReason = "KEYRING_LOCKED" | "KEYRING_UNAVAILABLE" | "KEYRING_TIMEOUT";
export type Incident = { version: 1; incidentId: string; openedAt: string;
  reason: TemporaryReason; state: "open" };
export type Consult = { kind: "absent" } | { kind: "open"; incident: Incident } | { kind: "invalid" };
export type Publish = { kind: "opened"; incident: Incident } | { kind: "exists"; incident: Incident }
  | { kind: "invalid" };
export type Cleared = { kind: "cleared" } | { kind: "absent" } | { kind: "invalid" } | { kind: "mismatch" };
const FILE = "incident.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?Z$/;
const MAX_BYTES = 4096;
const LOCK = ".incident.lock";
const RECLAIM = ".incident.reclaim.lock";
const LOCK_LINE = /^(\d+) (-|\d+) ([0-9a-f-]{36})\n$/;
type LockHandle = { fd: number; path: string };
type LockHolder = { pid: number; start: string; token: string; dev: number; ino: number };
export type LockHooks = { readonly afterStaleObservation?: () => void;
  readonly afterStaleRename?: () => void; readonly afterLockAcquired?: () => void;
  readonly afterReclaimObservation?: () => void; readonly afterReclaimRename?: () => void };
export type ClearIncidentHooks = LockHooks & { readonly afterInitialVerification?: () => void };
export function incidentRoot(env: NodeJS.ProcessEnv): string | null {
  const runtime = env.XDG_RUNTIME_DIR;
  return runtime === undefined || runtime === "" || !isAbsolute(runtime)
    ? null : join(runtime, "h2a", "desktop-github"); }
const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? "";
function statOk(stats: Stats, directory: boolean): boolean {
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  return stats.isSymbolicLink() === false && (directory ? stats.isDirectory() : stats.isFile())
    && stats.uid === uid && (stats.mode & 0o777) === (directory ? 0o700 : 0o600); }
function dirState(path: string): "ok" | "absent" | "invalid" {
  try { return statOk(lstatSync(path), true) ? "ok" : "invalid"; }
  catch (error) { return codeOf(error) === "ENOENT" ? "absent" : "invalid"; } }
function chainOf(root: string): string[] {
  const parent = dirname(root);
  const specLayout = basename(root) === "desktop-github" && basename(parent) === "h2a";
  return specLayout ? [dirname(parent), parent, root] : [root]; }
function validStamp(value: string): boolean {
  const match = STAMP.exec(value);
  if (match === null) return false;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= days[month - 1]!; }
function parseIncident(text: string): Incident | null {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return null; }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (keys !== "incidentId,openedAt,reason,state,version") return null;
  if (record.version !== 1 || record.state !== "open") return null;
  if (typeof record.incidentId !== "string" || !UUID.test(record.incidentId)) return null;
  if (typeof record.reason !== "string" || !TEMPORARY_REASONS.has(record.reason)) return null;
  if (typeof record.openedAt !== "string" || !validStamp(record.openedAt)) return null;
  return { version: 1, incidentId: record.incidentId, openedAt: record.openedAt,
    reason: record.reason as TemporaryReason, state: "open" }; }
function readIncidentFile(file: string): Consult {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
    | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { return { kind: codeOf(error) === "ENOENT" ? "absent" : "invalid" }; }
  try {
    const stats = fstatSync(fd);
    if (!statOk(stats, false) || stats.size > MAX_BYTES) return { kind: "invalid" };
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let offset = 0;
    while (offset <= MAX_BYTES) {
      const read = readSync(fd, buffer, offset, MAX_BYTES + 1 - offset, offset);
      if (read === 0) break;
      offset += read; }
    if (offset > MAX_BYTES) return { kind: "invalid" };
    const incident = parseIncident(buffer.subarray(0, offset).toString("utf8"));
    return incident === null ? { kind: "invalid" } : { kind: "open", incident }; }
  catch { return { kind: "invalid" }; }
  finally { closeSync(fd); } }
export function consultIncident(root: string): Consult {
  const chain = chainOf(root);
  for (let i = 0; i < chain.length; i++) {
    const state = dirState(chain[i]!);
    if (state === "invalid") return { kind: "invalid" };
    if (state === "absent") return { kind: i === 0 && chain.length > 1 ? "invalid" : "absent" }; }
  return readIncidentFile(join(root, FILE)); }
function ensureDir(root: string): boolean {
  const chain = chainOf(root);
  for (let i = 0; i < chain.length; i++) {
    const path = chain[i]!;
    const state = dirState(path);
    if (state === "ok") continue;
    if (state === "invalid") return false;
    if (i === 0 && chain.length > 1) return false;
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) { if (codeOf(error) !== "EEXIST") return false; }
    if (dirState(path) !== "ok") return false; }
  return true; }
const dropTemp = (temp: string): void => { try { unlinkSync(temp); } catch { /* already gone */ } };
function chainOk(root: string): boolean {
  return chainOf(root).every((path) => dirState(path) === "ok"); }
// Single-winner lock inside the validated root, serializing publication
// and conditional removal across processes. Nonblocking: acquisition makes
// one create attempt, plus one retry after breaking a provably dead
// holder's lock (below), and otherwise fails closed at once — callers map
// a busy lock to the invalid result (exit 78). It never waits. The holder
// identity line ("<pid> <starttime|-> <uuid>") is completed in a private
// temp file and published by exclusive hard link, so the lock name never
// appears empty or partial; a crash before the link leaves only an
// ignored temp file, never a held lock.
function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino; }
function holderLine(): string {
  return `${process.pid} ${readSelfProcessStartTime() ?? "-"} ${randomUUID()}\n`; }
function createLockOnce(root: string, path: string): LockHandle | "busy" | null {
  const temp = join(root, `.incident.lock.tmp-${process.pid}-${randomUUID()}`);
  let fd = -1;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
      | (constants.O_NOFOLLOW ?? 0), 0o600);
    writeSync(fd, holderLine());
    const mine = fstatSync(fd);
    closeSync(fd);
    fd = -1;
    try { linkSync(temp, path); }
    catch (error) {
      dropTemp(temp);
      return codeOf(error) === "EEXIST" ? "busy" : null; }
    dropTemp(temp);
    let held = -1;
    try {
      held = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (!sameFile(fstatSync(held), mine)) {
        closeSync(held);
        held = -1;
        if (sameFile(lstatSync(path), mine)) dropTemp(path);
        return null; }
      return { fd: held, path }; }
    catch {
      if (held >= 0) { try { closeSync(held); } catch { /* already closed */ } }
      try { if (sameFile(lstatSync(path), mine)) dropTemp(path); } catch { /* not ours */ }
      return null; } }
  catch {
    if (fd >= 0) { try { closeSync(fd); } catch { /* already closed */ } }
    dropTemp(temp);
    return null; } }
function readLockHolder(path: string): LockHolder | null {
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)
      | (constants.O_NOFOLLOW ?? 0));
    const stats = fstatSync(fd);
    if (!statOk(stats, false) || stats.size > 512) return null;
    const buffer = Buffer.alloc(513);
    let offset = 0;
    while (offset <= 512) {
      const read = readSync(fd, buffer, offset, 513 - offset, offset);
      if (read === 0) break;
      offset += read; }
    const match = LOCK_LINE.exec(buffer.subarray(0, offset).toString("utf8"));
    if (match === null) return null;
    return { pid: Number(match[1]), start: match[2]!, token: match[3]!,
      dev: stats.dev, ino: stats.ino }; }
  catch { return null; }
  finally {
    if (fd >= 0) { try { closeSync(fd); } catch { /* already closed */ } } } }
// A holder is provably dead only when its pid is gone (ESRCH) or when the
// pid now belongs to a different incarnation (starttime mismatch). A live
// pid with a matching start, an unreadable start, an unknown recorded
// start, or our own pid are all treated as alive: fail closed, busy.
function holderDead(holder: LockHolder): boolean {
  if (holder.pid === process.pid) return false;
  try { process.kill(holder.pid, 0); }
  catch (error) { return codeOf(error) === "ESRCH"; }
  if (holder.start === "-") return false;
  const live = readProcessStartTime(holder.pid);
  return live !== undefined && String(live) !== holder.start; }
function sameHolder(a: LockHolder, b: LockHolder): boolean {
  return a.pid === b.pid && a.start === b.start && a.token === b.token
    && a.dev === b.dev && a.ino === b.ino; }
// Exclusive reclaim primitive: a second short-lived lock, held only
// across one identity re-check and rename, never across the caller's
// critical section. A dead reclaim holder (crash inside that brief
// window) is recovered the same identity-checked way, bounded to the
// attempts below; a live or unreadable reclaim holder fails closed.
function acquireReclaimLock(root: string, path: string, hooks: LockHooks = {}): LockHandle | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    const created = createLockOnce(root, path);
    if (created !== "busy") return created;
    const holder = readLockHolder(path);
    if (holder === null || !holderDead(holder)) return null;
    hooks.afterReclaimObservation?.();
    const trash = join(root, `.incident.reclaim.stale-${process.pid}-${randomUUID()}`);
    try { renameSync(path, trash); }
    catch { return null; }
    hooks.afterReclaimRename?.();
    const moved = readLockHolder(trash);
    if (moved !== null && sameHolder(moved, holder)) {
      dropTemp(trash);
      continue; }
    try { linkSync(trash, path); } catch { /* a newer holder owns the name */ }
    dropTemp(trash);
    return null; }
  return null; }
// Break a dead holder's lock under the reclaim lock: only its holder
// may rename the lock name, and only after re-reading the lock and
// finding the exact identity (pid, start, token, inode) first
// observed dead. A second reclaimer therefore either fails to take
// the reclaim lock or re-reads a newer live holder and renames
// nothing; it can never rename away a live lock acquired by the
// first reclaimer. The stale file is renamed to a unique tombstone,
// verified against that identity, and unlinked only then; the caller
// re-acquires through the normal exclusive create. On any mismatch
// the moved file is linked back and the caller stays busy.
function breakStaleLock(root: string, path: string, hooks: LockHooks = {}): boolean {
  const holder = readLockHolder(path);
  if (holder === null || !holderDead(holder)) return false;
  hooks.afterStaleObservation?.();
  const reclaim = acquireReclaimLock(root, join(root, RECLAIM), hooks);
  if (reclaim === null) return false;
  try {
    const current = readLockHolder(path);
    if (current === null || !sameHolder(current, holder) || !holderDead(current)) return false;
    const trash = join(root, `.incident.lock.stale-${process.pid}-${randomUUID()}`);
    try { renameSync(path, trash); }
    catch (error) { return codeOf(error) === "ENOENT"; }
    hooks.afterStaleRename?.();
    const moved = readLockHolder(trash);
    if (moved !== null && sameHolder(moved, current)) {
      dropTemp(trash);
      return true; }
    try { linkSync(trash, path); } catch { /* a newer holder owns the name */ }
    dropTemp(trash);
    return false; }
  finally { releaseLock(reclaim); } }
function acquireLock(root: string, hooks: LockHooks = {}): LockHandle | null {
  if (!chainOk(root)) return null;
  const path = join(root, LOCK);
  for (let attempt = 0; attempt < 2; attempt++) {
    const created = createLockOnce(root, path);
    if (created !== "busy") return created;
    if (attempt === 0 && breakStaleLock(root, path, hooks)) continue;
    return null; }
  return null; }
function releaseLock(lock: LockHandle): void {
  try {
    if (sameFile(fstatSync(lock.fd), lstatSync(lock.path))) unlinkSync(lock.path); }
  catch { /* lock name already gone */ }
  try { closeSync(lock.fd); } catch { /* fd already closed */ } }
export function publishIncident(root: string, reason: TemporaryReason,
  hooks: LockHooks = {}): Publish {
  if (!TEMPORARY_REASONS.has(reason) || !ensureDir(root)) return { kind: "invalid" };
  const lock = acquireLock(root, hooks);
  if (lock === null) return { kind: "invalid" };
  try {
    hooks.afterLockAcquired?.();
    return publishLocked(root, reason); }
  finally { releaseLock(lock); } }
function publishLocked(root: string, reason: TemporaryReason): Publish {
  const seen = consultIncident(root);
  if (seen.kind === "open") return { kind: "exists", incident: seen.incident };
  if (seen.kind === "invalid") return { kind: "invalid" };
  const incident: Incident = { version: 1, incidentId: randomUUID(),
    openedAt: new Date().toISOString(), reason, state: "open" };
  const temp = join(root, `.incident.json.tmp-${process.pid}-${incident.incidentId}`);
  const done = (result: Publish): Publish => { dropTemp(temp); return result; };
  try { writeFileSync(temp, `${JSON.stringify(incident)}\n`, { flag: "wx", mode: 0o600 }); }
  catch { return done({ kind: "invalid" }); }
  try { linkSync(temp, join(root, FILE)); }
  catch (error) {
    if (codeOf(error) !== "EEXIST") return done({ kind: "invalid" });
    const raced = consultIncident(root);
    return done(raced.kind === "open" ? { kind: "exists", incident: raced.incident } : { kind: "invalid" }); }
  return done({ kind: "opened", incident }); }
// Conditional removal under the shared lock: re-verify the observed identity
// under the lock, rename the current file aside, verify the moved inode is
// that incident, and restore it exclusively on mismatch. Publication and
// other recoveries hold the same lock, so no newer incident can appear at
// the destination name between verification and removal.
export function clearIncident(root: string, incidentId: string | null,
  hooks: ClearIncidentHooks = {}): Cleared {
  const seen = consultIncident(root);
  if (seen.kind !== "open") return { kind: seen.kind };
  if (incidentId === null || seen.incident.incidentId !== incidentId) return { kind: "mismatch" };
  // Interleaving test seam, immediately before lock acquisition: runs
  // after the initial identity verification above and before this
  // clearer acquires the lock, exactly the window a racing publisher
  // would have to win. clearLocked revalidates under the lock.
  hooks.afterInitialVerification?.();
  const lock = acquireLock(root, hooks);
  if (lock === null) return { kind: "invalid" };
  try {
    hooks.afterLockAcquired?.();
    return clearLocked(root, incidentId); }
  finally { releaseLock(lock); } }
function clearLocked(root: string, incidentId: string): Cleared {
  const seen = consultIncident(root);
  if (seen.kind !== "open") return { kind: seen.kind };
  if (seen.incident.incidentId !== incidentId) return { kind: "mismatch" };
  const file = join(root, FILE);
  const trash = join(root, `.incident.json.clear-${process.pid}-${randomUUID()}`);
  try { renameSync(file, trash); }
  catch (error) { return { kind: codeOf(error) === "ENOENT" ? "absent" : "invalid" }; }
  const moved = readIncidentFile(trash);
  if (moved.kind !== "open" || moved.incident.incidentId !== incidentId) {
    try { linkSync(trash, file); } catch { /* a newer incident owns the name */ }
    dropTemp(trash);
    return { kind: "mismatch" }; }
  dropTemp(trash);
  const now = consultIncident(root);
  return { kind: now.kind === "absent" ? "cleared" : "mismatch" }; }

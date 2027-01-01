/** Shared fleet incident (V03): one suspension file under $XDG_RUNTIME_DIR (§5). */
import { constants } from "node:fs";
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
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
const FLOCK_TOOLS = ["/usr/bin/flock", "/bin/flock"] as const;
type LockHandle = { fd: number; path: string };
export type LockHooks = { readonly afterLockBusy?: () => void;
  readonly afterLockAcquired?: () => void };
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
// and conditional removal across processes. The lock is a kernel flock(2)
// held on an open fd of the lock file, taken nonblocking through the
// util-linux flock(1) tool inheriting the fd as `3` (the pattern used by
// the webjobs journal in this package: Node has no flock binding). The
// kernel releases the lock when the holding process dies, so there is no
// stale-holder takeover and no second reclaim lock to race: a contender
// either flocks the file or fails closed at once (callers map busy to the
// invalid result, exit 78). The lock file is never unlinked — unlinking
// would let a contender flock a recreated inode concurrently — so an
// unlocked `.incident.lock` remains in the root after release.
// util-linux `flock`, resolved from fixed absolute paths, never `PATH`:
// a candidate this UID cannot replace through its file or directory.
function flockTool(): string | null {
  for (const candidate of FLOCK_TOOLS) {
    try {
      const tool = statSync(candidate);
      const parent = statSync(dirname(candidate));
      const qualified = tool.isFile() && tool.uid !== process.getuid?.()
        && parent.uid !== process.getuid?.()
        && !(tool.mode & 0o022) && !(parent.mode & 0o022);
      if (qualified) return candidate; }
    catch { /* candidate absent: try the next fixed path */ } }
  return null; }
/** `LOCK_EX|LOCK_NB` on the open lock file: the child inherits the fd as `3`. */
function flockTry(tool: string, fd: number): boolean {
  return spawnSync(tool, ["--exclusive", "--nonblock", "3"],
    { stdio: ["ignore", "ignore", "ignore", fd], env: {} }).status === 0; }
// Open the lock file, creating it `0600` on first use, and validate the
// inode actually opened (regular file, our uid, exact mode, no symlink):
// a foreign, loose or non-regular lock file fails closed.
function openLockFile(path: string): number | null {
  const nofollow = constants.O_NOFOLLOW ?? 0;
  const nonblock = constants.O_NONBLOCK ?? 0;
  let fd = -1;
  try {
    try {
      fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL
        | nofollow | nonblock, 0o600); }
    catch (error) {
      if (codeOf(error) !== "EEXIST") return null;
      fd = openSync(path, constants.O_RDWR | nofollow | nonblock); }
    if (!statOk(fstatSync(fd), false)) {
      closeSync(fd);
      return null; }
    return fd; }
  catch {
    if (fd >= 0) { try { closeSync(fd); } catch { /* already closed */ } }
    return null; } }
// One nonblocking flock attempt inside the chain-validated root: no
// waiting, no stale takeover. A busy lock fires the busy seam and fails
// closed at once.
function acquireLock(root: string, hooks: LockHooks = {}): LockHandle | null {
  if (!chainOk(root)) return null;
  const tool = flockTool();
  if (tool === null) return null;
  const path = join(root, LOCK);
  const fd = openLockFile(path);
  if (fd === null) return null;
  if (flockTry(tool, fd)) return { fd, path };
  try { hooks.afterLockBusy?.(); }
  catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    throw error; }
  try { closeSync(fd); } catch { /* already closed */ }
  return null; }
// No reclaim lock and no stale-holder takeover remain: the kernel flock
// above is released automatically when a holder dies, so a crashed
// holder (or a contender killed while busy) never blocks the next one.
// Release by closing the fd: the kernel drops the flock with the last
// reference to the open file description. The lock file itself stays.
function releaseLock(lock: LockHandle): void {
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

/** Shared fleet incident (V03): one suspension file under $XDG_RUNTIME_DIR (§5). */
import { constants } from "node:fs";
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  renameSync, unlinkSync, writeFileSync, writeSync, type Stats } from "node:fs";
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
const LOCK_MS = 2000;
const WAIT = new Int32Array(new SharedArrayBuffer(4));
type LockHandle = { fd: number; path: string };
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
// Single-winner lock: exclusive creation of LOCK inside the validated root
// serializes publication and conditional removal across processes.
function acquireLock(root: string): LockHandle | null {
  if (!chainOk(root)) return null;
  const path = join(root, LOCK);
  const deadline = Date.now() + LOCK_MS;
  for (;;) {
    let fd = -1;
    try {
      fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
        | (constants.O_NOFOLLOW ?? 0), 0o600);
      writeSync(fd, `${process.pid} ${randomUUID()}\n`);
      return { fd, path }; }
    catch (error) {
      if (fd >= 0) {
        try { closeSync(fd); } catch { /* fd already closed */ }
        dropTemp(path);
        return null; }
      if (codeOf(error) !== "EEXIST") return null;
      if (Date.now() >= deadline) return null;
      Atomics.wait(WAIT, 0, 0, 2); } } }
function releaseLock(lock: LockHandle): void {
  try {
    const held = fstatSync(lock.fd);
    const current = lstatSync(lock.path);
    if (held.dev === current.dev && held.ino === current.ino) unlinkSync(lock.path); }
  catch { /* lock name already gone */ }
  try { closeSync(lock.fd); } catch { /* fd already closed */ } }
export function publishIncident(root: string, reason: TemporaryReason): Publish {
  if (!TEMPORARY_REASONS.has(reason) || !ensureDir(root)) return { kind: "invalid" };
  const lock = acquireLock(root);
  if (lock === null) return { kind: "invalid" };
  try { return publishLocked(root, reason); }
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
export function clearIncident(root: string, incidentId: string | null): Cleared {
  const seen = consultIncident(root);
  if (seen.kind !== "open") return { kind: seen.kind };
  if (incidentId === null || seen.incident.incidentId !== incidentId) return { kind: "mismatch" };
  const lock = acquireLock(root);
  if (lock === null) return { kind: "invalid" };
  try { return clearLocked(root, incidentId); }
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

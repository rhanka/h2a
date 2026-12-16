/** Shared fleet incident (V03): one suspension file under $XDG_RUNTIME_DIR (§5). */
import { constants } from "node:fs";
import { closeSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync,
  unlinkSync, writeFileSync, type Stats } from "node:fs";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
export const TEMPORARY_REASONS = new Set(["KEYRING_LOCKED", "KEYRING_UNAVAILABLE", "KEYRING_TIMEOUT"]);
export type TemporaryReason = "KEYRING_LOCKED" | "KEYRING_UNAVAILABLE" | "KEYRING_TIMEOUT";
export type Incident = { version: 1; incidentId: string; openedAt: string;
  reason: TemporaryReason; state: "open" };
export type Consult = { kind: "absent" } | { kind: "open"; incident: Incident } | { kind: "invalid" };
export type Publish = { kind: "opened"; incident: Incident } | { kind: "exists"; incident: Incident }
  | { kind: "invalid" };
export type Cleared = { kind: "cleared" } | { kind: "absent" } | { kind: "invalid" };
const FILE = "incident.json";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
export function incidentRoot(env: NodeJS.ProcessEnv): string | null {
  const runtime = env.XDG_RUNTIME_DIR;
  return runtime === undefined || runtime === "" || !isAbsolute(runtime)
    ? null : join(runtime, "h2a", "desktop-github"); }
const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? "";
function statOk(stats: Stats, directory: boolean): boolean {
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  return stats.isSymbolicLink() === false && (directory ? stats.isDirectory() : stats.isFile())
    && stats.uid === uid && (stats.mode & 0o077) === 0; }
function dirState(root: string): "ok" | "absent" | "invalid" {
  try { return statOk(lstatSync(root), true) ? "ok" : "invalid"; }
  catch (error) { return codeOf(error) === "ENOENT" ? "absent" : "invalid"; } }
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
  if (typeof record.openedAt !== "string" || !STAMP.test(record.openedAt)) return null;
  if (Number.isNaN(Date.parse(record.openedAt))) return null;
  return { version: 1, incidentId: record.incidentId, openedAt: record.openedAt,
    reason: record.reason as TemporaryReason, state: "open" }; }
export function consultIncident(root: string): Consult {
  const dir = dirState(root);
  if (dir !== "ok") return { kind: dir };
  const file = join(root, FILE);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); }
  catch (error) { return { kind: codeOf(error) === "ENOENT" ? "absent" : "invalid" }; }
  try {
    if (!statOk(fstatSync(fd), false)) return { kind: "invalid" };
    const incident = parseIncident(readFileSync(fd, "utf8"));
    return incident === null ? { kind: "invalid" } : { kind: "open", incident }; }
  catch { return { kind: "invalid" }; }
  finally { closeSync(fd); } }
function ensureDir(root: string): boolean {
  const state = dirState(root);
  if (state === "ok") return true;
  if (state === "invalid") return false;
  try { mkdirSync(root, { recursive: true, mode: 0o700 }); }
  catch { return false; }
  return dirState(root) === "ok"; }
const dropTemp = (temp: string): void => { try { unlinkSync(temp); } catch { /* already gone */ } };
export function publishIncident(root: string, reason: TemporaryReason): Publish {
  if (!TEMPORARY_REASONS.has(reason) || !ensureDir(root)) return { kind: "invalid" };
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
export function clearIncident(root: string, incidentId: string | null): Cleared {
  const seen = consultIncident(root);
  if (seen.kind !== "open") return { kind: seen.kind };
  if (incidentId !== null && seen.incident.incidentId !== incidentId) return { kind: "invalid" };
  try { unlinkSync(join(root, FILE)); return { kind: "cleared" }; }
  catch (error) { return { kind: codeOf(error) === "ENOENT" ? "absent" : "invalid" }; } }

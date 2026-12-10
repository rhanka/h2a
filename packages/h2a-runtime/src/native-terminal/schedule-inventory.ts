/** Lot 4 schedule inventory (RULING session-proxy R6-R8, §7, Refs #771): durable h2a registry of a session's scheduled tasks, captured before exit from a verified scheduler observation only — never conversation prose. Inventory only, no restoration (Lot 5), no live-session input. Prompts are conversation data: 0600 file, never logged. */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
export type ScheduleTaskState = "active" | "disabled" | "cancelled" | "expired";
export type ScheduleInventoryEntry = Readonly<{
  taskId: string; sessionId: string; schedule: string; timezone: string | null; prompt: string; enabled: boolean;
  state: ScheduleTaskState; expiresAt: number | null; nextRunAt: number | null; revision: number;
}>;
export type ScheduleInventory = Readonly<{
  sessionId: string; revision: number; capturedAt: number | null; tasks: ReadonlyArray<ScheduleInventoryEntry>;
}>;
export type ScheduleTaskObservation = Readonly<{
  taskId?: unknown; schedule?: unknown; timezone?: unknown; prompt?: unknown; enabled?: unknown;
  expiresAt?: unknown; nextRunAt?: unknown; cancelled?: unknown;
}>;
export type ScheduleObservation = Readonly<{ sessionId?: unknown; complete?: unknown; tasks?: unknown }>;
export type ScheduleResult =
  | Readonly<{ ok: true; inventory: ScheduleInventory }>
  | Readonly<{ ok: false; reason: "schedule_state_unverified" | "task-not-found" }>;
type Normalized = Readonly<Omit<ScheduleInventoryEntry, "revision">>;
type Fields = Readonly<{ taskId: string; schedule: string; timezone: string | null;
  prompt: string; expiresAt: number | null; nextRunAt: number | null }>;
const UNVERIFIED = { ok: false, reason: "schedule_state_unverified" } as const;
const ID_RE = /^\S+$/, TZ_RE = /^[A-Za-z0-9][A-Za-z0-9._/+-]*$/, STATES: readonly string[] = ["active", "disabled", "cancelled", "expired"];
const asRecord = (v: unknown): Readonly<Record<string, unknown>> | null =>
  (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Readonly<Record<string, unknown>> : null);
const cleanId = (v: unknown): string | null => (typeof v === "string" && ID_RE.test(v.trim()) ? v.trim() : null);
const cleanText = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null); const nowOk = (v: number): boolean => Number.isFinite(v) && v >= 0;
const dateOrNull = (v: unknown): number | null | undefined =>
  (v === null || v === undefined ? null : typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
function fieldsOf(t: Readonly<Record<string, unknown>>): Fields | null {
  const taskId = cleanId(t.taskId), schedule = cleanText(t.schedule), prompt = cleanText(t.prompt);
  const timezone = t.timezone === null || t.timezone === undefined ? null : cleanText(t.timezone);
  const expiresAt = dateOrNull(t.expiresAt), nextRunAt = dateOrNull(t.nextRunAt);
  if (!taskId || !schedule || !prompt || timezone === undefined || (timezone !== null && !TZ_RE.test(timezone)) || expiresAt === undefined || nextRunAt === undefined) return null;
  return { taskId, schedule, timezone, prompt, expiresAt, nextRunAt };
}
const stateAt = (s: ScheduleTaskState, e: number | null, now: number): ScheduleTaskState =>
  (s !== "cancelled" && e !== null && e <= now ? "expired" : s);
function normalizeTask(raw: unknown, sessionId: string, now: number): Normalized | null {
  const t = asRecord(raw), f = t ? fieldsOf(t) : null;
  if (!t || !f) return null;
  const enabled = t.enabled === undefined ? true : t.enabled, cancelled = t.cancelled === undefined ? false : t.cancelled;
  if (typeof enabled !== "boolean" || typeof cancelled !== "boolean") return null;
  const state = stateAt(cancelled ? "cancelled" : enabled ? "active" : "disabled", f.expiresAt, now);
  return { ...f, sessionId, state, enabled: state === "active" };
}
const sameTask = (a: Normalized, b: Normalized): boolean =>
  a.taskId === b.taskId && a.sessionId === b.sessionId && a.schedule === b.schedule && a.timezone === b.timezone
  && a.prompt === b.prompt && a.enabled === b.enabled && a.state === b.state && a.expiresAt === b.expiresAt && a.nextRunAt === b.nextRunAt;
const emptyInventory = (sessionId: string): ScheduleInventory => ({ sessionId, revision: 0, capturedAt: null, tasks: [] });
const effectiveInventory = (inv: ScheduleInventory, now: number): ScheduleInventory => ({
  ...inv, tasks: inv.tasks.map((t) => { const s = stateAt(t.state, t.expiresAt, now); return s === t.state ? t : { ...t, state: s, enabled: s === "active" }; }),
});
function storedInventory(raw: unknown, sessionId: string): ScheduleInventory | null {
  const rec = asRecord(raw);
  if (!rec || rec.sessionId !== sessionId || !Array.isArray(rec.tasks)) return null;
  const capturedAt = rec.capturedAt === null ? null : dateOrNull(rec.capturedAt);
  if (typeof rec.revision !== "number" || !Number.isInteger(rec.revision) || rec.revision < 0 || capturedAt === undefined) return null;
  const tasks: ScheduleInventoryEntry[] = [], seen = new Set<string>();
  for (const rawTask of rec.tasks) {
    const t = asRecord(rawTask), f = t ? fieldsOf(t) : null;
    if (!t || !f || seen.has(f.taskId) || t.sessionId !== sessionId || !STATES.includes(t.state as string)
      || typeof t.revision !== "number" || !Number.isInteger(t.revision) || t.revision < 1 || t.enabled !== (t.state === "active")) return null;
    seen.add(f.taskId);
    tasks.push({ ...f, sessionId, state: t.state as ScheduleTaskState, enabled: t.state === "active", revision: t.revision });
  }
  return { sessionId, revision: rec.revision, capturedAt, tasks };
}
/** Registry file: null = corrupt (fail closed); a missing file is an empty registry. */
function loadRegistry(path: string): Map<string, ScheduleInventory> | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (e) { return (e as { code?: unknown }).code === "ENOENT" ? new Map() : null; }
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch { return null; }
  const root = asRecord(parsed), sessions = root ? asRecord(root.sessions) : null;
  if (!root || root.version !== 1 || !sessions) return null;
  const registry = new Map<string, ScheduleInventory>();
  for (const sessionId of Object.keys(sessions)) {
    const inv = cleanId(sessionId) ? storedInventory(sessions[sessionId], sessionId) : null;
    if (!inv) return null;
    registry.set(sessionId, inv);
  }
  return registry;
}
function writeRegistry(path: string, registry: ReadonlyMap<string, ScheduleInventory>): boolean {
  const payload = JSON.stringify({ version: 1, sessions: Object.fromEntries(registry) }, null, 2), tmp = `${path}.tmp.${process.pid}`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); rmSync(tmp, { force: true });
    writeFileSync(tmp, payload, { mode: 0o600, flag: "wx" }); chmodSync(tmp, 0o600); renameSync(tmp, path);
    return true;
  } catch { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } return false; }
}
function tombstone(prev: ScheduleInventoryEntry, now: number): Normalized {
  if (prev.state === "cancelled" || prev.state === "expired") return prev;
  const state: ScheduleTaskState = prev.expiresAt !== null && prev.expiresAt <= now ? "expired" : "cancelled";
  return { ...prev, state, enabled: false };
}
/** Capture one complete verified observation (R6-R8). Unobservable, incomplete or malformed input, or a corrupt registry, fails closed and persists nothing. Absent tasks become cancelled/expired tombstones. */
export function captureScheduleInventory(path: string, observation: ScheduleObservation | null | undefined, now: number): ScheduleResult {
  const obs = asRecord(observation), sessionId = obs ? cleanId(obs.sessionId) : null;
  if (!obs || !sessionId || obs.complete !== true || !Array.isArray(obs.tasks) || !nowOk(now)) return UNVERIFIED;
  const observed = new Map<string, Normalized>();
  for (const raw of obs.tasks) {
    const n = normalizeTask(raw, sessionId, now);
    if (!n || observed.has(n.taskId)) return UNVERIFIED;
    observed.set(n.taskId, n);
  }
  const registry = loadRegistry(path);
  if (!registry) return UNVERIFIED;
  const previous = registry.get(sessionId) ?? emptyInventory(sessionId);
  const prevById = new Map(previous.tasks.map((t) => [t.taskId, t])), nextRevision = previous.revision + 1;
  let changed = false;
  const tasks: ScheduleInventoryEntry[] = [];
  for (const n of observed.values()) {
    const prev = prevById.get(n.taskId);
    if (prev && sameTask(prev, n)) tasks.push(prev); else { changed = true; tasks.push({ ...n, revision: nextRevision }); }
  }
  for (const prev of previous.tasks) {
    if (observed.has(prev.taskId)) continue;
    const tomb = tombstone(prev, now);
    if (sameTask(prev, tomb)) tasks.push(prev); else { changed = true; tasks.push({ ...tomb, revision: nextRevision }); }
  }
  tasks.sort((a, b) => (a.taskId < b.taskId ? -1 : 1));
  const inventory: ScheduleInventory = { sessionId, revision: changed ? nextRevision : previous.revision, capturedAt: now, tasks };
  registry.set(sessionId, inventory);
  return writeRegistry(path, registry) ? { ok: true, inventory } : UNVERIFIED;
}
/** Load one session inventory with expiry effective at `now` (R7). */
export function loadScheduleInventory(path: string, sessionId: string, now: number): ScheduleResult {
  const clean = cleanId(sessionId);
  if (!clean || !nowOk(now)) return UNVERIFIED;
  const registry = loadRegistry(path);
  return registry ? { ok: true, inventory: effectiveInventory(registry.get(clean) ?? emptyInventory(clean), now) } : UNVERIFIED;
}
/** Record an explicit cancellation as a tombstone (R8). */
export function cancelScheduleTask(path: string, sessionId: string, taskId: string, now: number): ScheduleResult {
  const cleanSession = cleanId(sessionId), cleanTask = cleanId(taskId);
  if (!cleanSession || !cleanTask || !nowOk(now)) return UNVERIFIED;
  const registry = loadRegistry(path);
  if (!registry) return UNVERIFIED;
  const inv = registry.get(cleanSession), entry = inv?.tasks.find((t) => t.taskId === cleanTask);
  if (!inv || !entry) return { ok: false, reason: "task-not-found" };
  if (entry.state === "cancelled") return { ok: true, inventory: effectiveInventory(inv, now) };
  const revision = inv.revision + 1;
  const inventory: ScheduleInventory = { sessionId: cleanSession, revision, capturedAt: now,
    tasks: inv.tasks.map((t) => (t.taskId === cleanTask ? { ...t, state: "cancelled", enabled: false, revision } : t)) };
  registry.set(cleanSession, inventory);
  return writeRegistry(path, registry) ? { ok: true, inventory } : UNVERIFIED;
}

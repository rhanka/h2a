/** AGY-CAGE-01 C3. Share the wrapper's six flock slots, FIFO among native waiters. Dark until C6. */
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { resolveFlockTool } from "./onboarding-core.js";

export const AGY_CAGE_GATE_MAX_SLOTS = 6;
export const AGY_CAGE_GATE_WAIT_MS = 7_200_000;
export const AGY_CAGE_GATE_POLL_MS = 2_000;
export type AgyCageGateSlot = { readonly index: number; readonly fd: number };
export type AgyCageGateReservation = { readonly id: string; readonly pid: number; readonly lane: string; readonly queuedAtMs: number };
export type AgyCageGateStore = {
  takeSlot(index: number): AgyCageGateSlot | undefined; dropSlot(slot: AgyCageGateSlot): void;
  listReservations(): readonly AgyCageGateReservation[]; putReservation(reservation: AgyCageGateReservation): void;
  dropReservation(id: string): void; readControl(name: "quota-block"): string | undefined;
};
export type AgyCageGateLease = { readonly id: string; readonly lane: string; readonly slot: AgyCageGateSlot; readonly waitedMs: number };
export type AgyCageGateRefusalCode = "agy-gate-unavailable" | "agy-gate-quota-blocked" | "agy-gate-wait-timeout" | "agy-gate-cancelled";
export type AgyCageGateAdmission = { readonly ok: true; readonly lease: AgyCageGateLease } | { readonly ok: false; readonly code: AgyCageGateRefusalCode; readonly reason: string };
export type AgyCageGateDeps = {
  readonly store?: AgyCageGateStore; readonly lane?: string; readonly ownerPid?: number; readonly now?: () => number;
  readonly isAlive?: (pid: number) => boolean; readonly sleep?: (ms: number) => Promise<void>; readonly pollMs?: number; readonly waitMs?: number;
};

const refuse = (code: AgyCageGateRefusalCode, reason: string): AgyCageGateAdmission => ({ ok: false, code, reason });
function optional<T>(read: () => T): T | undefined {
  try { return read(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}
export function resolveAgyCageGateDir(env: Readonly<Record<string, string | undefined>> = process.env, uid = process.getuid?.()): string | undefined {
  const runtime = `/run/user/${uid}`;
  return uid !== undefined && env.XDG_RUNTIME_DIR === runtime ? join(runtime, "agy-gate") : undefined;
}

export function createAgyCageGateStore(gateDir: string): AgyCageGateStore {
  const queue = join(gateDir, "queue"), held = new WeakSet<AgyCageGateSlot>();
  const read = (path: string) => optional(() => readFileSync(path, "utf8"));
  return {
    takeSlot(index) {
      const tool = resolveFlockTool();
      mkdirSync(gateDir, { recursive: true, mode: 0o700 });
      const fd = openSync(join(gateDir, `slot-${index}.lock`), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      const slot = { index, fd };
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o022)) throw new Error("unsafe AGY slot");
        const probe = spawnSync(tool, ["--exclusive", "--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", fd], env: {} });
        if (probe.error) throw probe.error;
        if (!probe.signal && probe.status === 1) return undefined;
        if (probe.signal || probe.status !== 0) throw new Error(`flock failed: ${probe.signal ?? probe.status}`);
        held.add(slot);
        return slot;
      } finally { if (!held.has(slot)) closeSync(fd); }
    },
    dropSlot(slot) { if (held.delete(slot)) closeSync(slot.fd); },
    listReservations: () => (optional(() => readdirSync(queue)) ?? []).flatMap(name => {
      if (!name.endsWith(".json")) return [];
      const raw = read(join(queue, name));
      if (raw === undefined) return []; // Concurrent dequeue.
      const row: AgyCageGateReservation = JSON.parse(raw);
      if (typeof row.id !== "string" || name !== row.id + ".json" || typeof row.lane !== "string"
        || !Number.isInteger(row.pid) || row.pid <= 0 || row.pid > 0x7fffffff
        || !Number.isSafeInteger(row.queuedAtMs) || row.queuedAtMs < 0) throw new Error(`invalid reservation ${name}`);
      return [row];
    }),
    putReservation(row) {
      mkdirSync(queue, { recursive: true, mode: 0o700 });
      const target = join(queue, row.id + ".json"), temp = target + ".pending";
      writeFileSync(temp, JSON.stringify(row), { flag: "wx", mode: 0o600 });
      // Publish complete JSON without overwriting an existing reservation on collision.
      try { linkSync(temp, target); }
      catch (error) { unlinkSync(temp); throw error; }
      try { unlinkSync(temp); }
      catch (error) { unlinkSync(target); throw error; }
    },
    dropReservation(id) { optional(() => unlinkSync(join(queue, id + ".json"))); },
    readControl: name => read(join(gateDir, name)),
  };
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}
export function reconcileAgyCageGate(deps: AgyCageGateDeps, keepId?: string): readonly string[] {
  const { store, isAlive = alive, ownerPid = process.pid } = deps;
  if (!store) return [];
  return store.listReservations().flatMap(({ id, pid }) => {
    if (id === keepId || pid === ownerPid || isAlive(pid)) return [];
    store.dropReservation(id);
    return [id];
  });
}

function quotaBlock(raw: string | undefined, atMs: number): string | undefined {
  if (raw === undefined) return;
  const [epoch = "", ...reason] = raw.trim().split(/\s+/);
  const until = Number(epoch) * 1_000;
  if (!/^\d+$/.test(epoch) || until > 8.64e15) throw new Error("invalid quota-block");
  if (until > atMs) return `AGY fleet quota blocked until ${new Date(until).toISOString()} ${reason.join(" ")}`.trim();
}

let queueSeq = 0;
export async function admitAgyCageRun(deps: AgyCageGateDeps, options: { readonly signal?: AbortSignal } = {}): Promise<AgyCageGateAdmission> {
  const { store, now = Date.now, waitMs = AGY_CAGE_GATE_WAIT_MS, pollMs = AGY_CAGE_GATE_POLL_MS, sleep = delay } = deps;
  if (!store) return refuse("agy-gate-unavailable", "no shared fleet gate resolved");
  const queuedAtMs = now(), pid = deps.ownerPid ?? process.pid, lane = deps.lane ?? "agy";
  // Linux monotonic time orders same-ms arrivals across conductors. Pad the local tie-breaker too.
  const id = `${process.hrtime.bigint().toString().padStart(20, "0")}-${String(++queueSeq).padStart(16, "0")}-${pid}`;
  let queued = false, slot: AgyCageGateSlot | undefined;
  try {
    try {
      for (;;) {
        if (options.signal?.aborted) return refuse("agy-gate-cancelled", `admission cancelled after ${now() - queuedAtMs} ms`);
        const blocked = quotaBlock(store.readControl("quota-block"), now());
        if (blocked) return refuse("agy-gate-quota-blocked", blocked);
        if (!queued) {
          store.putReservation({ id, pid, lane, queuedAtMs });
          queued = true;
        }
        reconcileAgyCageGate(deps, id);
        const waiting = store.listReservations();
        if (!waiting.some(other => other.id === id)) throw new Error("lost AGY reservation");
        const ahead = waiting.some(other => other.queuedAtMs < queuedAtMs
          || (other.queuedAtMs === queuedAtMs && other.id < id));
        if (!ahead) {
          for (let index = 1; index <= AGY_CAGE_GATE_MAX_SLOTS; index++) {
            slot = store.takeSlot(index);
            if (slot) return { ok: true, lease: { id, lane, slot, waitedMs: now() - queuedAtMs } };
          }
        }
        if (now() - queuedAtMs >= waitMs) return refuse("agy-gate-wait-timeout", `no AGY slot within ${waitMs} ms`);
        await sleep(pollMs);
      }
    } finally { if (queued) store.dropReservation(id); }
  } catch (error) {
    try { if (slot) store.dropSlot(slot); }
    catch (cleanup) { return refuse("agy-gate-unavailable", `slot release failed: ${String(cleanup)}`); }
    return refuse("agy-gate-unavailable", `shared fleet gate failed: ${String(error)}`);
  }
}

export function releaseAgyCageRun(deps: AgyCageGateDeps, lease: AgyCageGateLease): void {
  deps.store?.dropSlot(lease.slot);
}

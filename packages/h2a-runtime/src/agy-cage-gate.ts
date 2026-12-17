/**
 * Shared fleet gate for AGY-CAGE-01 (ARCH.md sections 3 and 4).
 *
 * The fleet cap is `janitor/agy-gate.sh`: 6 `slot-<n>.lock` files under `$XDG_RUNTIME_DIR/agy-gate`,
 * each held with flock(2) for the whole run and freed on exit, with a FIFO among waiters. This module
 * speaks that SAME mechanism, so wrapper-issued and native h2a launches share ONE cap of six instead of
 * two counters allowing twelve. `flock(1)` locks an fd we keep open (as in `trust-cli.ts`), so the kernel
 * keeps exclusivity and a dead holder frees its slot. Dark: nothing dispatches through here until C6.
 */
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

/** Fleet-wide concurrent AGY executions (ARCH.md section 4, owner cap 06/12). */
export const AGY_CAGE_GATE_MAX_SLOTS = 6;
/** Wrapper default `AGY_GATE_WAIT_S=7200`: a waiter is refused only after this bound. */
export const AGY_CAGE_GATE_WAIT_MS = 7_200_000;
/** Wrapper probe interval (`sleep 2`). */
export const AGY_CAGE_GATE_POLL_MS = 2_000;
export type AgyCageGateSlot = { readonly index: number; readonly fd: number };
/** One queue entry: a launch that holds no slot yet. */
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
const attempt = <T>(read: () => T, fallback: T): T => { try { return read(); } catch { return fallback; } };
/** `$XDG_RUNTIME_DIR/agy-gate`, the directory the wrapper already coordinates on. */
export function resolveAgyCageGateDir(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const runtime = env.XDG_RUNTIME_DIR?.trim();
  return runtime !== undefined && isAbsolute(runtime) ? join(runtime, "agy-gate") : undefined;
}

export function createAgyCageGateStore(gateDir: string, opts: { readonly flockTool?: string } = {}): AgyCageGateStore {
  const flockTool = opts.flockTool ?? "/usr/bin/flock", queueDir = join(gateDir, "queue");
  const readText = (path: string) => attempt(() => readFileSync(path, "utf8"), undefined);
  return {
    takeSlot: (index) => {
      mkdirSync(gateDir, { recursive: true, mode: 0o700 });
      const fd = openSync(join(gateDir, `slot-${index}.lock`), "a", 0o600);
      // `flock(1)` locks the INHERITED fd: while we keep it open the wrapper's own
      // `flock -n slot-<n>.lock` probe sees the slot taken, and a crash frees it.
      const probe = spawnSync(flockTool, ["--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", fd], env: {} });
      if (probe.error) throw probe.error;
      if (probe.status === 0) return { index, fd }; // the inherited fd now holds the slot
      closeSync(fd);
      return undefined;
    },
    dropSlot: (slot) => void attempt(() => closeSync(slot.fd), undefined),
    listReservations: () => attempt(() => readdirSync(queueDir), [] as string[]).filter((name) => name.endsWith(".json"))
      .flatMap((name) => attempt(() => [JSON.parse(readFileSync(join(queueDir, name), "utf8"))], [] as AgyCageGateReservation[])),
    putReservation: (reservation) => {
      mkdirSync(queueDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(queueDir, `${reservation.id}.json`), JSON.stringify(reservation), { flag: "wx", mode: 0o600 });
    },
    dropReservation: (id) => void attempt(() => unlinkSync(join(queueDir, `${id}.json`)), undefined),
    readControl: (name) => readText(join(gateDir, name)),
  };
}

/** True only when the kernel confirms the pid is gone (ESRCH); any doubt means alive. */
function confirmedGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** Reclaim queue entries whose holder is CONFIRMED gone; a live waiter keeps its place. */
export function reconcileAgyCageGate(deps: AgyCageGateDeps, keepId?: string): readonly string[] {
  const store = deps.store;
  if (!store) return [];
  const selfPid = deps.ownerPid ?? process.pid, isAlive = deps.isAlive ?? ((pid: number) => !confirmedGone(pid));
  const reclaimed: string[] = [];
  for (const reservation of store.listReservations()) {
    // An entry this process wrote cannot be gone: its pid is alive by definition.
    if (reservation.id === keepId || reservation.pid === selfPid || isAlive(reservation.pid)) continue;
    store.dropReservation(reservation.id);
    reclaimed.push(reservation.id);
  }
  return reclaimed;
}

/** Wrapper `$DIR/quota-block` = "<until-epoch> <reason...>": the whole fleet is refused at once. */
function readQuotaBlock(raw: string | undefined, atMs: number): string | undefined {
  const [until, ...reason] = raw?.trim().split(/\s+/) ?? [];
  if (until === undefined || Number(until) * 1_000 <= atMs) return undefined;
  return `AGY fleet quota blocked until ${new Date(Number(until) * 1_000).toISOString()}${reason.length > 0 ? ` (${reason.join(" ")})` : ""}`;
}

let queueSeq = 0;
/** FIFO admission on the shared six slots: take a free slot, or wait as a counted reservation. */
export async function admitAgyCageRun(
  deps: AgyCageGateDeps, options: { readonly signal?: AbortSignal } = {},
): Promise<AgyCageGateAdmission> {
  const store = deps.store;
  if (!store) return refuse("agy-gate-unavailable", "no shared fleet gate resolved");
  const now = deps.now ?? Date.now, waitMs = deps.waitMs ?? AGY_CAGE_GATE_WAIT_MS, pollMs = deps.pollMs ?? AGY_CAGE_GATE_POLL_MS;
  const sleep = deps.sleep ?? ((ms: number) => delay(ms));
  const blocked = readQuotaBlock(store.readControl("quota-block"), now());
  if (blocked !== undefined) return refuse("agy-gate-quota-blocked", blocked);
  const queuedAtMs = now(), pid = deps.ownerPid ?? process.pid;
  queueSeq += 1;
  const reservation: AgyCageGateReservation = { id: `${pid}-${queuedAtMs}-${queueSeq}`, pid, lane: deps.lane ?? "agy", queuedAtMs };
  try {
    store.putReservation(reservation);
    for (;;) {
      if (options.signal?.aborted === true) {
        store.dropReservation(reservation.id);
        return refuse("agy-gate-cancelled", `admission cancelled after ${now() - queuedAtMs} ms`);
      }
      reconcileAgyCageGate(deps, reservation.id);
      const ahead = store.listReservations().some((other) => other.id !== reservation.id
        && (other.queuedAtMs < queuedAtMs || (other.queuedAtMs === queuedAtMs && other.id < reservation.id)));
      if (!ahead) {
        for (let index = 1; index <= AGY_CAGE_GATE_MAX_SLOTS; index += 1) {
          const slot = store.takeSlot(index);
          if (!slot) continue;
          store.dropReservation(reservation.id);
          return { ok: true, lease: { id: reservation.id, lane: reservation.lane, slot, waitedMs: now() - queuedAtMs } };
        }
      }
      if (now() - queuedAtMs >= waitMs) {
        store.dropReservation(reservation.id);
        return refuse("agy-gate-wait-timeout", `no AGY slot within ${waitMs} ms (fleet cap ${AGY_CAGE_GATE_MAX_SLOTS})`);
      }
      await sleep(pollMs);
    }
  } catch (error) {
    store.dropReservation(reservation.id);
    return refuse("agy-gate-unavailable", `shared fleet gate failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Release the shared slot; a terminal path calls this exactly once (idempotent). */
export function releaseAgyCageRun(deps: AgyCageGateDeps, lease: AgyCageGateLease): void {
  deps.store?.dropSlot(lease.slot); deps.store?.dropReservation(lease.id);
}

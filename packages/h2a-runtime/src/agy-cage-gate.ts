/**
 * Shared fleet gate for AGY-CAGE-01 (ARCH.md sections 3 and 4).
 *
 * The fleet's live AGY cap is `janitor/agy-gate.sh`: AGY_MAX_PARALLEL (6) slot files
 * `slot-<n>.lock` under `$XDG_RUNTIME_DIR/agy-gate`, each held with flock(2) for the whole
 * run and freed on exit, with a FIFO among waiters. This module speaks that SAME mechanism,
 * so wrapper-issued and native h2a AGY executions share ONE cap of six instead of two
 * independent counters that would allow twelve (ARCH.md section 4). Node has no flock
 * binding: the lock is taken on an inherited fd by `flock(1)` (the same primitive as
 * `trust-cli.ts`), so the kernel keeps exclusivity and a dead holder releases its slot.
 *
 * Execution stays dark: nothing dispatches through this module until C6.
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
  takeSlot(index: number): AgyCageGateSlot | undefined;
  dropSlot(slot: AgyCageGateSlot): void;
  listReservations(): readonly AgyCageGateReservation[];
  putReservation(reservation: AgyCageGateReservation): void;
  dropReservation(id: string): void;
  readControl(name: "quota-block"): string | undefined;
};
export type AgyCageGateRefusalCode = "agy-gate-unavailable" | "agy-gate-quota-blocked" | "agy-gate-wait-timeout" | "agy-gate-cancelled";
export type AgyCageGateLease = { readonly id: string; readonly lane: string; readonly slot: AgyCageGateSlot; readonly waitedMs: number };
export type AgyCageGateAdmission =
  | { readonly ok: true; readonly lease: AgyCageGateLease }
  | { readonly ok: false; readonly code: AgyCageGateRefusalCode; readonly reason: string };
export type AgyCageGateDeps = {
  readonly store: AgyCageGateStore;
  readonly lane?: string;
  readonly ownerPid?: number;
  readonly now?: () => number;
  readonly isAlive?: (pid: number) => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly pollMs?: number;
  readonly waitMs?: number;
};

/** `$XDG_RUNTIME_DIR/agy-gate`, the directory the wrapper already coordinates on. */
export function resolveAgyCageGateDir(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  throw new Error("agy-cage-gate: not implemented");
}

export function createAgyCageGateStore(gateDir: string, opts: { readonly flockTool?: string } = {}): AgyCageGateStore {
  throw new Error("agy-cage-gate: not implemented");
}

/** Reclaim queue entries whose holder process is CONFIRMED gone; a live waiter keeps its place. */
export function reconcileAgyCageGate(deps: AgyCageGateDeps): readonly string[] {
  throw new Error("agy-cage-gate: not implemented");
}

/** FIFO admission on the shared six slots: take a free slot, or wait as a counted reservation. */
export async function admitAgyCageRun(deps: AgyCageGateDeps, options: { readonly signal?: AbortSignal } = {}): Promise<AgyCageGateAdmission> {
  throw new Error("agy-cage-gate: not implemented");
}

/** Release the shared slot; a terminal path calls this exactly once (idempotent). */
export function releaseAgyCageRun(deps: AgyCageGateDeps, lease: AgyCageGateLease): void {
  throw new Error("agy-cage-gate: not implemented");
}

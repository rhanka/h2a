/**
 * `account-state.json`: the last observations per account, kept on the station so that "exhausted until
 * 10 December 06:06" survives the session that saw it.
 *
 * Staging area of `@sentropic/pane-core/node` (fleet). Free of h2a: the host supplies the path, in the
 * directory of agy's quota file, which this file generalizes (mode 0600, atomic write).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AccountObservationV1, AccountSignal } from "../account.js";

export const AGY_QUOTA_FILE_SOURCE = "agy-quota-file";
const SIGNALS: readonly string[] = ["usage", "limit", "success", "cooldown", "reauth_required", "banned", "cleared", "usable"] satisfies readonly AccountSignal[];
const isTime = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const parsed = (path: string): Record<string, unknown> | undefined => {
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { return undefined; }
};

function observationOf(value: unknown): AccountObservationV1 | undefined {
  const entry = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
  if (!entry || typeof entry.key !== "string" || !SIGNALS.includes(entry.signal as string) || !isTime(entry.observedAt)
    || typeof entry.source !== "string" || typeof entry.evidenceRef !== "string") return undefined;
  return {
    key: entry.key, signal: entry.signal as AccountSignal, observedAt: entry.observedAt, source: entry.source, evidenceRef: entry.evidenceRef,
    ...(typeof entry.window === "string" ? { window: entry.window } : {}),
    ...(typeof entry.usedPercent === "number" && Number.isFinite(entry.usedPercent) ? { usedPercent: entry.usedPercent } : {}),
    ...(isTime(entry.resetsAt) ? { resetsAt: entry.resetsAt } : {}),
  };
}

/** What the file holds. A missing, unreadable or foreign file is no observation: availability is never invented. */
export function readAccountObservations(path: string): AccountObservationV1[] {
  const file = parsed(path);
  if (file?.schemaVersion !== 1 || !Array.isArray(file.observations)) return [];
  return file.observations.flatMap((value) => observationOf(value) ?? []);
}

/** Latest observation per account, signal, source and window. A full window and one with room are kept apart: `reduceAccount` then reads the file as it reads the whole history. */
export function mergeAccountObservations(kept: readonly AccountObservationV1[], fresh: readonly AccountObservationV1[]): AccountObservationV1[] {
  const slots = new Map<string, AccountObservationV1>();
  for (const seen of [...kept, ...fresh]) {
    const slot = [seen.key, seen.signal, seen.source, seen.window ?? "", seen.signal === "usage" && (seen.usedPercent ?? 0) >= 100].join("\u001f");
    const held = slots.get(slot);
    if (!held || Date.parse(seen.observedAt) >= Date.parse(held.observedAt)) slots.set(slot, seen);
  }
  return [...slots.values()];
}

/** Merges fresh observations into the file: private directory, mode 0600, written beside then renamed. */
export function recordAccountObservations(path: string, fresh: readonly AccountObservationV1[]): AccountObservationV1[] {
  const observations = mergeAccountObservations(readAccountObservations(path), fresh);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, observations }), { mode: 0o600 });
  renameSync(temporary, path);
  return observations;
}

/** agy's own quota file (`agy-claude-quota.json`) read as a source: `exhausted` is a limit, with its reset when stored. */
export function agyQuotaFileObservations(path: string): AccountObservationV1[] {
  const file = parsed(path);
  if (file?.status !== "exhausted" || !isTime(file.observedAt)) return [];
  return [{ key: "unknown", signal: "limit", observedAt: file.observedAt, source: AGY_QUOTA_FILE_SOURCE, evidenceRef: path, ...(isTime(file.resetsAt) ? { resetsAt: file.resetsAt } : {}) }];
}

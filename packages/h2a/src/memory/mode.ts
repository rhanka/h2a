/** Optional memory mode of a launch: `off` by default, `engram` on request. */
import type { SessionCallerRefV1 } from "./binding.js";

export const MEMORY_MODES = ["off", "engram"] as const;
export type MemoryMode = (typeof MEMORY_MODES)[number];

export function parseMemoryMode(value: unknown): MemoryMode {
  if (value === undefined) return "off";
  if (!(MEMORY_MODES as readonly unknown[]).includes(value)) throw new Error(`'memory' must be ${MEMORY_MODES.join("|")}`);
  return value as MemoryMode;
}

/** Startup recall bounds: results searched, results fetched, bytes appended. */
export const RECALL_MAX_RESULTS = 8;
export const RECALL_MAX_DETAILS = 4;
export const RECALL_MAX_BYTES = 4_096;

export type MemoryUnavailableReason =
  | "memory-service-not-bound"
  | "memory-service-unavailable"
  | "memory-timeout"
  | "memory-binding-unavailable"
  | "memory-enrollment-absent"
  | "memory-response-invalid"
  /** The launching CLI could not reach the authenticated central. */
  | "memory-central-unreachable"
  /** This process is not the session that was launched with this association. */
  | "memory-session-unverified"
  /** No valid signed mandate grants the write to this session: capture is disabled. */
  | "memory-authority-absent"
  /** The host refused the mandate it was sent: a new one is needed. */
  | "memory-authority-refused"
  /** The engine accepts no write under this idempotency key. */
  | "memory-idempotency-key-invalid"
  /** The cited source could not be read back, or its digest differs. */
  | "memory-citation-unverified"
  | "memory-purpose-unapproved";

/** A short machine code, or nothing: free text from the service is never reported. */
export function codeOf(error: unknown): string | undefined {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(code) ? code : undefined;
}

/** Memory cannot be used. The launch goes on without it and reports `reason`. */
export class MemoryUnavailableError extends Error {
  constructor(readonly reason: MemoryUnavailableReason, readonly code?: string) {
    super(code ? `${reason} (${code})` : reason);
    this.name = "MemoryUnavailableError";
  }
}

export interface MemoryRecallSummary {
  /** Results returned by the provider, at most eight. */
  readonly results: number;
  /** Results delivered with their text, at most four. */
  readonly details: number;
  /** Results not delivered: removed since the search, or over the byte budget. */
  readonly omitted: number;
  /** Exact UTF-8 size of what was appended to the brief. */
  readonly bytes: number;
}

export type MemoryReport =
  | {
      readonly requested: "engram"; readonly effective: "engram"; readonly session: SessionCallerRefV1;
      /** Absent when the launch carries no brief: there is nothing to search for. */
      readonly recall?: MemoryRecallSummary;
    }
  | { readonly requested: "engram"; readonly effective: "unavailable"; readonly reason: MemoryUnavailableReason; readonly code?: string };

/**
 * Claude account probe: the transcript record `error: rate_limit` carries `quotaLimits`, which names the
 * window that refused the turn and its reset. A completed turn is the success that lifts it.
 *
 * Staging area of `@sentropic/pane-core` (fleet). Pure and browser-safe: the caller supplies the
 * transcript text (a tail is enough), the probe reads evidence Claude already wrote and calls no provider.
 */
import type { AccountObservationV1 } from "./account.js";

export const CLAUDE_TRANSCRIPT_SOURCE = "claude-transcript";
const record = (value: unknown): Record<string, unknown> | undefined =>
  (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined);

/** `five_hour`, `weekly` for `seven_day`; any other provider type keeps its own name: it may be a distinct window. */
export function claudeWindowKind(rateLimitType: string): string {
  return rateLimitType === "seven_day" ? "weekly" : rateLimitType;
}

/**
 * Latest reading of a transcript: one `limit` observation per window whose `quotaLimits.status` is
 * `rejected`, with its reset, and the last completed turn as a `success`. Claude names no account in the
 * record, so the key stays `unknown` until the seat home binds it. A rate limit without `quotaLimits`
 * is not read: it gives neither a window nor a reset.
 */
export function claudeAccountObservations(transcript: string, evidenceRef: string): AccountObservationV1[] {
  const limits = new Map<string, AccountObservationV1>();
  let success: AccountObservationV1 | undefined;
  for (const line of transcript.split("\n")) {
    if (!line.includes('"assistant"')) continue;
    let entry: Record<string, unknown> | undefined;
    try { entry = record(JSON.parse(line)); } catch { continue; } // A tail may start mid-line.
    const observedAt = entry?.timestamp;
    if (!entry || entry.type !== "assistant" || typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) continue;
    const base = { key: "unknown", observedAt, source: CLAUDE_TRANSCRIPT_SOURCE, evidenceRef: `${evidenceRef}#${observedAt}` };
    const quota = record(entry.quotaLimits);
    const stop = record(entry.message)?.stop_reason;
    if (entry.error === "rate_limit" && quota?.status === "rejected") {
      const window = typeof quota.rateLimitType === "string" && quota.rateLimitType ? claudeWindowKind(quota.rateLimitType) : undefined;
      const resetsAt = typeof quota.resetsAt === "number" && Math.abs(quota.resetsAt) < 8.64e12 ? new Date(quota.resetsAt * 1000).toISOString() : undefined;
      limits.set(window ?? "", { ...base, signal: "limit", ...(window ? { window } : {}), ...(resetsAt ? { resetsAt } : {}) });
    } else if (entry.error === undefined && entry.isApiErrorMessage !== true && (stop === "end_turn" || stop === "tool_use")) {
      success = { ...base, signal: "success" };
    }
  }
  return success ? [...limits.values(), success] : [...limits.values()];
}

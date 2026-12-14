/**
 * Codex account probe: quota windows from the rollout `token_count` record, the limit sentence as fallback.
 *
 * Staging area of `@sentropic/pane-core` (fleet). Pure and browser-safe: the caller supplies the
 * rollout text (a tail is enough), the probe reads evidence Codex already wrote and calls no provider.
 */
import type { AccountObservationV1 } from "./account.js";

export const CODEX_ROLLOUT_SOURCE = "codex-rollout";
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const record = (value: unknown): Record<string, unknown> | undefined =>
  (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined);

/** `five_hour`, `weekly`, else the window length in minutes. */
export function windowKindOfMinutes(minutes: number): string {
  return minutes === 300 ? "five_hour" : minutes === 10_080 ? "weekly" : `${minutes}m`;
}

/** `… try again at Dec 10th, 2026 6:06 AM.`: Codex prints the reset in station-local time. Undefined when no time is given. */
export function codexLimitResetOf(message: string): string | undefined {
  const found = /try again at ([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}):(\d{2})\s*([ap])m/i.exec(message);
  const month = MONTHS.indexOf(found?.[1]?.toLowerCase() ?? "");
  if (!found || month < 0) return undefined;
  const hour = (Number(found[4]) % 12) + (found[6]!.toLowerCase() === "p" ? 12 : 0);
  return new Date(Number(found[3]), month, Number(found[2]), hour, Number(found[5])).toISOString();
}

/**
 * Latest reading of a rollout: one `usage` observation per window of the last `token_count` that carries
 * `rate_limits`, keyed by its `limit_id`. A later limit sentence is added only when those windows do not
 * already show 100 %: it is the fallback, with the reset the sentence gives, or none.
 */
export function codexAccountObservations(rollout: string, evidenceRef: string): AccountObservationV1[] {
  let usage: AccountObservationV1[] = [];
  let limit: AccountObservationV1 | undefined;
  for (const line of rollout.split("\n")) {
    if (!line.includes('"rate_limits"') && !line.includes("usage_limit_exceeded") && !/usage limit/i.test(line)) continue;
    let entry: Record<string, unknown> | undefined;
    try { entry = record(JSON.parse(line)); } catch { continue; } // A tail may start mid-line.
    const payload = record(entry?.payload);
    const observedAt = entry?.timestamp;
    if (!payload || typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) continue;
    const base = { observedAt, source: CODEX_ROLLOUT_SOURCE, evidenceRef: `${evidenceRef}#${observedAt}` };
    const limits = record(payload.rate_limits);
    const error = record(payload.error);
    if (payload.type === "token_count" && limits) {
      const key = typeof limits.limit_id === "string" && limits.limit_id ? limits.limit_id : "unknown";
      const windows = [record(limits.primary), record(limits.secondary)].flatMap((window): AccountObservationV1[] => {
        if (typeof window?.used_percent !== "number" || typeof window.window_minutes !== "number") return [];
        const resetsAt = typeof window.resets_at === "number" && Math.abs(window.resets_at) < 8.64e12 ? new Date(window.resets_at * 1000).toISOString() : undefined;
        return [{ key, signal: "usage", ...base, window: windowKindOfMinutes(window.window_minutes), usedPercent: window.used_percent, ...(resetsAt ? { resetsAt } : {}) }];
      });
      if (windows.length > 0) usage = windows;
    } else if (typeof error?.message === "string" && (error.codex_error_info === "usage_limit_exceeded" || /usage limit/i.test(error.message))) {
      const resetsAt = codexLimitResetOf(error.message);
      limit = { key: usage[0]?.key ?? "unknown", signal: "limit", ...base, ...(resetsAt ? { resetsAt } : {}) };
    }
  }
  const covered = limit !== undefined && usage.length > 0
    && (Date.parse(limit.observedAt) < Date.parse(usage[0]!.observedAt) || usage.some((reading) => (reading.usedPercent ?? 0) >= 100));
  return limit && !covered ? [...usage, limit] : usage;
}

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

/** `probe`: the rollout text and the timezone of the station that ran Codex; `timeZone` is an IANA name. */
export type CodexProbeOptions = Readonly<{ timeZone?: string }>;
const formatters = new Map<string, Intl.DateTimeFormat | null>();

/** Whether `zone` is a timezone this runtime knows; a name it refuses gives no reset rather than a guessed one. */
function formatterOf(zone: string): Intl.DateTimeFormat | undefined {
  const cached = formatters.get(zone);
  if (cached !== undefined) return cached ?? undefined;
  let formatter: Intl.DateTimeFormat | null = null;
  try { formatter = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }); } catch { formatter = null; }
  formatters.set(zone, formatter);
  return formatter ?? undefined;
}

/** The wall clock `at` shows in `zone`, as `[year, month, day, hour, minute]`; undefined when `zone` is not known. */
function wallClockOf(at: number, zone: string): [number, number, number, number, number] | undefined {
  const formatter = formatterOf(zone);
  // Parts come in the locale's order, so they are read by name: `era` would sort before the numeric fields.
  const part = (name: Intl.DateTimeFormatPartTypes): number | undefined => {
    const value = formatter?.formatToParts(new Date(at)).find((entry) => entry.type === name)?.value;
    return value === undefined ? undefined : Number(value);
  };
  const [year, month, day, hour, minute] = [part("year"), part("month"), part("day"), part("hour"), part("minute")];
  if (year === undefined || month === undefined || day === undefined || hour === undefined || minute === undefined) return undefined;
  return [year, month, day, hour, minute];
}

/** The instant `wall` names in `zone`, or undefined when that clock time does not exist there (a spring-forward gap). */
function instantOf(wall: readonly [number, number, number, number, number], zone: string): string | undefined {
  const wallMs = Date.UTC(wall[0]!, wall[1]! - 1, wall[2]!, wall[3]!, wall[4]!);
  let at = wallMs;
  for (let pass = 0; pass < 3; pass += 1) {
    const shown = wallClockOf(at, zone);
    if (!shown) return undefined;
    // `shown - at` is the zone's offset (wall clock it displays, minus the instant): the instant that shows
    // `wall` is therefore this offset away from the wall clock read as UTC, not the other way round.
    const offset = Date.UTC(shown[0], shown[1] - 1, shown[2], shown[3], shown[4]) - at;
    if (offset === 0) break;
    at = wallMs - offset;
  }
  const shown = wallClockOf(at, zone);
  return shown && shown.every((value, index) => value === wall[index]) ? new Date(at).toISOString() : undefined;
}

/**
 * `… try again at Dec 10th, 2026 6:06 AM.`: Codex prints the reset in station-local time, with no offset, so the
 * caller passes the station's timezone. Undefined when no time is given, when no timezone is given, or when the
 * timezone is unknown: a wall clock read in the wrong zone is a wrong reset, and an unknown reset is the honest one.
 */
export function codexLimitResetOf(message: string, timeZone?: string): string | undefined {
  const found = /try again at ([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? (\d{1,2}):(\d{2})\s*([ap])m/i.exec(message);
  const month = MONTHS.indexOf(found?.[1]?.toLowerCase() ?? "");
  if (!found || month < 0 || !timeZone) return undefined;
  const hour = (Number(found[4]) % 12) + (found[6]!.toLowerCase() === "p" ? 12 : 0);
  return instantOf([Number(found[3]), month + 1, Number(found[2]), hour, Number(found[5])], timeZone);
}

/**
 * Latest reading of a rollout: one `usage` observation per window of the last `token_count` that carries
 * `rate_limits`, keyed by its `limit_id`. A later limit sentence is added only when those windows do not
 * already show 100 %: it is the fallback, with the reset the sentence gives in the station's timezone, or none.
 * `resets_at` is a measured instant and always wins over the sentence.
 */
export function codexAccountObservations(rollout: string, evidenceRef: string, options: CodexProbeOptions = {}): AccountObservationV1[] {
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
      // A reset already measured for every window held: the sentence's station-local time must not override it.
      const measured = usage.length > 0 && usage.every((reading) => reading.resetsAt !== undefined) ? usage[0]!.resetsAt : undefined;
      const resetsAt = measured ?? codexLimitResetOf(error.message, options.timeZone);
      limit = { key: usage[0]?.key ?? "unknown", signal: "limit", ...base, ...(resetsAt ? { resetsAt } : {}) };
    }
  }
  const covered = limit !== undefined && usage.length > 0
    && (Date.parse(limit.observedAt) < Date.parse(usage[0]!.observedAt) || usage.some((reading) => (reading.usedPercent ?? 0) >= 100));
  return limit && !covered ? [...usage, limit] : usage;
}

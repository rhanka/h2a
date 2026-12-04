/**
 * agy account probe: the provider diagnostics agy prints on its output. A quota refusal names its pool
 * and a relative reset; a 403 disablement is a ban.
 *
 * Staging area of `@sentropic/pane-core` (fleet). Pure and browser-safe: the caller supplies the output
 * text (a pty screen or a log tail) and the time it was produced; nothing here calls a provider.
 */
import type { AccountObservationV1 } from "./account.js";

export const AGY_OUTPUT_SOURCE = "agy-output";
/** Provider diagnostics only, anchored at the line start: prose that mentions a quota or a 429 is not evidence. */
const DIAGNOSTIC = /^\s*(?:AGY_ERROR\s*:?\s*\{|(?:API )?error\s*:)/i;
const UNIT_MS: Readonly<Record<string, number>> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const parses = (text: string): boolean => { try { JSON.parse(text); return true; } catch { return false; } };

/** `Resets in 3d2h`, counted from the time the output was produced. Undefined when the diagnostic gives no delay. */
export function agyResetOf(diagnostic: string, producedAt: number): string | undefined {
  const delay = /Resets in\s+((?:\d+(?:\.\d+)?\s*[dhms]\s*)+)/i.exec(diagnostic)?.[1];
  if (!delay) return undefined;
  let ms = 0;
  for (const part of delay.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(part[1]) * (UNIT_MS[part[2]!.toLowerCase()] ?? 0);
  return Number.isFinite(ms) && ms < 8.64e15 - producedAt ? new Date(producedAt + ms).toISOString() : undefined;
}

/**
 * Latest reading of an agy output. Both spellings are read, `AGY_ERROR {…}` and `AGY_ERROR: {…}`, and the
 * plain `error: Individual quota reached` line that carries no 429. One `limit` observation per pool the
 * provider names (`individual`, `third_party`), with its reset when a delay is given. The disablement
 * line (`PERMISSION_DENIED`, code 403, service disabled) gives `banned`. agy names no account: the key
 * stays `unknown` until the seat home binds it.
 */
export function agyAccountObservations(output: string, producedAt: number, evidenceRef: string): AccountObservationV1[] {
  const lines = output.split(/\r?\n/);
  const limits = new Map<string, AccountObservationV1>();
  let banned: AccountObservationV1 | undefined;
  for (let index = 0; index < lines.length; index++) {
    let text = lines[index]!;
    if (!DIAGNOSTIC.test(text)) continue;
    const base = { key: "unknown", observedAt: new Date(producedAt).toISOString(), source: AGY_OUTPUT_SOURCE, evidenceRef: `${evidenceRef}#L${index + 1}` };
    let structured = /AGY_ERROR\s*:?\s*(\{.*)/i.exec(text)?.[1];
    if (structured !== undefined) {
      // A screen capture breaks the JSON at the column width: rejoin up to the next diagnostic, and
      // read nothing from a chunk that stays partial.
      let end = index;
      while (!parses(structured) && lines[end + 1] !== undefined && !DIAGNOSTIC.test(lines[end + 1]!)) structured += lines[++end]!;
      if (!parses(structured)) continue;
      text = structured;
      index = end;
    }
    if (/PERMISSION_DENIED/.test(text) && /\b403\b/.test(text) && /has been disabled|Terms of Service/i.test(text)) {
      banned = { ...base, signal: "banned" };
    } else if (/quota (?:reached|exceeded)|RESOURCE_EXHAUSTED|\b429\b/i.test(text)) {
      const window = /individual quota/i.test(text) ? "individual" : /third-party quota/i.test(text) ? "third_party" : undefined;
      const resetsAt = agyResetOf(text, producedAt);
      limits.set(window ?? "", { ...base, signal: "limit", ...(window ? { window } : {}), ...(resetsAt ? { resetsAt } : {}) });
    }
  }
  return banned ? [...limits.values(), banned] : [...limits.values()];
}

/**
 * Vibe and Muse account probe: the limit line on the pty screen. Neither CLI writes a quota window h2a
 * has verified, so the line gives `exhausted` with an unknown reset and a window named `source-gap`.
 *
 * Staging area of `@sentropic/pane-core` (fleet). Pure and browser-safe: the caller supplies the screen
 * text and the time it was captured; nothing here calls a provider.
 */
import type { AccountObservationV1 } from "./account.js";

export const PTY_SCREEN_SOURCE = "pty-screen";
/** The window kind of an account whose provider window no source gives yet. */
export const SOURCE_GAP_WINDOW = "source-gap";
/**
 * The limit line each CLI prints when it refuses the turn: « You have hit your usage limit » / « You've hit your
 * weekly limit », or the CLI's own error form (`Error: rate limit exceeded`). It is anchored at the start of the
 * line, so a provider sentence about the API (`the rate limit reached by the API`) is no account evidence; and
 * `limit` is never read alone, it always follows the account's own noun (« your weekly limit », « usage limit »).
 * `rate limit reached|exceeded` is refused when an `for … by …` follows: that is the provider's report, not the CLI.
 */
const PTY_LIMIT = /^(?:error[:\s]+)?(?:(?:you have hit|you(?:'|’)?ve hit)\s+your\s+(?:[\w-]+[\s-]+){1,3}limit\b|usage limit reached\b|rate limit (?:reached|exceeded)\b(?!\s+(?:for|by)\b)|quota (?:exceeded|exhausted)\b|insufficient (?:credits|quota)\b)/i;

/** `tail`: the end of the real screen that showed the line, kept so a station can save it as the first measured sample. */
export type PtyLimitReadingV1 = Readonly<{ observation: AccountObservationV1; tail: string }>;

/**
 * Reads the end of a pty screen: a limit refuses the turn, so its line sits in the last `lastLines` lines.
 * Older lines are not read; a quoted error further up the scrollback is not evidence.
 */
export function ptyLimitReading(screen: string, capturedAt: number, evidenceRef: string, lastLines = 12): PtyLimitReadingV1 | undefined {
  const lines = screen.split(/\r?\n/).map((line) => line.trimEnd());
  while (lines.length > 0 && lines.at(-1) === "") lines.pop();
  const from = Math.max(0, lines.length - lastLines);
  const index = lines.findIndex((line, position) => position >= from && PTY_LIMIT.test(line));
  if (index < 0) return undefined;
  return {
    observation: { key: "unknown", signal: "limit", window: SOURCE_GAP_WINDOW, observedAt: new Date(capturedAt).toISOString(), source: PTY_SCREEN_SOURCE, evidenceRef: `${evidenceRef}#L${index + 1}` },
    tail: lines.slice(Math.max(0, lines.length - 40)).join("\n"),
  };
}

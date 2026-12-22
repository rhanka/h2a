/**
 * History on demand in the pane (pane display, subject 2), and the launch
 * card of a starting CLI (subject 3): the pure parts drawn by the station in
 * the session area. Nothing here reaches the session: these frames are
 * painted locally, the session never receives a byte from them.
 */
import { findUrls, plainRow } from "@sentropic/cluster-mesh/workstation/terminal";

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

/** Lines the history viewport moves per wheel notch. */
export const HISTORY_WHEEL_LINES = 3;

export type HistoryViewportCommand =
  | Readonly<{ kind: "scroll"; lines: number }>
  | Readonly<{ kind: "page"; pages: number }>
  | Readonly<{ kind: "top" }>
  | Readonly<{ kind: "close" }>
  | Readonly<{ kind: "pour" }>
  /** A mouse event that is not a wheel notch: the station decides. */
  | Readonly<{ kind: "mouse"; raw: string; button: number; x: number; y: number; release: boolean }>
  /** A focus report of the outer terminal: the viewport stays as it is. */
  | Readonly<{ kind: "focus"; raw: string }>
  /** Anything else: the viewport closes and the bytes go their usual way. */
  | Readonly<{ kind: "other"; raw: string }>;

const SGR_MOUSE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const KEYS: ReadonlyArray<readonly [string, HistoryViewportCommand]> = [
  ["\x1b[5;2~", { kind: "page", pages: -1 }],
  ["\x1b[6;2~", { kind: "page", pages: 1 }],
  ["\x1b[5~", { kind: "page", pages: -1 }],
  ["\x1b[6~", { kind: "page", pages: 1 }],
  ["\x1b[1;2A", { kind: "scroll", lines: -1 }],
  ["\x1b[1;2B", { kind: "scroll", lines: 1 }],
  ["\x1b[A", { kind: "scroll", lines: -1 }],
  ["\x1bOA", { kind: "scroll", lines: -1 }],
  ["\x1b[B", { kind: "scroll", lines: 1 }],
  ["\x1bOB", { kind: "scroll", lines: 1 }],
  ["\x1b[H", { kind: "top" }],
  ["\x1bOH", { kind: "top" }],
  ["\x1b[1~", { kind: "top" }],
  ["\x1b[F", { kind: "close" }],
  ["\x1bOF", { kind: "close" }],
  ["\x1b[4~", { kind: "close" }],
  ["k", { kind: "scroll", lines: -1 }],
  ["j", { kind: "scroll", lines: 1 }],
  ["g", { kind: "top" }],
  ["G", { kind: "close" }],
  ["q", { kind: "close" }],
  ["v", { kind: "pour" }],
  ["V", { kind: "pour" }],
];

/** Commands of one input chunk received while the viewport is open. */
export function parseHistoryViewportInput(chunk: string): HistoryViewportCommand[] {
  const out: HistoryViewportCommand[] = [];
  let rest = chunk;
  if (rest === "\x1b") return [{ kind: "close" }];
  while (rest.length > 0) {
    const mouse = SGR_MOUSE.exec(rest);
    if (mouse) {
      const button = Number(mouse[1]);
      const x = Number(mouse[2]);
      const y = Number(mouse[3]);
      const release = mouse[4] === "m";
      if ((button & 64) !== 0 && (button & 32) === 0) {
        out.push({ kind: "scroll", lines: (button & 1) === 0 ? -HISTORY_WHEEL_LINES : HISTORY_WHEEL_LINES });
      } else {
        out.push({ kind: "mouse", raw: mouse[0], button, x, y, release });
      }
      rest = rest.slice(mouse[0].length);
      continue;
    }
    if (rest.startsWith("\x1b[I") || rest.startsWith("\x1b[O")) {
      out.push({ kind: "focus", raw: rest.slice(0, 3) });
      rest = rest.slice(3);
      continue;
    }
    const key = KEYS.find(([bytes]) => rest.startsWith(bytes));
    if (key) {
      out.push(key[1]);
      rest = rest.slice(key[0].length);
      continue;
    }
    out.push({ kind: "other", raw: rest });
    break;
  }
  return out;
}

/** True when a chunk is a key that opens the history viewport (PgUp). */
export function opensHistoryViewport(chunk: string, shiftOnly: boolean): boolean {
  if (chunk === "\x1b[5;2~") return true;
  return !shiftOnly && chunk === "\x1b[5~";
}

// Same characters as the URLs `findUrls` reads.
const URL_CHARS = "[^\\s<>\"'`\\x00-\\x1f\\x7f-\\x9f─-▟]";
const URL_AT_END = new RegExp(`\\b(?:https?|file)://${URL_CHARS}*$`, "iu");
const URL_CHAR_FIRST = new RegExp(`^${URL_CHARS}`, "u");

/**
 * Rows that continue a plain URL cut by the width of the row above. History
 * pages do not say which rows were wrapped: a URL that reaches the last column
 * is taken as continued by the next row.
 */
export function urlContinuationRows(lines: ReadonlyArray<string | undefined>, cols: number): boolean[] {
  let above = "";
  return lines.map((line) => {
    const row = line === undefined ? "" : plainRow(line);
    const continued = URL_AT_END.test(above) && URL_CHAR_FIRST.test(row);
    above = displayWidth(row) >= cols ? (continued ? above : "") + row : "";
    return continued;
  });
}

/** `url`, read in the view, with the end that the bottom of the view hides. */
export function completeCutUrl(
  url: string,
  view: ReadonlyArray<string | undefined>,
  below: ReadonlyArray<string | undefined>,
  cols: number,
): string {
  const lines = [...view, ...below];
  const continued = urlContinuationRows(lines, cols);
  if (continued[view.length] !== true) return url;
  let from = view.length - 1;
  while (continued[from] === true) from -= 1;
  let to = view.length + 1;
  while (continued[to] === true) to += 1;
  const text = (end: number): string => lines.slice(from, end).map((line) => plainRow(line ?? "")).join("");
  const cut = findUrls(text(view.length)).at(-1);
  if (cut?.url !== url) return url;
  return findUrls(text(to)).find((match) => match.start === cut.start)?.url ?? url;
}

export type HistoryViewportLabels = Readonly<{
  /** "History {from}–{to} of {total} · …", already formatted. */
  footer: string;
  loading: string;
}>;

/**
 * One frame of the viewport: `viewRows` lines of the combined history and
 * screen, then the footer on the last row. Rows are overwritten in place,
 * inside synchronized output. A row that continues a URL is not positioned:
 * it wraps, so the URL stays one link.
 */
export function historyViewportFrame(options: {
  lines: ReadonlyArray<string | undefined>;
  rows: number;
  cols: number;
  footer: string;
  loading: string;
}): string {
  const viewRows = Math.max(1, options.rows - 1);
  const continued = urlContinuationRows(options.lines, options.cols);
  let out = `${SYNC_BEGIN}\x1b[0m\x1b[?7h`;
  for (let r = 0; r < viewRows; r += 1) {
    const line = options.lines[r];
    out += `${continued[r] === true ? "" : `\x1b[${r + 1};1H`}${line ?? `\x1b[2m${clip(options.loading, options.cols)}\x1b[0m\x1b[K`}`;
  }
  out += `\x1b[${options.rows};1H\x1b[0;7m${pad(options.footer, options.cols)}\x1b[0m${SYNC_END}`;
  return out;
}

/** Display width of plain text (wide East Asian and emoji count two). */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charWidth(ch);
  return width;
}

function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (cp >= 0x300 && cp <= 0x36f) return 0;
  if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Plain text cut to `cols` columns (an ellipsis marks the cut). */
export function clip(text: string, cols: number): string {
  if (displayWidth(text) <= cols) return text;
  let out = "";
  let width = 0;
  for (const ch of text) {
    const w = charWidth(ch);
    if (width + w > cols - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

/** Plain text cut or padded to exactly `cols` columns. */
export function pad(text: string, cols: number): string {
  const cut = clip(text, cols);
  return cut + " ".repeat(Math.max(0, cols - displayWidth(cut)));
}

/** Last non-empty lines of a screen, as plain text (the launch card preview). */
export function lastTextLines(rows: readonly string[], count: number): string[] {
  const text = rows.map(plainRow);
  let end = text.length;
  while (end > 0 && text[end - 1]!.trim() === "") end -= 1;
  const out: string[] = [];
  for (let i = end - 1; i >= 0 && out.length < count; i -= 1) {
    const line = text[i]!;
    if (line.trim() === "") continue;
    out.unshift(line);
  }
  return out;
}

const SPINNER = ["◐", "◓", "◑", "◒"];

export type LaunchCardLabels = Readonly<{
  /** "{session} is starting", already formatted. */
  title: string;
  /** "Last lines". */
  lastLines: string;
  /** "Enter: show it live now". */
  hint: string;
  /** "nothing printed yet". */
  empty: string;
}>;

/**
 * The launch card of a starting CLI: its name, the time elapsed, its last
 * lines in plain text and how to show it live. Painted in place, every row
 * of the session area overwritten (no blank screen in between).
 */
export function launchCardFrame(options: {
  rows: number;
  cols: number;
  elapsedMs: number;
  preview: readonly string[];
  labels: LaunchCardLabels;
  locale: string;
}): string {
  const { rows, cols, labels } = options;
  const seconds = (options.elapsedMs / 1000).toFixed(1);
  const elapsed = `${options.locale.startsWith("fr") ? seconds.replace(".", ",") : seconds} s`;
  const spin = SPINNER[Math.floor(options.elapsedMs / 250) % SPINNER.length]!;
  const content: string[] = [
    "",
    `  \x1b[1m${spin} ${clip(labels.title, Math.max(1, cols - 14))}\x1b[0m  \x1b[2m${elapsed}\x1b[0m`,
    "",
    `  \x1b[2m${clip(labels.lastLines, Math.max(1, cols - 4))}\x1b[0m`,
  ];
  const preview = options.preview.length > 0 ? options.preview : [labels.empty];
  for (const line of preview) content.push(`  \x1b[2m│\x1b[0m ${clip(line, Math.max(1, cols - 5))}`);
  content.push("", `  \x1b[36m${clip(labels.hint, Math.max(1, cols - 4))}\x1b[0m`);
  let out = `${SYNC_BEGIN}\x1b[0m`;
  for (let r = 0; r < rows; r += 1) {
    out += `\x1b[${r + 1};1H${content[r] ?? ""}\x1b[0m\x1b[K`;
  }
  out += `\x1b[2;3H${SYNC_END}`;
  return out;
}

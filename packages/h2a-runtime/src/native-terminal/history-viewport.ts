/**
 * History on demand in the pane (pane display, subject 2), and the launch
 * card of a starting CLI (subject 3): the pure parts drawn by the station in
 * the session area. Nothing here reaches the session: these frames are
 * painted locally, the session never receives a byte from them.
 */
import { HistoryRender, plainRow, type HeadlessCtor, type HeadlessTerminal } from "@sentropic/cluster-mesh/workstation/terminal";
import type { ParsedSgrMouseEvent } from "./panel-input.js";

const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";

/** Lines the history viewport moves per wheel notch. */
export const HISTORY_WHEEL_LINES = 3;

export type HistoryViewportCommand =
  | Readonly<{ kind: "scroll"; lines: number }>
  | Readonly<{ kind: "page"; pages: number }>
  | Readonly<{ kind: "top" }>
  | Readonly<{ kind: "close" }>
  | Readonly<{ kind: "escape" }>
  | Readonly<{ kind: "pour" }>
  /** Mouse coordinates stay available for routing before scrolling. */
  | ({ readonly kind: "mouse" } & ParsedSgrMouseEvent)
  /** A focus report of the outer terminal: the viewport stays as it is. */
  | Readonly<{ kind: "focus" }>
  /** Anything else: the viewport closes and the bytes go their usual way. */
  | Readonly<{ kind: "other" }>;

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

/** Read one command from byte-aligned input. An incomplete escape needs more bytes. */
export function readHistoryViewportInput(input: string): { command: HistoryViewportCommand; length: number } | undefined {
  const mouse = SGR_MOUSE.exec(input);
  if (mouse) {
    const button = Number(mouse[1]);
    return {
      length: mouse[0].length,
      command: {
        kind: "mouse", button, x: Number(mouse[2]), y: Number(mouse[3]), release: mouse[4] === "m",
        wheel: (button & 64) !== 0, shift: (button & 4) !== 0,
      },
    };
  }
  if (input.startsWith("\x1b[I") || input.startsWith("\x1b[O")) {
    return { command: { kind: "focus" }, length: 3 };
  }
  const key = KEYS.find(([bytes]) => input.startsWith(bytes));
  if (key) return { command: key[1], length: key[0].length };
  // A second Escape can start a mouse report immediately after the close key.
  if (/^\x1b{1,2}(?:O|\[[\x20-\x3f]{0,61})?$/.test(input)) return undefined;
  // Only that case is a lone Escape: Alt+key and terminal replies stay whole.
  if (input.startsWith("\x1b\x1b[<")) {
    return { command: { kind: "escape" }, length: 1 };
  }
  // While the panel has focus, leave any following escape sequence available
  // for mouse routing even if the preceding input was ordinary text.
  const nextEscape = input.indexOf("\x1b", 1);
  return { command: { kind: "other" }, length: nextEscape < 0 ? input.length : nextEscape };
}

/** True when a chunk is a key that opens the history viewport (PgUp). */
export function opensHistoryViewport(chunk: string, shiftOnly: boolean): boolean {
  if (chunk === "\x1b[5;2~") return true;
  return !shiftOnly && chunk === "\x1b[5~";
}

/** Keep the real soft-wrap flags when the station renders retained output locally. */
export class LocalHistoryRender extends HistoryRender {
  readonly #terminal: HeadlessTerminal | undefined;

  constructor(Terminal: HeadlessCtor, cols: number, rows: number) {
    let terminal: HeadlessTerminal | undefined;
    super(class extends Terminal {
      constructor(options: ConstructorParameters<HeadlessCtor>[0]) {
        super(options);
        terminal = this;
      }
    }, cols, rows);
    this.#terminal = terminal;
  }

  isWrapped(row: number): boolean {
    return this.#terminal?.buffer.normal.getLine(row)?.isWrapped === true;
  }
}

export type HistoryViewportLabels = Readonly<{
  /** "History {from}–{to} of {total} · …", already formatted. */
  footer: string;
  loading: string;
}>;

/**
 * One frame of the viewport: `viewRows` lines of the combined history and
 * screen, then the footer on the last row. Rows are overwritten in place,
 * inside synchronized output. Proven soft wraps preserve visible logical lines.
 */
export function historyViewportFrame(options: {
  lines: ReadonlyArray<string | undefined>;
  rows: number;
  cols: number;
  wrapped?: readonly boolean[];
  footer: string;
  loading: string;
}): string {
  const viewRows = Math.max(1, options.rows - 1);
  let out = `${SYNC_BEGIN}\x1b[0m\x1b[?7h`;
  for (let r = 0; r < viewRows; r += 1) {
    const line = options.lines[r];
    // A short serialized row ends in an erase, so it cannot trigger autowrap.
    const previous = options.lines[r - 1];
    const continued = line !== undefined && options.wrapped?.[r] === true &&
      previous !== undefined && !previous.endsWith("\x1b[K");
    // Clearing a hard row also clears the mirror's wrap flag from the last frame.
    out += `${continued ? "" : `\x1b[${r + 1};1H\x1b[2K`}${line ?? `\x1b[2m${clip(options.loading, options.cols)}\x1b[0m\x1b[K`}`;
  }
  out += `\x1b[${options.rows};1H\x1b[2K\x1b[0;7m${pad(options.footer, options.cols)}\x1b[0m${SYNC_END}`;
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

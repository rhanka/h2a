/**
 * Condensed catch-up of a re-attached session (pane inc5-4, owner request A).
 *
 * Re-attaching a session used to relay every retained output byte (up to the
 * 4 MiB replay buffer) to the outer terminal, which re-executed the whole
 * history: the screen visibly scrolled through everything the agent ever
 * printed. The retained bytes are now first played into a headless terminal
 * the size of the session area, and only the result is relayed: the bounded
 * history (so the outer scrollback stays consultable), the current screen,
 * the cursor and the terminal modes, in one write framed by synchronized
 * output (DEC 2026).
 *
 * A short catch-up that cannot scroll the session area is relayed unchanged:
 * the condensed form is only used when the raw bytes would scroll.
 */
import { TerminalModeTracker } from "@sentropic/cluster-mesh/workstation/terminal";
import { TerminalResetRelay } from "@sentropic/cluster-mesh/workstation/terminal";
import { LinkPen, linkLookupOf, type LinkLookup } from "@sentropic/cluster-mesh/workstation/terminal";

/** History lines rebuilt above the current screen of a re-attached session. */
export const CATCH_UP_HISTORY_LINES = 2_000;
/** A raw catch-up larger than this is always condensed. */
export const CATCH_UP_CONDENSE_MIN_BYTES = 64 * 1024;
const SYNC_BEGIN = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
/** Slice played into the headless terminal between two abort checks. */
const PLAY_SLICE = 256 * 1024;
/** Longest unfinished sequence held back for the live stream to complete. */
const INCOMPLETE_TAIL_MAX = 4_096;

type Cell = {
  getWidth(): number;
  getChars(): string;
  getFgColorMode(): number;
  getBgColorMode(): number;
  getFgColor(): number;
  getBgColor(): number;
  isBold(): number;
  isItalic(): number;
  isDim(): number;
  isUnderline(): number;
  isBlink(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
  isOverline(): number;
  isFgRGB(): boolean;
  isBgRGB(): boolean;
  isFgPalette(): boolean;
  isBgPalette(): boolean;
  isFgDefault(): boolean;
  isBgDefault(): boolean;
  isAttributeDefault(): boolean;
};

type Line = {
  readonly isWrapped: boolean;
  getCell(x: number, cell?: Cell): Cell | undefined;
};

type Buffer = {
  readonly type: "normal" | "alternate";
  readonly cursorX: number;
  readonly cursorY: number;
  readonly baseY: number;
  readonly length: number;
  getLine(y: number): Line | undefined;
  getNullCell(): Cell;
};

type HeadlessTerminal = {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: { readonly active: Buffer; readonly normal: Buffer; readonly alternate: Buffer };
  readonly _core?: {
    readonly _bufferService?: { readonly buffer?: { scrollTop: number; scrollBottom: number } };
  };
  write(data: string, callback?: () => void): void;
  dispose(): void;
};

type HeadlessCtor = new (options: {
  cols: number;
  rows: number;
  scrollback: number;
  allowProposedApi: boolean;
}) => HeadlessTerminal;

let headlessCtor: HeadlessCtor | undefined;

async function loadHeadless(): Promise<HeadlessCtor> {
  if (headlessCtor) return headlessCtor;
  const mod = await import("@xterm/headless");
  const xterm = ((mod as { default?: unknown }).default ?? mod) as { Terminal: HeadlessCtor };
  headlessCtor = xterm.Terminal;
  return headlessCtor;
}

function countLineFeeds(data: string, stopAt: number): number {
  let n = 0;
  for (let i = data.indexOf("\n"); i >= 0; i = data.indexOf("\n", i + 1)) {
    n += 1;
    if (n >= stopAt) return n;
  }
  return n;
}

/** True when relaying `data` raw would scroll a session area of `rows` rows. */
export function catchUpWouldScroll(data: string, rows: number): boolean {
  if (data.length >= CATCH_UP_CONDENSE_MIN_BYTES) return true;
  return countLineFeeds(data, Math.max(1, rows)) >= Math.max(1, rows);
}

/**
 * Split an unfinished escape sequence off the end of `data`: the live stream
 * that follows completes it, so it must reach the terminal unchanged.
 */
export function splitIncompleteTail(data: string): { complete: string; tail: string } {
  const from = Math.max(0, data.length - INCOMPLETE_TAIL_MAX);
  const esc = data.lastIndexOf("\x1b");
  if (esc < from) return { complete: data, tail: "" };
  const rest = data.slice(esc);
  const incomplete = (() => {
    if (rest.length === 1) return true;
    const kind = rest[1]!;
    if (kind === "[") {
      for (let i = 2; i < rest.length; i += 1) {
        const c = rest.charCodeAt(i);
        if (c >= 0x40 && c <= 0x7e) return false;
        if (c < 0x20 || c > 0x3f) {
          if (c < 0x20 || c > 0x2f) return false;
        }
      }
      return true;
    }
    if ("]P_^X".includes(kind)) {
      return !rest.includes("\x07") && !rest.includes("\x1b\\");
    }
    // Two-byte escape (or charset designation awaiting its final).
    if ("()*+".includes(kind)) return rest.length < 3;
    return false;
  })();
  return incomplete ? { complete: data.slice(0, esc), tail: rest } : { complete: data, tail: "" };
}

function colorParams(mode: "fg" | "bg", cell: Cell): string {
  const base = mode === "fg" ? 30 : 40;
  const rgb = mode === "fg" ? cell.isFgRGB() : cell.isBgRGB();
  const palette = mode === "fg" ? cell.isFgPalette() : cell.isBgPalette();
  const color = mode === "fg" ? cell.getFgColor() : cell.getBgColor();
  if (rgb) return `;${base + 8};2;${(color >>> 16) & 255};${(color >>> 8) & 255};${color & 255}`;
  if (palette) {
    if (color < 8) return `;${base + color}`;
    if (color < 16) return `;${base + 60 + color - 8}`;
    return `;${base + 8};5;${color}`;
  }
  return "";
}

function sgrOf(cell: Cell): string {
  if (cell.isAttributeDefault()) return "\x1b[0m";
  let p = "0";
  if (cell.isBold()) p += ";1";
  if (cell.isDim()) p += ";2";
  if (cell.isItalic()) p += ";3";
  if (cell.isUnderline()) p += ";4";
  if (cell.isBlink()) p += ";5";
  if (cell.isInverse()) p += ";7";
  if (cell.isInvisible()) p += ";8";
  if (cell.isStrikethrough()) p += ";9";
  if (cell.isOverline()) p += ";53";
  p += colorParams("fg", cell);
  p += colorParams("bg", cell);
  return `\x1b[${p}m`;
}

/**
 * One buffer row as text with its colours, trailing default blanks dropped;
 * OSC 8 hyperlinks written back (closed at the end of the row). `full`
 * writes every cell (a row the next one continues).
 */
function serializeLine(line: Line | undefined, cols: number, cell: Cell, links?: LinkLookup, full = false): string {
  if (!line) return "";
  let last = full ? cols - 1 : -1;
  for (let x = cols - 1; x >= 0 && !full; x -= 1) {
    const c = line.getCell(x, cell);
    if (!c) continue;
    if (c.getChars() !== "" || !c.isBgDefault() || c.isInverse()) {
      last = x;
      break;
    }
  }
  let out = "";
  let current = "\x1b[0m";
  const pen = new LinkPen(links);
  for (let x = 0; x <= last; x += 1) {
    const c = line.getCell(x, cell);
    if (!c || c.getWidth() === 0) continue;
    out += pen.next(c);
    const sgr = sgrOf(c);
    if (sgr !== current) {
      out += sgr;
      current = sgr;
    }
    out += c.getChars() || " ";
  }
  out += pen.end();
  if (current !== "\x1b[0m") out += "\x1b[0m";
  return out;
}

export type CondensedCatchUp = Readonly<{
  /** Bytes to relay in place of the raw catch-up. */
  data: string;
  /** History lines rebuilt above the screen. */
  historyLines: number;
  rawBytes: number;
}>;

/**
 * Play `raw` into a headless terminal of `cols` × `rows` and return the
 * condensed repaint: history, screen, modes and cursor. The caller relays it
 * exactly like the raw catch-up (filters, containment and mode tracking).
 * Undefined when `isAborted` turned true on the way.
 */
export async function condenseCatchUp(
  raw: string,
  cols: number,
  rows: number,
  options: { historyLines?: number; isAborted?: () => boolean } = {},
): Promise<CondensedCatchUp | undefined> {
  const historyLimit = Math.max(0, Math.trunc(options.historyLines ?? CATCH_UP_HISTORY_LINES));
  const { complete, tail } = splitIncompleteTail(raw);
  const Ctor = await loadHeadless();
  const term = new Ctor({
    cols: Math.max(1, cols),
    rows: Math.max(1, rows),
    scrollback: historyLimit,
    allowProposedApi: true,
  });
  try {
    const modes = new TerminalModeTracker();
    let parsed = "";
    const relay = new TerminalResetRelay(
      (data) => {
        modes.feed(data);
        parsed += data;
      },
      () => modes.resetSequence(),
    );
    relay.feed(complete);
    relay.flush();
    // Played by slices: a detach (Ctrl-\\) during a large catch-up is never
    // held up by the rest of it.
    for (let at = 0; at < parsed.length; at += PLAY_SLICE) {
      if (options.isAborted?.() === true) return undefined;
      await new Promise<void>((resolve) => term.write(parsed.slice(at, at + PLAY_SLICE), resolve));
    }
    if (options.isAborted?.() === true) return undefined;

    const cell = term.buffer.normal.getNullCell();
    const links = linkLookupOf(term);
    const normal = term.buffer.normal;
    const termRows = term.rows;
    const termCols = term.cols;
    const firstLine = Math.max(0, normal.baseY - historyLimit);
    const historyLines = normal.baseY - firstLine;
    let out = `${SYNC_BEGIN}\x1b[0m`;
    if (historyLines > 0 && termRows >= 3) {
      // History goes to the outer scrollback through a two-row scrolling
      // region at the top: lines leave row 1 into the scrollback (xterm,
      // VTE, xterm.js) while the rest of the screen never moves.
      out += "\x1b[1;2r\x1b[1;1H";
      for (let y = firstLine; y < normal.baseY; y += 1) {
        out += `\x1b[2K${serializeLine(normal.getLine(y), termCols, cell, links)}\r\n`;
      }
      out += "\x1b[2K\r\n\x1b[r";
    }
    // The current screen, row by row at its place: no scrolling at all. A
    // row that continues the one above (soft wrap) follows it without
    // positioning, so the terminal keeps the line whole; it is erased after.
    const anyWrapped = Array.from({ length: termRows - 1 }, (_, y) => normal.getLine(normal.baseY + y + 1)?.isWrapped === true).some(Boolean);
    if (anyWrapped) out += "\x1b[?7h";
    for (let y = 0; y < termRows; y += 1) {
      const continued = y > 0 && normal.getLine(normal.baseY + y)?.isWrapped === true;
      const full = y + 1 < termRows && normal.getLine(normal.baseY + y + 1)?.isWrapped === true;
      const text = serializeLine(normal.getLine(normal.baseY + y), termCols, cell, links, full);
      out += continued ? `${text}${full ? "" : "\x1b[K"}` : `\x1b[${y + 1};1H\x1b[2K${text}`;
    }
    // The application's own choice of autowrap comes back.
    if (anyWrapped && (term as { modes?: { wraparoundMode?: boolean } }).modes?.wraparoundMode === false) out += "\x1b[?7l";

    const alternate = term.buffer.active.type === "alternate";
    let screen = normal;
    let alternateScreen = "";
    if (alternate) {
      screen = term.buffer.alternate;
      // Normal-screen cursor first: leaving the alternate screen restores it.
      out += `\x1b[${normal.cursorY + 1};${normal.cursorX + 1}H`;
      alternateScreen = `\x1b[?1049h\x1b[H\x1b[2J`;
      for (let y = 0; y < termRows; y += 1) {
        const text = serializeLine(screen.getLine(screen.baseY + y), termCols, cell, links);
        if (text) alternateScreen += `\x1b[${y + 1};1H${text}`;
      }
    }
    out += modes.catchUpRestoreSequence(alternateScreen);
    const region = term._core?._bufferService?.buffer;
    if (
      region !== undefined &&
      Number.isSafeInteger(region.scrollTop) &&
      Number.isSafeInteger(region.scrollBottom) &&
      (region.scrollTop !== 0 || region.scrollBottom !== termRows - 1)
    ) {
      out += `\x1b[${region.scrollTop + 1};${region.scrollBottom + 1}r`;
    }
    out += `\x1b[${screen.cursorY + 1};${screen.cursorX + 1}H${SYNC_END}${tail}`;
    return { data: out, historyLines, rawBytes: raw.length };
  } finally {
    term.dispose();
  }
}

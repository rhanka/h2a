/**
 * Pane selection of the displayed session (pane copy fix).
 *
 * The station owns the outer mouse for the whole attach (panel clicks, tree,
 * separators). With mouse reporting on, the outer terminal no longer selects
 * text in the session zone, so the station selects itself: a drag highlights
 * the cells of the live screen and copies exactly the text under them
 * (wrapped lines joined, wide characters once), from the headless mirror of
 * the session screen the status bar already keeps.
 *
 * Nothing here writes to a terminal: callers get the sequences to write.
 */
import { OSC8_CLOSE, cellUrlId, linkLookupOf, osc8Open, plainLinkId, type CellLink } from "@sentropic/cluster-mesh/workstation/terminal";

export interface CellAttrData {
  isAttributeDefault(): boolean;
  isBold(): number | boolean;
  isDim(): number | boolean;
  isItalic(): number | boolean;
  isUnderline(): number | boolean;
  isBlink(): number | boolean;
  isInverse(): number | boolean;
  isInvisible(): number | boolean;
  isStrikethrough(): number | boolean;
  isOverline(): number | boolean;
  isFgRGB(): boolean;
  isFgPalette(): boolean;
  getFgColorMode(): number;
  getFgColor(): number;
  isBgRGB(): boolean;
  isBgPalette(): boolean;
  getBgColorMode(): number;
  getBgColor(): number;
  hasExtendedAttrs(): number | boolean;
  getUnderlineStyle(): number;
  isUnderlineColorDefault(): boolean;
  isUnderlineColorRGB(): boolean;
  isUnderlineColorPalette(): boolean;
  getUnderlineColor(): number;
}

interface ScreenCell extends CellAttrData {
  getChars(): string;
  getWidth(): number;
  readonly extended?: { readonly urlId?: number };
}

interface ScreenLine {
  readonly isWrapped: boolean;
  getCell(x: number): ScreenCell | undefined;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

interface ScreenBuffer {
  readonly baseY: number;
  getLine(y: number): ScreenLine | undefined;
}

/** What the selection reads: a headless terminal of the session size. */
export interface SelectionTerminal {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: { readonly active: ScreenBuffer };
}

/** SGR of a cell; `invert` flips reverse video (selection highlight). */
export function sgrSequenceFromAttr(attr: CellAttrData, invert = false): string {
  const inverse = Boolean(attr.isInverse()) !== invert;
  if (attr.isAttributeDefault()) return inverse ? "\x1b[7m" : "";
  const codes: string[] = [];
  if (attr.isBold()) codes.push("1");
  if (attr.isDim()) codes.push("2");
  if (attr.isItalic()) codes.push("3");
  if (attr.isUnderline()) {
    const style = attr.hasExtendedAttrs() ? attr.getUnderlineStyle() : 1;
    codes.push(style > 1 ? `4:${style}` : "4");
  }
  if (attr.isBlink()) codes.push("5");
  if (inverse) codes.push("7");
  if (attr.isInvisible()) codes.push("8");
  if (attr.isStrikethrough()) codes.push("9");
  if (attr.isOverline()) codes.push("53");
  if (attr.isFgRGB()) {
    const c = attr.getFgColor();
    codes.push(`38;2;${(c >>> 16) & 0xff};${(c >>> 8) & 0xff};${c & 0xff}`);
  } else if (attr.isFgPalette()) {
    const c = attr.getFgColor();
    if (attr.getFgColorMode() === 0x1000000 && c >= 0 && c < 16) {
      codes.push(String(c < 8 ? 30 + c : 90 + (c - 8)));
    } else {
      codes.push(`38;5;${c}`);
    }
  }
  if (attr.isBgRGB()) {
    const c = attr.getBgColor();
    codes.push(`48;2;${(c >>> 16) & 0xff};${(c >>> 8) & 0xff};${c & 0xff}`);
  } else if (attr.isBgPalette()) {
    const c = attr.getBgColor();
    if (attr.getBgColorMode() === 0x1000000 && c >= 0 && c < 16) {
      codes.push(String(c < 8 ? 40 + c : 100 + (c - 8)));
    } else {
      codes.push(`48;5;${c}`);
    }
  }
  if (attr.hasExtendedAttrs() && !attr.isUnderlineColorDefault()) {
    const c = attr.getUnderlineColor();
    if (attr.isUnderlineColorRGB()) {
      codes.push(`58;2;${(c >>> 16) & 0xff};${(c >>> 8) & 0xff};${c & 0xff}`);
    } else if (attr.isUnderlineColorPalette()) {
      codes.push(`58;5;${c}`);
    }
  }
  return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
}

/** Where the session zone sits on the outer terminal (1-based). */
export type SessionArea = Readonly<{
  startRow: number;
  startCol: number;
  cols: number;
  rows: number;
}>;

/** A cell of the session zone, 0-based, relative to the painted view. */
export type SessionPoint = Readonly<{ row: number; col: number }>;

export type SessionSelection = Readonly<{ anchor: SessionPoint; head: SessionPoint }>;

function ordered(sel: SessionSelection): [SessionPoint, SessionPoint] {
  const { anchor: a, head: b } = sel;
  return a.row < b.row || (a.row === b.row && a.col <= b.col) ? [a, b] : [b, a];
}

function inSelection(range: [SessionPoint, SessionPoint] | undefined, row: number, col: number): boolean {
  if (!range) return false;
  const [s, e] = range;
  if (row < s.row || row > e.row) return false;
  if (row === s.row && col < s.col) return false;
  if (row === e.row && col > e.col) return false;
  return true;
}


/** Cells of a link on one painted row (0-based row of the view, columns inclusive). */
export type PaintedLinkSpan = Readonly<{ row: number; from: number; to: number; url: string }>;

/**
 * Paint rows `[fromRow, toRow]` (0-based, inclusive) of the live screen into
 * `area`, the cells of `selection` in reverse video. Cells are written one
 * by one with their own attributes, so the panel columns next to the session
 * are never touched (no EL). OSC 8 hyperlinks of the cells are written back,
 * and `linkSpans` (plain URLs cut by a wrap) become OSC 8 links too, so the
 * terminal opens the whole URL from any of its rows.
 */
export function renderSessionRows(
  term: SelectionTerminal,
  area: SessionArea,
  opts: {
    fromRow?: number;
    toRow?: number;
    selection?: SessionSelection;
    linkSpans?: readonly PaintedLinkSpan[];
  } = {},
): string {
  const lookup = linkLookupOf(term);
  const spans = opts.linkSpans ?? [];
  const buf = term.buffer.active;
  const top = buf.baseY;
  const rows = Math.min(area.rows, term.rows);
  const cols = Math.min(area.cols, term.cols);
  const from = Math.max(0, opts.fromRow ?? 0);
  const to = Math.min(rows - 1, opts.toRow ?? rows - 1);
  const range = opts.selection ? ordered(opts.selection) : undefined;
  let out = "\x1b[?6l\x1b[4l";
  for (let r = from; r <= to; r += 1) {
    out += `\x1b[${area.startRow + r};${area.startCol}H\x1b[0m`;
    const line = buf.getLine(top + r);
    let sgr = "";
    let linkKey = "";
    let x = 0;
    while (x < cols) {
      const cell = line?.getCell(x);
      const width = cell?.getWidth() ?? 1;
      if (cell && width === 0) {
        x += 1;
        continue;
      }
      // Hyperlink of the cell: its own OSC 8, else a plain URL span.
      const urlId = lookup ? cellUrlId(cell) : 0;
      const span = urlId > 0 ? -1 : spans.findIndex((s) => s.row === r && x >= s.from && x <= s.to);
      const key = urlId > 0 ? `o${urlId}` : span >= 0 ? `p${span}` : "";
      if (key !== linkKey) {
        if (linkKey) out += OSC8_CLOSE;
        linkKey = "";
        const link: CellLink | undefined = urlId > 0 ? lookup?.(urlId) : span >= 0 ? { uri: spans[span]!.url } : undefined;
        const open = link ? osc8Open(link, urlId > 0 ? `h2a-${urlId}` : plainLinkId(spans[span]!.url)) : "";
        if (open) {
          out += open;
          linkKey = key;
        }
      }
      const selected = inSelection(range, r, x) || (width === 2 && inSelection(range, r, x + 1));
      const cellSgr = cell ? sgrSequenceFromAttr(cell, selected) : selected ? "\x1b[7m" : "";
      if (cellSgr !== sgr) {
        out += `\x1b[0m${cellSgr}`;
        sgr = cellSgr;
      }
      if (width === 2 && x + 1 >= cols) {
        out += " ";
        x += 1;
        continue;
      }
      const chars = cell?.getChars() ?? "";
      out += chars.length > 0 ? chars : " ";
      x += Math.max(1, width);
    }
    if (linkKey) out += OSC8_CLOSE;
    out += "\x1b[0m";
  }
  return out;
}

/**
 * Text under a selection of the live screen: rows joined by `\n` unless the
 * next row continues a wrapped line, trailing blanks trimmed at line ends,
 * each wide character once.
 */
export function selectionText(term: SelectionTerminal, sel: SessionSelection): string {
  const [s, e] = ordered(sel);
  const buf = term.buffer.active;
  const top = buf.baseY;
  const cols = term.cols;
  let out = "";
  for (let r = s.row; r <= e.row; r += 1) {
    const line = buf.getLine(top + r);
    if (!line) {
      if (r < e.row) out += "\n";
      continue;
    }
    let start = r === s.row ? Math.max(0, Math.min(cols - 1, s.col)) : 0;
    let end = r === e.row ? Math.max(0, Math.min(cols - 1, e.col)) + 1 : cols;
    // A selection that starts on the right half of a wide glyph takes it.
    if (start > 0 && line.getCell(start)?.getWidth() === 0) start -= 1;
    // One that ends on its left half takes its right half too.
    if (end < cols && line.getCell(end - 1)?.getWidth() === 2) end += 1;
    const nextWrapped = r < e.row && buf.getLine(top + r + 1)?.isWrapped === true;
    const text = line.translateToString(!nextWrapped, start, end);
    // Blanks at a line end are not text (as terminals copy them).
    out += nextWrapped ? text : text.replace(/ +$/, "");
    if (r < e.row && !nextWrapped) out += "\n";
  }
  return out;
}

/** OSC 52 writes of `text` to the clipboard and to the primary selection. */
export function osc52CopySequence(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return `\x1b]52;c;${b64}\x07\x1b]52;p;${b64}\x07`;
}

/** True when forwarded bytes are only focus reports (never a keystroke). */
export function isOnlyFocusReports(bytes: Buffer): boolean {
  return bytes.toString("latin1").replace(/\x1b\[[IO]/g, "").length === 0;
}

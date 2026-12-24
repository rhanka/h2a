import { clip, displayWidth } from "./history-viewport.js";
import { type HeadlessTerminal } from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";
import { renderSessionRows, selectionText, type SelectionTerminal, type SessionArea, type SessionSelection } from "./session-selection.js";
import type { UnmanagedTranscript } from "./unmanaged-transcript.js";

/** A place in the text that survives a new width: message index and offset in it (-1: the blank row above). */
type Place = Readonly<{ message: number; at: number }>;
type Row = Place & Readonly<{ text: string }>;

function wrap(messages: readonly string[], width: number): Row[] {
  const rows: Row[] = [];
  for (const [message, content] of messages.entries()) {
    if (message > 0) rows.push({ message, at: -1, text: "" });
    let offset = 0;
    for (const text of content.replaceAll("\t", "    ").split("\n")) {
      let row = "";
      let used = 0;
      let at = offset;
      for (const ch of text) {
        const cells = displayWidth(ch);
        if (cells <= width) {
          if (used + cells > width) {
            rows.push({ message, at, text: row });
            row = "";
            used = 0;
            at = offset;
          }
          row += ch;
          used += cells;
        }
        offset += ch.length;
      }
      rows.push({ message, at, text: row });
      offset += 1;
    }
  }
  return rows;
}

/** The row that holds `place`. */
function rowOf(rows: readonly Row[], { message, at }: Place): number {
  const next = rows.findIndex((row) => row.message > message || (row.message === message && row.at > at));
  const row = (next < 0 ? rows.length : next) - 1;
  return rows[row]?.message === message ? row : row + 1;
}

/**
 * Local screen only. The transcript view owns no transport or input queue.
 * A transcript reads as a terminal: it sits at the bottom and follows new
 * messages. A document starts at its top.
 */
export class UnmanagedTranscriptView {
  #term: HeadlessTerminal | undefined;
  #area: SessionArea | undefined;
  /** First row on screen. */
  #top = 0;
  /** Where the reader stopped; undefined at the end of a transcript or the start of a document. */
  #anchor: Place | undefined;
  #messages: readonly string[] = [];
  #positions: readonly number[] = [];
  #lines: Row[] = [];
  #rendered = "";
  #version = 0;
  #disposed = false;

  constructor(
    readonly id: string,
    readonly reader: (Pick<UnmanagedTranscript, "refresh"> & Partial<Pick<UnmanagedTranscript, "target">>) | undefined,
    readonly fallback: string,
    readonly banner: string,
    readonly help: string,
    readonly write: (frame: string) => void,
    readonly document = false,
  ) {}

  get pageSize(): number {
    return Math.max(1, (this.#area?.rows ?? 1) - 2);
  }

  /** Positive: up. */
  scroll(lines: number): void {
    const end = Math.max(0, this.#lines.length - this.pageSize);
    this.#top = Math.max(0, Math.min(this.#top - lines, end));
    this.#anchor = this.#top === (this.document ? 0 : end) ? undefined : this.#lines[this.#top];
  }

  refresh(area: SessionArea, now: number, force = false): void {
    if (this.#disposed || area.cols <= 0 || area.rows <= 0) return;
    const result = this.reader?.refresh(now);
    const messages = result?.messages ?? [];
    const positions = result?.positions ?? [];
    if (messages !== this.#messages || area.cols !== this.#area?.cols) {
      if (this.#anchor && messages !== this.#messages) {
        // The same message, or the first one kept after it.
        const position = this.#positions[this.#anchor.message] ?? 0;
        const next = positions.findIndex((candidate) => candidate >= position);
        const message = next < 0 ? messages.length : next;
        this.#anchor = { message, at: positions[message] === position ? this.#anchor.at : -1 };
      }
      this.#lines = wrap(messages, area.cols);
      this.#messages = messages;
      this.#positions = positions;
    }
    const page = Math.max(1, area.rows - 2);
    const end = Math.max(0, this.#lines.length - page);
    const wanted = this.#anchor ? rowOf(this.#lines, this.#anchor) : this.document ? 0 : end;
    this.#top = Math.min(end, wanted);
    // At the end a transcript follows; a document holds the row it was moved to.
    if (!this.document && this.#top === end) this.#anchor = undefined;
    else if (wanted > end) this.#anchor = this.#lines[this.#top];
    const reason = result?.reason || this.fallback;
    const body = this.#lines.length
      ? this.#lines.slice(this.#top, this.#top + page).map((row) => row.text)
      : wrap([`Transcript not found · ${reason}`], area.cols).slice(0, page).map((row) => row.text);
    const blank = Array<string>(Math.max(0, area.rows - body.length - 2)).fill("");
    const atBottom = this.#lines.length > 0 && !this.document;
    const footer = result?.reason && this.#lines.length ? `Last available transcript · ${reason}` : this.help;
    const lines = [
      `\x1b[1;7m${clip(this.banner, area.cols)}\x1b[0m`,
      ...(atBottom ? [...blank, ...body] : [...body, ...blank]),
      `\x1b[2m${clip(footer, area.cols)}\x1b[0m`,
    ].slice(0, area.rows);
    const content = lines.join("\r\n");
    if (!force && this.#rendered === content && this.#area?.startCol === area.startCol &&
        this.#area.cols === area.cols && this.#area.rows === area.rows) return;
    this.#rendered = content;
    this.#area = area;
    const version = ++this.#version;
    void this.#render(area, lines, content, version);
  }

  async #render(area: SessionArea, lines: readonly string[], content: string, version: number): Promise<void> {
    try {
      const Ctor = await loadHeadlessTerminal();
      if (this.#disposed || version !== this.#version) return;
      const term = new Ctor({ cols: area.cols, rows: area.rows, scrollback: 0, allowProposedApi: true });
      await new Promise<void>((resolve) => term.write(content, resolve));
      if (this.#disposed || version !== this.#version) {
        term.dispose();
        return;
      }
      this.#term?.dispose();
      this.#term = term;
      this.paintSelection();
    } catch {
      if (this.#disposed || version !== this.#version) return;
      const frame = lines.map((line, index) =>
        `\x1b[${area.startRow + index};${area.startCol}H\x1b[${area.cols}X${line}\x1b[0m`).join("");
      this.write(`\x1b[?2026h\x1b[?6l\x1b[4l${frame}\x1b[?25l\x1b[?2026l`);
    }
  }

  paintSelection(selection?: SessionSelection): void {
    if (!this.#term || !this.#area || this.#disposed) return;
    const term = this.#term as unknown as SelectionTerminal;
    const frame = renderSessionRows(term, this.#area, selection ? { selection } : {});
    this.write(`\x1b[?2026h${frame}\x1b[?25l\x1b[?2026l`);
  }

  copy(selection: SessionSelection): string {
    return this.#term ? selectionText(this.#term as unknown as SelectionTerminal, selection) : "";
  }

  dispose(): void {
    this.#disposed = true;
    this.#term?.dispose();
  }
}

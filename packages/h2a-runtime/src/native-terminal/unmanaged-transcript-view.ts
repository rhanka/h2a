import { clip, displayWidth } from "./history-viewport.js";
import { type HeadlessTerminal } from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";
import { renderSessionRows, selectionText, type SelectionTerminal, type SessionArea, type SessionSelection } from "./session-selection.js";
import type { UnmanagedTranscript } from "./unmanaged-transcript.js";

function wrap(messages: readonly string[], width: number): string[] {
  const rows: string[] = [];
  for (const message of messages) {
    for (const text of message.split("\n")) {
      let row = "";
      let used = 0;
      for (const ch of text.replaceAll("\t", "    ")) {
        const cells = displayWidth(ch);
        if (cells > width) continue;
        if (used + cells > width) {
          rows.push(row);
          row = "";
          used = 0;
        }
        row += ch;
        used += cells;
      }
      rows.push(row);
    }
    rows.push("");
  }
  return rows;
}

/** Local screen only. The transcript view owns no transport or input queue. */
export class UnmanagedTranscriptView {
  #term: HeadlessTerminal | undefined;
  #area: SessionArea | undefined;
  #scroll = 0;
  #messages: readonly string[] | undefined;
  #lines: string[] = [];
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
  ) {}

  get pageSize(): number {
    return Math.max(1, (this.#area?.rows ?? 1) - 2);
  }

  scroll(lines: number): void {
    this.#scroll = Math.max(0, Math.min(this.#scroll + lines, Math.max(0, this.#lines.length - this.pageSize)));
  }

  refresh(area: SessionArea, now: number, force = false): void {
    if (this.#disposed || area.cols <= 0 || area.rows <= 0) return;
    const result = this.reader?.refresh(now);
    const messages = result?.messages;
    if (messages !== this.#messages || area.cols !== this.#area?.cols) {
      const anchor = this.#scroll > 0 ? this.#lines[this.#scroll] : undefined;
      this.#lines = wrap(messages ?? [], area.cols);
      const nextAnchor = anchor ? this.#lines.indexOf(anchor) : -1;
      if (nextAnchor >= 0) this.#scroll = nextAnchor;
      this.#messages = messages;
    }
    const page = Math.max(1, area.rows - 2);
    this.#scroll = Math.min(this.#scroll, Math.max(0, this.#lines.length - page));
    const reason = result?.reason || this.fallback;
    const body = this.#lines.length
      ? this.#lines.slice(this.#scroll, this.#scroll + page)
      : wrap([`Transcript not found · ${reason}`], area.cols).slice(0, page);
    const footer = result?.reason && this.#lines.length ? `Last available transcript · ${reason}` : this.help;
    const lines = [
      `\x1b[1;7m${clip(this.banner, area.cols)}\x1b[0m`,
      ...body,
      ...Array<string>(Math.max(0, area.rows - body.length - 2)).fill(""),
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

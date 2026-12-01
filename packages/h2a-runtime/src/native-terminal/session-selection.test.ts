/**
 * Pane copy fix — the selection model of the session zone (live screen).
 * Synthetic output only.
 */
import { describe, expect, it } from "vitest";
import xtermMod from "@xterm/headless";

import {
  isOnlyFocusReports,
  osc52CopySequence,
  renderSessionRows,
  selectionText,
  type SelectionTerminal,
} from "./session-selection.js";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;
type Xterm = InstanceType<typeof XtermTerminal>;

const write = (term: Xterm, data: string): Promise<void> =>
  new Promise((resolve) => term.write(data, resolve));
const screen = (term: Xterm): string[] =>
  Array.from({ length: term.rows }, (_, y) =>
    term.buffer.active.getLine(term.buffer.active.viewportY + y)?.translateToString(true) ?? "",
  );
const asSel = (term: Xterm): SelectionTerminal => term as unknown as SelectionTerminal;

async function session(cols: number, rows: number, data: string): Promise<Xterm> {
  const term = new XtermTerminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  await write(term, data);
  return term;
}

describe("session selection — exact text of the live screen", () => {
  it("copies multi-line text, trims line ends, joins wrapped lines", async () => {
    const term = await session(10, 6, "abc   \r\ndef\r\n0123456789ABCDE\r\nfin");
    // Rows: "abc", "def", "0123456789", "ABCDE" (wrapped), "fin".
    const text = selectionText(asSel(term), { anchor: { row: 0, col: 1 }, head: { row: 4, col: 1 } });
    expect(text).toBe("bc\ndef\n0123456789ABCDE\nfi");
    // Backwards selection gives the same text.
    expect(selectionText(asSel(term), { anchor: { row: 4, col: 1 }, head: { row: 0, col: 1 } })).toBe(text);
    term.dispose();
  });

  it("copies each wide character once, even when the drag ends on its left half", async () => {
    const term = await session(20, 3, "a日本語b ✓ é\r\n");
    // Cells: a(0) 日(1,2) 本(3,4) 語(5,6) b(7)
    const sel = (from: number, to: number) => ({ anchor: { row: 0, col: from }, head: { row: 0, col: to } });
    expect(selectionText(asSel(term), sel(0, 7))).toBe("a日本語b");
    expect(selectionText(asSel(term), sel(2, 3))).toBe("日本");
    expect(selectionText(asSel(term), sel(0, 19))).toBe("a日本語b ✓ é");
    term.dispose();
  });
});

describe("session selection — highlight painted in the session zone only", () => {
  it("inverts the selected cells, keeps their colours and never touches the panel columns", async () => {
    const term = await session(12, 2, "\x1b[31mrouge\x1b[0m neutre");
    const outer = new XtermTerminal({ cols: 22, rows: 2, allowProposedApi: true });
    await write(outer, "\x1b[1;1HPANEL-----\x1b[2;1HPANEL-----");
    await write(
      outer,
      renderSessionRows(asSel(term), { startRow: 1, startCol: 11, cols: 12, rows: 2 }, {
        selection: { anchor: { row: 0, col: 2 }, head: { row: 0, col: 7 } },
      }),
    );
    const rows = screen(outer);
    expect(rows[0]).toBe("PANEL-----rouge neutre");
    expect(rows[1]!.trimEnd()).toBe("PANEL-----");
    const line = outer.buffer.active.getLine(0)!;
    expect(line.getCell(11)!.isInverse()).toBe(0);
    expect(line.getCell(12)!.isInverse()).not.toBe(0);
    expect(line.getCell(12)!.getFgColor()).toBe(1);
    expect(line.getCell(17)!.isInverse()).not.toBe(0);
    expect(line.getCell(18)!.isInverse()).toBe(0);
    outer.dispose();
    term.dispose();
  });
});

describe("session selection — keys and copies", () => {
  it("tells focus reports from keystrokes", () => {
    expect(isOnlyFocusReports(Buffer.from("\x1b[I\x1b[O"))).toBe(true);
    expect(isOnlyFocusReports(Buffer.from("\x1b[Ix"))).toBe(false);
  });

  it("writes the clipboard and the primary selection with OSC 52", () => {
    const seq = osc52CopySequence("é\nx");
    const b64 = Buffer.from("é\nx", "utf8").toString("base64");
    expect(seq).toBe(`\x1b]52;c;${b64}\x07\x1b]52;p;${b64}\x07`);
  });
});

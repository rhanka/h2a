/**
 * PR 622 review (astra) — the signs of the right panel:
 *
 *  1. A terminal may draw the status sign on two cells: the row reserves two
 *     cells before it, so the sign never erases what precedes it nor wraps.
 *  2. Truncation counts a non-ASCII mark such as `☰` with the same rule as its
 *     slot — two cells — so the ellipsis never reaches the reserved cells.
 *  3. The Suivi badge (`◐ [en cours]`) sits at an absolute column, independent
 *     of the advance the terminal reports for the sign before it.
 *
 * Synthetic workspaces, sessions and track items only (public repository).
 */

import { describe, expect, it } from "vitest";

import {
  RightPanelController,
  buildRightPanelSnapshot,
  formatStatusRow,
  panelDisplayColumns,
  type RightPanelSnapshot,
  type RightPanelTrackItem,
} from "./right-panel.js";

class FakeTtyOut {
  readonly isTTY = true;
  readonly chunks: string[] = [];
  constructor(
    public columns: number,
    public rows: number,
  ) {}
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
}

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

type PaintedRow = { row: number; col: number; raw: string; text: string };

/** Latest painted text of every row (`ESC[row;colH` + text). */
function paintedRows(out: FakeTtyOut, from = 0): Map<number, PaintedRow> {
  const rows = new Map<number, PaintedRow>();
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  for (const m of out.chunks.slice(from).join("").matchAll(re)) {
    rows.set(Number(m[1]), { row: Number(m[1]), col: Number(m[2]), raw: m[3]!, text: stripAnsi(m[3]!) });
  }
  return rows;
}

function rowWith(out: FakeTtyOut, needle: string): PaintedRow {
  for (const row of paintedRows(out).values()) if (row.text.includes(needle)) return row;
  throw new Error(`no painted row contains ${JSON.stringify(needle)}`);
}

/**
 * Paint a row the way a terminal does: a mark of `wideMarks` covers both of
 * its cells while the cursor advances by `advance` cells — 1 even for a
 * two-cell glyph, as VTE does.
 */
function paintCells(
  raw: string,
  startCol: number,
  wideMarks: ReadonlySet<string>,
  advance: number,
): Array<string | undefined> {
  const cells: Array<string | undefined> = [];
  let col = startCol;
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\x1b") {
      const seq = /^\x1b\[([0-9;]*)([A-Za-z])/.exec(raw.slice(i))!;
      if (seq[2] === "G") col = Number(seq[1]);
      i += seq[0].length;
      continue;
    }
    const cp = raw.codePointAt(i)!;
    const mark = String.fromCodePoint(cp);
    if (/\p{Mark}/u.test(mark)) {
      // A variation selector rides on the glyph before it, adding no cell.
      i += mark.length;
      continue;
    }
    cells[col] = mark;
    if (wideMarks.has(mark)) {
      cells[col + 1] = mark;
      col += advance;
    } else {
      col += panelDisplayColumns(mark);
    }
    i += mark.length;
  }
  return cells;
}

function openPanel(
  out: FakeTtyOut,
  snapshot: RightPanelSnapshot,
  opts: {
    width?: number;
    emoji?: boolean;
    glyphWidthOracle?: (glyph: string) => number;
  } = {},
): RightPanelController {
  const p = new RightPanelController({
    stdout: out as unknown as NodeJS.WriteStream,
    snapshot,
    width: opts.width ?? 44,
    side: "left",
    showPortfolios: true,
    monochrome: false,
    ...(opts.emoji !== undefined ? { emoji: opts.emoji } : {}),
    ...(opts.glyphWidthOracle ? { glyphWidthOracle: opts.glyphWidthOracle } : {}),
    env: { TERM: "xterm-256color" },
    isStatusBarActive: () => false,
  });
  p.setOpen(true, { focus: true });
  p.paint();
  return p;
}

function sessionSnapshot(label: string): RightPanelSnapshot {
  return buildRightPanelSnapshot({
    currentSessionId: "",
    groups: [{
      title: "Alpha",
      open: true,
      members: ["ws-one"],
      sessions: [{ id: "s-one", label, tool: "claude", project: "ws-one", workspace: "ws-one", status: "running" }],
    }],
    decisions: [],
  });
}

function trackSnapshot(items: Array<Partial<RightPanelTrackItem> & { title: string }>): RightPanelSnapshot {
  return buildRightPanelSnapshot({
    currentSessionId: "",
    groups: [{
      title: "Sentropic",
      open: true,
      sessions: [{ id: "s0-0", label: "conductor-0", workspace: "h2a", role: "conductor", status: "running" }],
    }],
    decisions: [],
    trackItems: items.map((item, i) => ({ id: `t${i}`, sessionId: "s0-0", status: "todo", ...item })) as never,
  });
}

describe("PR 622 §1 — the sign keeps the two cells the terminal may draw", () => {
  it.each([1, 2] as const)(
    "reserves two cells before a sign the oracle reports two wide (cursor advance %i)",
    (advance) => {
      const out = new FakeTtyOut(120, 32);
      openPanel(out, sessionSnapshot("Session that fills the panel row"), {
        glyphWidthOracle: (glyph) => (glyph === "●" ? 2 : 1),
      });
      const row = rowWith(out, "Session");
      const cells = paintCells(row.raw, row.col, new Set(["✴", "●"]), advance);
      // The CLI mark sits at 40, the sign at 43: the two cells it may cover,
      // 41 and 42, are left free by the text before it.
      expect(cells[39], JSON.stringify(cells)).toBe("✴");
      expect(cells[40], JSON.stringify(cells)).toBe("✴");
      expect(cells[41], JSON.stringify(cells)).toBeUndefined();
      expect(cells[42], JSON.stringify(cells)).toBeUndefined();
      expect(cells[43], JSON.stringify(cells)).toBe("▶");
      expect(cells[44], JSON.stringify(cells)).toBeUndefined();
    },
  );
});

describe("PR 622 §2 — truncation counts ambiguous marks as wide", () => {
  it("never lets the ellipsis reach the reserved cells", () => {
    const cliMark = "☰";
    const { text } = formatStatusRow({
      panelStartCol: 1,
      width: 20,
      indent: "",
      title: "☰".repeat(20),
      cliMark,
      tags: ["autre"],
      sign: { plain: "●", styled: "●" },
      rowSgr: "",
      glyphStyle: { emoji: true, monochrome: true, colors256: false },
    });
    const cells = paintCells(text, 1, new Set([cliMark]), 1);
    // Twelve cells of title, the ellipsis, one gap, then the mark over 17-18:
    // it never reaches the sign, nor the two cells the sign may cover.
    expect(cells[5], JSON.stringify(cells)).toBe("…");
    expect(cells[6], JSON.stringify(cells)).toBe(" ");
    expect(cells[14], JSON.stringify(cells)).toBe(" ");
    expect(cells[16], JSON.stringify(cells)).toBe("☰");
    expect(cells[17], JSON.stringify(cells)).toBe("☰");
    expect(cells[18], JSON.stringify(cells)).toBeUndefined();
  });
});

describe("PR 622 §3 — the Suivi badge sits at an absolute column", () => {
  it.each([true, false] as const)("paints `◐ [en cours]` from the first cell (emoji %s)", (emoji) => {
    const out = new FakeTtyOut(120, 45);
    const p = openPanel(out, trackSnapshot([{ title: "Livrer le pane", status: "in-progress" }]), { emoji });
    const bar = rowWith(out, "Suivi");
    const col = bar.col + bar.text.indexOf("Suivi") + 2;
    p.handleInput(`\x1b[<0;${col};${bar.row}M\x1b[<0;${col};${bar.row}m`, { cliMouseEnabled: false });
    const row = rowWith(out, "en cours");
    // The sign and the badge are placed at their own columns — 1 and 4 here —
    // whatever the advance the terminal reports for the sign.
    expect(row.raw).toMatch(/^\x1b\[\d+X(?:\x1b\[[0-9;]*m)*\x1b\[1G(?:\x1b\[[0-9;]*m)*◐(?:\x1b\[[0-9;]*m)*\x1b\[4G(?:\x1b\[[0-9;]*m)*\[en cours\]/u);
    const cells = paintCells(row.raw, 1, new Set(["◐"]), 1);
    expect(cells[1]).toBe("◐");
    expect(Array.from(cells.slice(4, 15), (cell) => cell ?? " ").join("")).toBe("[en cours] ");
  });
});

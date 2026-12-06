/**
 * Owner (05/12): « quand y a que des closes c'est pas la peine de deplier le
 * projet. et quand il y en a d'autres, tu mets les closes en gris ».
 *
 *  1. A project whose only children are closed is rendered collapsed on ONE
 *     row: the closed count and its age sit on the project row itself.
 *  2. An explicit expand of such a project is kept — its counter row lists the
 *     closed children — and an explicit collapse is kept too.
 *  3. A project with at least one non-closed child stays expanded, and its
 *     closed counter row is painted with the dim attribute of the existing
 *     theme, keeping its text.
 *
 * Synthetic portfolios, projects and children only (public repository).
 */

import { describe, expect, it } from "vitest";

import { RightPanelController, buildRightPanelSnapshot } from "./right-panel.js";

class FakeOut {
  columns = 100;
  rows = 30;
  readonly chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
}

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

type PaintedRow = { row: number; raw: string; text: string };

/** Latest painted text of every row (`ESC[row;colH` + text), ANSI kept. */
function paintedRows(out: FakeOut, from = 0): Map<number, PaintedRow> {
  const rows = new Map<number, PaintedRow>();
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  for (const m of out.chunks.slice(from).join("").matchAll(re)) {
    rows.set(Number(m[1]), { row: Number(m[1]), raw: m[3]!, text: stripAnsi(m[3]!) });
  }
  return rows;
}

function rowWith(out: FakeOut, needle: string): PaintedRow {
  for (const row of paintedRows(out).values()) if (row.text.includes(needle)) return row;
  throw new Error(`no painted row contains ${JSON.stringify(needle)}`);
}

const INPUT = { cliMouseEnabled: false } as const;
/** The column of a tree row's fold glyph (`▸`/`▾`), after the left border. */
const foldX = (panel: RightPanelController, depth = 2): number =>
  panel.geometry().panelStartCol + 1 + depth;
const click = (x: number, y: number): string => `\x1b[<0;${x};${y}M`;
/** The dim attribute of the existing theme (`ESC[2m`), painted around a text. */
const GREY = /\x1b\[2m[^\x1b]*/;

const child = (id: string, label: string, extra: object = {}) =>
  ({ id, label, tool: "claude", state: "done", origin: "claude-subagent", ...extra }) as const;

/** One portfolio, one project `orchard`, with the children given. */
function portfolioWith(children: ReturnType<typeof child>[]) {
  return buildRightPanelSnapshot({
    currentSessionId: "h2a-orchard",
    groups: [{
      title: "portfolio 1",
      sessions: [{
        id: "h2a-orchard", label: "orchard", role: "conductor", status: "running",
        project: "orchard", workspace: "orchard", delegatedChildren: children,
      }],
    }],
    decisions: [],
    degraded: false,
  });
}

/** The tree rows only: the bottom bar names the scoped project, not a row. */
const treeRows = (rows: PaintedRow[]): PaintedRow[] => rows.filter((row) => row.row < 20);

/** A tree row as read: its text without the status sign and the padding. */
const trimmed = (row: PaintedRow): string => row.text.replace(/\s+/g, " ").trim().replace(/ [^\w ]$/, "").trim();

function panelOf(snapshot: ReturnType<typeof buildRightPanelSnapshot>): {
  panel: RightPanelController;
  out: FakeOut;
  screen: () => PaintedRow[];
} {
  const out = new FakeOut();
  out.columns = 180;
  const panel = new RightPanelController({
    stdout: out, snapshot, width: 60, side: "right", clickActivates: true, isStatusBarActive: () => false,
  });
  panel.setOpen(true, { focus: true });
  panel.paint();
  return { panel, out, screen: () => { panel.paint(); return [...paintedRows(out).values()]; } };
}

const twelveDaysAgo = Date.now() - 12 * 24 * 3_600_000;
const closedOnly = [
  child("fold", "▸ 2 closed · latest 12 d", { fold: true }),
  child("sub-old-a", "sub · Prune the hedge · Plan", { folded: true, lastProgressAt: twelveDaysAgo }),
  child("sub-old-b", "sub · Count the apples · Explore", { folded: true, lastProgressAt: twelveDaysAgo - 3_600_000 }),
];

describe("pane closed-fold (owner 05/12)", () => {
  it("should collapse a project whose only children are closed on one row, count and age included", () => {
    const rows = treeRows(panelOf(portfolioWith(closedOnly)).screen());
    const project = rows.filter((row) => row.text.includes("orchard"));
    expect(project).toHaveLength(1);
    expect(trimmed(project[0]!)).toBe("▸ orchard · 2 closed · latest 12 d");
    // Nothing but the project row: no counter row, no closed child.
    expect(rows.filter((row) => row.text.includes("closed · latest"))).toHaveLength(1);
    expect(rows.some((row) => row.text.includes("Prune the hedge"))).toBe(false);
  });

  it("should keep an explicit expand of that project, then an explicit collapse", () => {
    const { panel, out, screen } = panelOf(portfolioWith(closedOnly));
    // The fold glyph of the project row: the gesture that unfolds it.
    const res = panel.handleInput(click(foldX(panel, 3), rowWith(out, "▸ orchard · 2 closed").row), INPUT);
    console.log("CLICK", JSON.stringify(res.actions), panel.geometry().panelStartCol);
    console.log("AFTER", JSON.stringify(treeRows(screen()).slice(0, 6).map((x) => `${x.row}|${trimmed(x)}`)));
    const expanded = treeRows(screen());
    expect(trimmed(expanded.filter((row) => row.text.includes("orchard"))[0]!)).toBe("▾ orchard");
    expect(expanded.some((row) => row.text.trim() === "▸ 2 closed · latest 12 d")).toBe(true);
    expect(expanded.some((row) => row.text.includes("Prune the hedge"))).toBe(true);
    panel.handleInput(click(foldX(panel, 3), rowWith(out, "▾ orchard").row), INPUT);
    const collapsed = treeRows(screen());
    expect(trimmed(collapsed.filter((row) => row.text.includes("orchard"))[0]!))
      .toBe("▸ orchard · 2 closed · latest 12 d");
    expect(collapsed.some((row) => row.text.includes("Prune the hedge"))).toBe(false);
  });

  it("should keep a project with a non-closed child expanded and paint its closed counter row grey", () => {
    const rows = treeRows(panelOf(portfolioWith([
      child("sub-live", "sub · Map the orchard · Explore"),
      child("fold", "▸ 2 closed · latest 12 d", { fold: true }),
      child("sub-old-a", "sub · Prune the hedge · Plan", { folded: true }),
    ])).screen());
    const projects = rows.filter((row) => trimmed(row).startsWith("▾ orchard"));
    expect(projects).toHaveLength(1);
    expect(trimmed(projects[0]!)).toBe("▾ orchard");
    const counter = rows.find((row) => row.text.includes("2 closed · latest 12 d"))!;
    expect(counter.text).toContain("▸ 2 closed · latest 12 d");
    expect(counter.raw).toMatch(GREY);
    for (const live of projects) expect(live.raw).not.toMatch(GREY);
  });
});

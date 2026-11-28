import { describe, expect, it } from "vitest";

import {
  RightPanelController,
  buildRightPanelSnapshot,
  panelDisplayColumns,
  type RightPanelDossier,
  type RightPanelDossiers,
} from "./right-panel.js";

class FakeOut {
  columns = 140;
  rows = 30;
  readonly chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
}

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

function paintedRows(out: FakeOut, fromChunk = 0): Map<number, string> {
  const rows = new Map<number, string>();
  const text = out.chunks.slice(fromChunk).join("");
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) rows.set(Number(match[1]), stripAnsi(match[3]!));
  return rows;
}

function rowOf(out: FakeOut, needle: string, fromChunk = 0): number {
  for (const [row, text] of paintedRows(out, fromChunk)) if (text.includes(needle)) return row;
  throw new Error(`no painted row contains ${JSON.stringify(needle)}: ${JSON.stringify([...paintedRows(out, fromChunk).values()])}`);
}

function screen(out: FakeOut, fromChunk = 0): string {
  return [...paintedRows(out, fromChunk).entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, text]) => text.trimEnd())
    .join("\n");
}

const INPUT = { cliMouseEnabled: false } as const;
const click = (x: number, y: number): string => `\x1b[<0;${x};${y}M`;

function dossier(key: string, title: string, status: RightPanelDossier["status"], day: string, path = `/src/${key}.html`): RightPanelDossier {
  return { key, title, status, date: `2026-11-${day}T10:00:00.000Z`, openQuestions: status === "awaiting" ? 2 : 0, open: { kind: "file", path } };
}

const DOSSIERS: RightPanelDossiers = {
  state: "ready",
  awaiting: 2,
  total: 6,
  groups: [
    {
      name: "h2a",
      awaiting: 2,
      total: 4,
      dossiers: [
        dossier("track:D1", "Pick a transport", "awaiting", "27"),
        dossier("track:D2", "Station width", "awaiting", "26"),
        dossier("track:D3", "Deferred choice", "deferred", "20"),
        dossier("track:D4", "Panel layout (done)", "decided", "10"),
      ],
    },
    {
      name: "radar",
      awaiting: 0,
      total: 2,
      dossiers: [dossier("focus:radar:zoning", "Zoning sources", "unknown", "02"), dossier("track:R1", "Old one", "decided", "01")],
    },
  ],
};

function stationPanel(out: FakeOut, opts: { clickActivates?: boolean; dossiersView?: boolean } = {}): RightPanelController {
  const panel = new RightPanelController({
    stdout: out,
    snapshot: buildRightPanelSnapshot({
      currentSessionId: "s1",
      groups: [{ title: "core", sessions: [{ id: "s1", label: "alpha", status: "running" }] }],
      decisions: [],
    }),
    width: 60,
    clickActivates: opts.clickActivates ?? true,
    dossiersView: opts.dossiersView ?? true,
    isStatusBarActive: () => false,
  });
  panel.setOpen(true, { focus: true });
  panel.paint();
  return panel;
}

/** Click the footer label of a view; the footer is the last row. */
function clickFooter(panel: RightPanelController, out: FakeOut, token: string) {
  const footer = paintedRows(out).get(out.rows)!;
  const col = out.columns - 60 + 1 + footer.indexOf(token);
  return panel.handleInput(click(col, out.rows), INPUT);
}

describe("station panel: the Dossiers view", () => {
  it("keeps a workspace visible when all its dossier files are restricted or its journal is unreadable", () => {
    const out = new FakeOut();
    const panel = stationPanel(out);
    clickFooter(panel, out, "Dossiers");
    const mark = out.chunks.length;
    panel.setDossiers({
      state: "ready", awaiting: 0, total: 0,
      groups: [{ name: "acme", awaiting: 0, total: 0, restrictedFiles: 3, unreadableJournals: 1, dossiers: [] }],
    });
    const visible = screen(out, mark);
    expect(visible).toContain("acme");
    expect(visible).toContain("Restricted files · 3");
    expect(visible).toContain("Unreadable journals · 1");
  });

  it("offers a clickable Dossiers label in the station footer only", () => {
    const out = new FakeOut();
    const panel = stationPanel(out);
    expect(paintedRows(out).get(out.rows)).toContain("Dossiers");
    expect(clickFooter(panel, out, "Dossiers").actions).toEqual([{ type: "select-view", view: "dossiers" }]);
    expect(panel.view).toBe("dossiers");

    const attach = new FakeOut();
    stationPanel(attach, { clickActivates: false, dossiersView: false });
    expect(paintedRows(attach).get(attach.rows)).not.toContain("Dossiers");
  });

  it("says it is reading until the list arrives, and never blocks on it", () => {
    const out = new FakeOut();
    const panel = stationPanel(out);
    clickFooter(panel, out, "Dossiers");
    const mark = out.chunks.length;
    panel.paint();
    expect(screen(out, mark)).toContain("Dossiers: reading…");
    // Keys still answer while nothing is loaded.
    expect(panel.handleInput("\x1b[B", INPUT).actions).toEqual([]);
    panel.setDossiers({ ...DOSSIERS, state: "unavailable", reason: "track not found", groups: [] });
    expect(screen(out, mark)).toContain("Dossiers: unavailable (track not found)");
  });

  it("groups by workspace, awaiting first, decided folded, and opens a dossier on one click", () => {
    const out = new FakeOut();
    const panel = stationPanel(out);
    clickFooter(panel, out, "Dossiers");
    const mark = out.chunks.length;
    panel.setDossiers(DOSSIERS);
    const painted = screen(out, mark);
    expect(painted).toContain("2 awaiting / 6 dossiers");
    expect(painted).toContain("▾ h2a · 2 awaiting / 4");
    // A workspace with nothing awaiting starts folded.
    expect(painted).toContain("▸ radar · 0 awaiting / 2");
    expect(painted).not.toContain("Zoning sources");
    expect(painted).toContain("? 27/11 2q Pick a transport");
    expect(painted).toContain("~ 20/11 0q Deferred choice");
    expect(painted).toContain("▸ 1 decided");
    expect(painted).not.toContain("Panel layout (done)");
    // Awaiting rows come before the deferred one inside the group.
    expect(painted.indexOf("Pick a transport")).toBeLessThan(painted.indexOf("Deferred choice"));
    for (const [, text] of paintedRows(out, mark)) expect(panelDisplayColumns(text)).toBeLessThanOrEqual(60);

    const result = panel.handleInput(click(out.columns - 5, rowOf(out, "Station width", mark)), INPUT);
    expect(result.actions).toEqual([{ type: "open-dossier", key: "track:D2" }]);
    // The selected dossier says what a click opens.
    const after = out.chunks.length;
    panel.paint();
    expect(screen(out, after)).toContain("→ /src/track:D2.html");
  });

  it("unfolds a workspace and its decided dossiers with a click, and folds them back", () => {
    const out = new FakeOut();
    const panel = stationPanel(out);
    clickFooter(panel, out, "Dossiers");
    panel.setDossiers(DOSSIERS);
    let mark = out.chunks.length;
    panel.paint();
    expect(panel.handleInput(click(out.columns - 5, rowOf(out, "radar ·", mark)), INPUT).actions).toEqual([
      { type: "toggle-dossier-group", group: "radar", expanded: true },
    ]);
    mark = out.chunks.length;
    panel.paint();
    expect(screen(out, mark)).toContain("Zoning sources");
    expect(panel.handleInput(click(out.columns - 5, rowOf(out, "▸ 1 decided", mark)), INPUT).actions).toEqual([
      { type: "toggle-dossier-decided", group: "h2a", expanded: true },
    ]);
    mark = out.chunks.length;
    panel.paint();
    expect(screen(out, mark)).toContain("Panel layout (done)");
    expect(panel.handleInput(click(out.columns - 5, rowOf(out, "h2a ·", mark)), INPUT).actions).toEqual([
      { type: "toggle-dossier-group", group: "h2a", expanded: false },
    ]);
    mark = out.chunks.length;
    panel.paint();
    expect(screen(out, mark)).not.toContain("Pick a transport");
  });

  it("works from the keyboard: /o, arrows, Enter opens, space folds", () => {
    const out = new FakeOut();
    const panel = stationPanel(out);
    panel.setDossiers(DOSSIERS);
    expect(panel.handleInput("/", INPUT).actions).toEqual([]);
    expect(panel.handleInput("o", INPUT).actions).toEqual([{ type: "select-view", view: "dossiers" }]);
    // The cursor starts on the first group line; space folds it.
    expect(panel.handleInput(" ", INPUT).actions).toEqual([{ type: "toggle-dossier-group", group: "h2a", expanded: false }]);
    expect(panel.handleInput(" ", INPUT).actions).toEqual([{ type: "toggle-dossier-group", group: "h2a", expanded: true }]);
    panel.handleInput("\x1b[B", INPUT);
    expect(panel.handleInput("\r", INPUT).actions).toEqual([{ type: "open-dossier", key: "track:D1" }]);
  });

  it("keeps the two-click rule in a panel that does not activate on click", () => {
    const out = new FakeOut();
    const panel = stationPanel(out, { clickActivates: false });
    clickFooter(panel, out, "Dossiers");
    panel.setDossiers(DOSSIERS);
    const mark = out.chunks.length;
    panel.paint();
    const row = rowOf(out, "Station width", mark);
    expect(panel.handleInput(click(out.columns - 5, row), INPUT).actions).toEqual([]);
    const again = out.chunks.length;
    panel.paint();
    expect(panel.handleInput(click(out.columns - 5, rowOf(out, "Station width", again)), INPUT).actions).toEqual([
      { type: "open-dossier", key: "track:D2" },
    ]);
  });
});

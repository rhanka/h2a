/**
 * inc5-4 — owner requests of 30 November 2026:
 *
 *  A. Re-attaching a session repaints its current screen at once, without
 *     scrolling through its retained output; the history stays in the
 *     scrollback.
 *  B. A clean vertical separator between the panel and the session: every
 *     panel row is cut to its width, nothing reaches the session columns, and
 *     the separator is dragged with the mouse (width remembered atomically,
 *     without a lock).
 *  C. The Suivi tab lists what is to do and in progress; done and cancelled
 *     items stay behind a filter row at the end of the list.
 *
 * Synthetic data and scratch directories only (runner TMPDIR); never the live
 * workstation.
 */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, describe, expect, it } from "vitest";
import xtermMod from "@xterm/headless";

import type { RemoteCliConfig } from "../config.js";
import { normalizeLayoutConfig } from "../config.js";
import {
  CATCH_UP_CONDENSE_MIN_BYTES,
  catchUpWouldScroll,
  condenseCatchUp,
  splitIncompleteTail,
} from "./catch-up-screen.js";
import type { NativeTerminalReplay } from "./host.js";
import {
  RIGHT_PANEL_ADJUST_MAX_WIDTH,
  RIGHT_PANEL_MIN_CHILD_COLS,
  RIGHT_PANEL_MIN_WIDTH,
  RightPanelController,
  buildRightPanelSnapshot,
  isClosedTrackItem,
  panelDisplayColumns,
  type RightPanelDecision,
  type RightPanelTrackItem,
} from "./right-panel.js";
import { createSessionView, type SessionViewStatusBar } from "./session-view.js";
import { readStationState } from "./station-state.js";
import { runStation } from "./station.js";
import { TerminalModeTracker } from "@sentropic/cluster-mesh/workstation/terminal";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;
type Xterm = InstanceType<typeof XtermTerminal>;

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true });
});
function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  scratch.push(dir);
  return dir;
}

const write = (term: Xterm, data: string): Promise<void> =>
  new Promise((resolve) => term.write(data, resolve));
const rowText = (term: Xterm, y: number, from = 0, to?: number): string =>
  term.buffer.active.getLine(y)?.translateToString(true, from, to) ?? "";
const viewport = (term: Xterm): string[] => {
  const b = term.buffer.active;
  return Array.from({ length: term.rows }, (_, y) => rowText(term, b.viewportY + y));
};
const scrollback = (term: Xterm): string[] => {
  const b = term.buffer.active;
  return Array.from({ length: b.baseY }, (_, y) => rowText(term, y));
};

/** The fake agent of the reproduction: 2000 coloured lines, then a prompt. */
function fakeAgentOutput(lines = 2000): string {
  let s = "";
  for (let i = 1; i <= lines; i += 1) {
    s += `\x1b[3${(i % 7) + 1}mA\x1b[0m ligne ${String(i).padStart(4, "0")} — historique du faux agent\r\n`;
  }
  return `${s}A PRÊT> `;
}

// ---------------------------------------------------------------------------
// A — condensed catch-up
// ---------------------------------------------------------------------------

describe("inc5-4 A — re-attach repaints the current screen without replaying the stream", () => {
  it.each([
    { cols: 80, rows: 44 },
    { cols: 139, rows: 49 },
  ])("keeps the same screen and the 2000 history lines, and never scrolls the body ($cols×$rows)", async ({ cols, rows }) => {
    const raw = fakeAgentOutput();
    expect(catchUpWouldScroll(raw, rows)).toBe(true);
    const condensed = (await condenseCatchUp(raw, cols, rows))!;
    expect(condensed.historyLines).toBe(2000 - rows + 1);

    const reference = new XtermTerminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    const repainted = new XtermTerminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    try {
      await write(reference, raw);
      // Played in small pieces, the way a terminal receives it: the middle and
      // the last rows of the screen show nothing but their final text.
      const middle = new Set<string>();
      const bottom = new Set<string>();
      for (let i = 0; i < condensed.data.length; i += 512) {
        await write(repainted, condensed.data.slice(i, i + 512));
        const b = repainted.buffer.active;
        const mid = rowText(repainted, b.viewportY + Math.floor(rows / 2));
        const low = rowText(repainted, b.viewportY + rows - 2);
        if (mid.trim()) middle.add(mid);
        if (low.trim()) bottom.add(low);
      }
      expect(middle.size).toBe(1);
      expect(bottom.size).toBe(1);
      expect(viewport(repainted)).toEqual(viewport(reference));
      expect(scrollback(repainted)).toEqual(scrollback(reference));
      expect(repainted.buffer.active.cursorX).toBe(reference.buffer.active.cursorX);
      expect(repainted.buffer.active.cursorY).toBe(reference.buffer.active.cursorY);
      // Raw replay: every line goes through the bottom row, the screen scrolls.
      const raw2 = new XtermTerminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
      const rawBottom = new Set<string>();
      for (let i = 0; i < raw.length; i += 512) {
        await write(raw2, raw.slice(i, i + 512));
        rawBottom.add(rowText(raw2, raw2.buffer.active.viewportY + rows - 2));
      }
      expect(rawBottom.size).toBeGreaterThan(100);
      raw2.dispose();
    } finally {
      reference.dispose();
      repainted.dispose();
    }
  });

  it("relays a short catch-up unchanged", () => {
    expect(catchUpWouldScroll("A_READY\r\nB\r\n", 24)).toBe(false);
    expect(catchUpWouldScroll("x".repeat(CATCH_UP_CONDENSE_MIN_BYTES), 24)).toBe(true);
  });

  it("restores the alternate screen, the modes and an unfinished sequence", async () => {
    const cols = 60;
    const rows = 20;
    const raw =
      fakeAgentOutput(300) +
      "\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?25l\x1b[?1049h\x1b[2J" +
      "\x1b[3;5H\x1b[1;32mtableau TUI\x1b[0m\x1b[10;1Hbas de page\x1b[12;7H\x1b[3";
    const { complete, tail } = splitIncompleteTail(raw);
    expect(tail).toBe("\x1b[3");
    const condensed = (await condenseCatchUp(raw, cols, rows))!;
    expect(condensed.data.endsWith("\x1b[3")).toBe(true);

    const reference = new XtermTerminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    const repainted = new XtermTerminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    try {
      await write(reference, `${complete}${tail}m`);
      await write(repainted, `${condensed.data}m`);
      expect(repainted.buffer.active.type).toBe("alternate");
      expect(viewport(repainted)).toEqual(viewport(reference));
      expect([repainted.buffer.active.cursorX, repainted.buffer.active.cursorY]).toEqual([6, 11]);
      // Leaving the alternate screen gives back the normal screen and history.
      await write(reference, "\x1b[?1049l");
      await write(repainted, "\x1b[?1049l");
      expect(viewport(repainted)).toEqual(viewport(reference));
      expect(scrollback(repainted)).toEqual(scrollback(reference));
    } finally {
      reference.dispose();
      repainted.dispose();
    }
    const modes = new TerminalModeTracker();
    modes.feed(condensed.data);
    expect(modes.isBracketedPasteEnabled()).toBe(true);
    expect(modes.mouseTrackingMode()).toBe(1000);
    expect(modes.mouseEncoding()).toBe("sgr");
    // Synchronized output opened by the repaint is closed by it.
    expect(modes.resetSequence()).not.toContain("?2026l");
  });

  it("condenses the first read of a view into one chunk and keeps live chunks raw", async () => {
    const out = { columns: 120, rows: 45, isTTY: true, write: () => true } as unknown as NodeJS.WriteStream;
    const bar = {
      childRows: () => 44,
    } as unknown as SessionViewStatusBar;
    const view = createSessionView({
      sessionId: "s",
      stdout: out,
      now: () => 0,
      tty: "test",
      statusBar: bar,
      getChildCols: () => 79,
    });
    const text = fakeAgentOutput();
    const parts = text.match(/[\s\S]{1,4000}/g)!;
    const replay: NativeTerminalReplay = {
      generation: "g",
      incarnation: "i",
      gap: null,
      latestSeq: parts.length + 1,
      chunks: [...parts.map((data, i) => ({ seq: i + 1, data })), { seq: parts.length + 1, data: "live" }],
    };
    const condensed = await view.condenseCatchUp(replay, parts.length);
    expect(condensed.chunks).toHaveLength(2);
    expect(condensed.chunks[0]!.seq).toBe(parts.length);
    expect(condensed.chunks[0]!.data.startsWith("\x1b[?2026h")).toBe(true);
    expect(condensed.chunks[1]).toEqual({ seq: parts.length + 1, data: "live" });
    // A short first read is relayed as is.
    const small: NativeTerminalReplay = { ...replay, chunks: [{ seq: 1, data: "A_READY\r\n" }], latestSeq: 1 };
    expect(await view.condenseCatchUp(small)).toBe(small);
  });
});

// ---------------------------------------------------------------------------
// B — vertical separator, no bleed, drag to resize
// ---------------------------------------------------------------------------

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

const SGR = (button: number, x: number, y: number, release = false): string =>
  `\x1b[<${button};${x};${y}${release ? "m" : "M"}`;
const NO_CLI = { cliMouseEnabled: false } as const;

/** Long labels, emoji and blocking decisions: rows that used to reach the session. */
function crowdedSnapshot() {
  const groups = Array.from({ length: 6 }, (_, g) => ({
    title: `Portefeuille ${g} ✅ déploiement très long ⚡ urgent 🚀`,
    open: true,
    sessions: Array.from({ length: 3 }, (_, s) => ({
      id: `s${g}-${s}`,
      label: `agent-${g}-${s} ⚠️ libellé démesurément long qui ne tient pas 中文字`,
      workspace: `ws-${g}-espace-de-travail-au-nom-interminable`,
      role: s === 0 ? "conductor" : "builder",
      status: (s === 1 ? "blocked" : "running") as "blocked" | "running",
    })),
  }));
  const decisions: RightPanelDecision[] = Array.from({ length: 12 }, (_, i) => ({
    id: `d${i}`,
    title: `Décision ⛔ numéro ${i} avec un titre bien plus large que le panneau 🔥`,
    kind: "decision",
    outcome: "pending",
    ...(i % 2 === 0 ? { blocking: true } : { blockingState: "awaited" as const }),
    sessionId: "s0-0",
  }));
  return buildRightPanelSnapshot({ currentSessionId: "", groups, decisions });
}

const SIZES = [
  { cols: 120, rows: 45, width: 44 },
  { cols: 200, rows: 50, width: 60 },
] as const;

describe("inc5-4 B — clean vertical separator, rows cut to the panel width", () => {
  it.each(SIZES)("draws the separator on every row and never writes in the session at $cols×$rows", async ({ cols, rows, width }) => {
    const out = new FakeTtyOut(cols, rows);
    const panel = new RightPanelController({
      stdout: out,
      side: "left",
      width,
      showPortfolios: true,
      monochrome: false,
      snapshot: crowdedSnapshot(),
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    expect(panel.separatorCol()).toBe(width);

    // The session area is full of "¤" before the panel paints over the screen.
    const term = new XtermTerminal({ cols, rows, scrollback: 0, allowProposedApi: true });
    try {
      let fill = "";
      for (let y = 1; y <= rows; y += 1) fill += `\x1b[${y};1H${"¤".repeat(cols)}`;
      await write(term, fill);
      await write(term, out.chunks.join(""));
      const panelRows = panel.geometry().panelRows;
      for (let y = 0; y < panelRows; y += 1) {
        expect(rowText(term, y, width - 1, width), `row ${y + 1}`).toMatch(/[│┤]/);
        expect(rowText(term, y, width, cols), `row ${y + 1}`).toBe("¤".repeat(cols - width));
        // Nothing of the old screen survives inside the panel either.
        expect(rowText(term, y, 0, width - 1)).not.toContain("¤");
      }
      // The junction sits on the tree / bottom-zone separator.
      const divider = Array.from({ length: panelRows }, (_, y) => rowText(term, y)).findIndex((l) => l.includes("═══"));
      expect(rowText(term, divider, width - 1, width)).toBe("┤");
    } finally {
      term.dispose();
    }
  });

  it("counts emoji drawn on two columns", () => {
    expect(panelDisplayColumns("✅")).toBe(2);
    expect(panelDisplayColumns("⚡")).toBe(2);
    expect(panelDisplayColumns("⚠️")).toBe(2);
    expect(panelDisplayColumns("●✖═")).toBe(3);
  });

  it.each(SIZES)("drags the vertical separator, previews the panel only and commits once at $cols×$rows", ({ cols, rows, width }) => {
    const out = new FakeTtyOut(cols, rows);
    const panel = new RightPanelController({
      stdout: out,
      side: "left",
      autoWidth: true,
      userWidth: width,
      resizable: true,
      showPortfolios: true,
      snapshot: crowdedSnapshot(),
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const sep = panel.separatorCol()!;
    expect(sep).toBe(width);
    const mark = out.chunks.length;
    const press = panel.handleInput(SGR(0, sep, 10), NO_CLI);
    expect(press.actions).toEqual([]);
    expect(out.chunks.slice(mark).join("")).toContain("\x1b[?1002h");
    // Bold separator while dragging.
    expect(out.chunks.slice(mark).join("")).toContain("┃");
    const preview = panel.handleInput(SGR(32, sep + 10, 12), NO_CLI);
    expect(preview.actions).toEqual([{ type: "resize-panel", width: width + 10, commit: false }]);
    expect(panel.width()).toBe(width + 10);
    expect(panel.separatorCol()).toBe(width + 10);
    // Released far over the session: the session keeps its minimum width.
    const release = panel.handleInput(SGR(0, cols, 12, true), NO_CLI);
    const widest = Math.min(RIGHT_PANEL_ADJUST_MAX_WIDTH, cols - RIGHT_PANEL_MIN_CHILD_COLS);
    expect(release.actions).toEqual([{ type: "resize-panel", width: widest, commit: true }]);
    expect(out.chunks.at(-2)! + out.chunks.at(-1)!).toContain("\x1b[?1002l");
    // Down to the minimum width, whatever the pointer says.
    panel.handleInput(SGR(0, panel.separatorCol()!, 3), NO_CLI);
    const narrow = panel.handleInput(SGR(0, 2, 3, true), NO_CLI);
    expect(narrow.actions).toEqual([{ type: "resize-panel", width: RIGHT_PANEL_MIN_WIDTH, commit: true }]);
    expect(panel.separatorCol()).toBe(RIGHT_PANEL_MIN_WIDTH);
  });

  it("keeps the motion mode of a session that already reports it", () => {
    const out = new FakeTtyOut(120, 45);
    const panel = new RightPanelController({
      stdout: out, side: "left", width: 44, resizable: true, showPortfolios: true, snapshot: crowdedSnapshot(),
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const mark = out.chunks.length;
    const opts = { cliMouseEnabled: true, cliMouseMode: 1002 as const, cliMouseEncoding: "sgr" as const };
    panel.handleInput(SGR(0, 44, 5), opts);
    const moved = panel.handleInput(SGR(32, 50, 5), opts);
    expect(moved.forwardBytes).toBeUndefined();
    panel.handleInput(SGR(0, 50, 5, true), opts);
    const written = out.chunks.slice(mark).join("");
    expect(written).not.toContain("\x1b[?1002h");
    expect(written).not.toContain("\x1b[?1002l");
    expect(panel.width()).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// C — Suivi: to do and in progress first, done and cancelled behind a filter
// ---------------------------------------------------------------------------

/** Latest painted text of each row (`ESC[row;colH` + text). */
const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
/**
 * Index to start reading the paint that followed `from`. `from` is a mark
 * taken before an input, so the read may happen before that paint lands: a
 * mark never lands on the last chunk of the list.
 */
function enough(from: number, length: number): number {
  return from < length ? from : Math.max(0, length - 1);
}

/**
 * Latest row painted with the selection cue after `from`. Read from the
 * escapes rather than from the `ESC[row;colH` boundaries, which a Suivi row
 * now crosses when it paints its glyph and its badge at absolute columns
 * (PR 622): the selected row is the one whose first span opens in reverse
 * video and whose sign is then painted at column 1.
 */
function selectedRowText(out: FakeTtyOut, from: number): string {
  const raw = out.chunks.slice(enough(from, out.chunks.length)).join("");
  const row = /\x1b\[7m+\x1b\[1G([\s\S]*?)(?=\x1b\[\d+;\d+H)/g;
  let last: RegExpExecArray | null;
  let found: string | undefined;
  while ((last = row.exec(raw)) !== null) found = last[1];
  return found === undefined ? "" : stripAnsi(found);
}

function paintedRows(out: FakeTtyOut, from = 0): Map<number, string> {
  const rows = new Map<number, string>();
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  let match: RegExpExecArray | null;
  const text = out.chunks.slice(from).join("");
  while ((match = re.exec(text)) !== null) rows.set(Number(match[1]), stripAnsi(match[3]!));
  return rows;
}

function trackSnapshot() {
  const states: Array<Partial<RightPanelTrackItem> & { title: string }> = [
    { title: "Écrire la spec", status: "todo" },
    { title: "Livrer le pane", status: "in-progress" },
    { title: "Ancienne piste", status: "cancelled" },
    { title: "Lot terminé", status: "done" },
    { title: "Revue acceptée", status: "open", realization: "accepted" },
    { title: "Piste abandonnée", status: "open", stage: "withdrawn" },
    { title: "Bloqué par la CI", status: "blocked" },
  ];
  const trackItems = states.map((s, i) => ({ id: `t${i}`, sessionId: "s0-0", ...s, status: s.status ?? "todo" }));
  return buildRightPanelSnapshot({
    currentSessionId: "",
    groups: [{
      title: "Sentropic",
      open: true,
      sessions: [{ id: "s0-0", label: "conductor-0", workspace: "h2a", role: "conductor", status: "running" }],
    }],
    decisions: [],
    trackItems: trackItems as never,
  });
}

function openSuivi() {
  const out = new FakeTtyOut(120, 45);
  // The session of the snapshot is displayed here, so the tree row carries the
  // reverse video and the Suivi selection stays the only highlight to read.
  // The panel is painted once before the Suivi click, as in the console.
  const snapshot = trackSnapshot();
  const panel = new RightPanelController({
    stdout: out, side: "left", width: 44, showPortfolios: true, snapshot, monochrome: false,
  });
  panel.setOpen(true, { focus: false });
  panel.paint();
  const bar = [...paintedRows(out)].find(([, t]) => t.includes("Décisions") && t.includes("Suivi"))!;
  const col = bar[1].indexOf("Suivi") + 2;
  panel.handleInput(SGR(0, col, bar[0]) + SGR(0, col, bar[0], true), NO_CLI);
  return { out, panel, modeBar: bar[0] };
}

describe("inc5-4 C — Suivi shows what is to do and in progress", () => {
  it("classes done and cancelled items as closed", () => {
    expect(isClosedTrackItem({ id: "a", title: "a", status: "cancelled" })).toBe(true);
    expect(isClosedTrackItem({ id: "a", title: "a", status: "done" })).toBe(true);
    expect(isClosedTrackItem({ id: "a", title: "a", status: "open", realization: "accepted" })).toBe(true);
    expect(isClosedTrackItem({ id: "a", title: "a", status: "open", stage: "withdrawn" })).toBe(true);
    expect(isClosedTrackItem({ id: "a", title: "a", status: "in-progress" })).toBe(false);
    expect(isClosedTrackItem({ id: "a", title: "a", status: "blocked" })).toBe(false);
  });

  it("hides done and cancelled items by default behind a filter row at the end", () => {
    const { out, panel, modeBar } = openSuivi();
    const rows = paintedRows(out);
    const zone = [...rows].filter(([r]) => r > modeBar).map(([, t]) => t.trimEnd()).filter(Boolean);
    const text = zone.join("\n");
    expect(text).toContain("Écrire la spec");
    expect(text).toContain("Livrer le pane");
    expect(text).toContain("Bloqué par la CI");
    for (const hidden of ["Ancienne piste", "Lot terminé", "Revue acceptée", "Piste abandonnée", "[cancelled]", "[fait]"]) {
      expect(text).not.toContain(hidden);
    }
    const filterIdx = zone.findIndex((t) => t.includes("▸ 4 faits ou annulés (f)"));
    expect(filterIdx).toBeGreaterThan(zone.findIndex((t) => t.includes("Bloqué par la CI")));
    expect(panel.showsClosedTrack()).toBe(false);
  });

  it("unfolds them at the end with a click, folds them back with f", () => {
    const { out, panel, modeBar } = openSuivi();
    const filterRow = [...paintedRows(out)].find(([r, t]) => r > modeBar && t.includes("faits ou annulés"))![0];
    const res = panel.handleInput(SGR(0, 5, filterRow) + SGR(0, 5, filterRow, true), NO_CLI);
    expect(res.actions).toContainEqual({ type: "toggle-track-closed", shown: true });
    let zone = [...paintedRows(out)].filter(([r]) => r > modeBar).map(([, t]) => t.trimEnd());
    const unfold = zone.findIndex((t) => t.includes("▾ 4 faits ou annulés"));
    expect(unfold).toBeGreaterThan(zone.findIndex((t) => t.includes("Bloqué par la CI")));
    for (const shown of ["Ancienne piste", "Lot terminé", "Revue acceptée", "Piste abandonnée"]) {
      expect(zone.findIndex((t) => t.includes(shown))).toBeGreaterThan(unfold);
    }
    expect(zone.join("\n")).toContain("[annulé]");
    const mark = out.chunks.length;
    panel.handleInput("f", NO_CLI);
    zone = [...paintedRows(out, mark)].filter(([r]) => r > modeBar).map(([, t]) => t.trimEnd());
    expect(zone.join("\n")).not.toContain("Lot terminé");
    expect(zone.join("\n")).toContain("▸ 4 faits ou annulés (f)");
  });

  it("moves the keyboard selection over the visible items only", () => {
    const { out, panel, modeBar } = openSuivi();
    const rowOf = (title: string): number =>
      [...paintedRows(out)].find(([r, t]) => r > modeBar && t.includes(title))![0];
    // PR 622: a Suivi row paints its glyph and badge at absolute columns, so a
    // click lands on the title, which gives the keyboard to the list.
    panel.handleInput(SGR(0, 5, rowOf("Bloqué par la CI")), NO_CLI);
    let mark = out.chunks.length;
    for (let i = 0; i < 10; i += 1) panel.handleInput("\x1b[B", NO_CLI);
    expect(selectedRowText(out, mark)).toContain("Bloqué par la CI");
    panel.handleInput("f", NO_CLI);
    mark = out.chunks.length;
    for (let i = 0; i < 10; i += 1) panel.handleInput("\x1b[B", NO_CLI);
    expect(selectedRowText(out, mark)).toContain("Piste abandonnée");
  });
});

// ---------------------------------------------------------------------------
// Station in consultation: width drag remembered, budgets kept
// ---------------------------------------------------------------------------

class FakeInput extends EventEmitter {
  readonly isTTY = false;
  resume(): void {}
  pause(): void {}
  setRawMode(): void {}
}

function stationConfig(): RemoteCliConfig {
  const groups = [
    { title: "Transverse", order: 0, open: true, projects: ["p46-abc", "ubuntu"], pinned: [
      { convId: "f0000000-0000-4000-8000-000000001074", label: "K8s" },
    ] },
    { title: "Sentropic", order: 1, open: true, projects: ["sentropic", "h2a"], pinned: [
      { convId: "f0000000-0000-4000-8000-000000000149", label: "Sentropic" },
    ] },
    { title: "Inactifs", order: 5, open: false, projects: ["p15-a", "p34"] },
  ];
  const layout = normalizeLayoutConfig({ panelSide: "left", groups: groups as never });
  return { layout: layout as never };
}

async function runConsultation(cols: number, rows: number, statePath: string, home: string, dragTo: number | undefined) {
  const h2aRoot = join(home, ".h2a");
  mkdirSync(join(h2aRoot, "presence"), { recursive: true });
  mkdirSync(join(h2aRoot, "registry"), { recursive: true });
  const registryPath = join(home, "registry.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }));
  const outer = new XtermTerminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  const stdin = new FakeInput();
  const execCalls: string[][] = [];
  const t0 = performance.now();
  let firstPaintMs: number | undefined;
  let clickableMs: number | undefined;
  let detachSentMs: number | undefined;
  let separatorBefore = 0;
  let separatorAfter = 0;
  const separatorOf = (): number => {
    for (let x = 0; x < cols; x += 1) if (rowText(outer, 5, x, x + 1) === "│") return x + 1;
    return 0;
  };
  const flush = (): Promise<void> => new Promise((r) => outer.write("", () => r()));
  const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
  const stdout = {
    columns: cols,
    rows,
    isTTY: true,
    write(chunk: string) {
      const str = String(chunk);
      outer.write(str);
      if (firstPaintMs === undefined && stripAnsi(str).includes("Décisions") && stripAnsi(str).includes("Transverse")) {
        firstPaintMs = performance.now() - t0;
        setImmediate(() => {
          void (async () => {
            await tick(5);
            await flush();
            separatorBefore = separatorOf();
            const sent = performance.now();
            // A click on the tab bar proves the panel answers.
            let bar = 0;
            for (let y = 0; y < rows; y += 1) if (rowText(outer, y).includes("Décisions")) bar = y + 1;
            const col = rowText(outer, bar - 1).indexOf("Suivi") + 2;
            stdin.emit("data", Buffer.from(SGR(0, col, bar) + SGR(0, col, bar, true)));
            for (let i = 0; i < 50; i += 1) {
              await flush();
              if (rowText(outer, bar - 1).includes("[Suivi]")) break;
              await tick(2);
            }
            clickableMs = performance.now() - t0;
            expect(performance.now() - sent).toBeLessThan(1_000);
            if (dragTo !== undefined) {
              stdin.emit("data", Buffer.from(SGR(0, separatorBefore, 8)));
              stdin.emit("data", Buffer.from(SGR(32, separatorBefore + 3, 8)));
              stdin.emit("data", Buffer.from(SGR(0, dragTo, 8, true)));
              await tick();
              await flush();
              separatorAfter = separatorOf();
            }
            detachSentMs = performance.now();
            stdin.emit("data", Buffer.from([0x1c]));
          })();
        });
      }
      return true;
    },
  };
  const exitCode = await runStation(
    {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      now: () => Math.round(performance.now() - t0),
      delay: (ms) => new Promise((r) => setTimeout(r, ms)),
      onResize: () => {},
      offResize: () => {},
      endpoints: () => [],
      connect: async () => {
        throw new Error("no host");
      },
      execH2a: async (req) => {
        execCalls.push([...req.args]);
        return { ok: true, stdout: "" };
      },
    },
    {
      locale: "fr",
      lazy: true,
      statePath,
      panel: {
        side: "left",
        progressive: true,
        snapshotOptions: {
          home,
          config: stationConfig(),
          registryPath,
          h2aRoot,
          env: {},
          trackCache: {
            readDecisions: async () => ({ degraded: false, decisions: [], attributions: [] }),
            readTrackingItems: async () => ({ degraded: false, items: [] }),
          } as never,
        },
      },
      onCrashLog: () => {},
    },
  );
  const ctrlBackslashMs = performance.now() - (detachSentMs ?? 0);
  outer.dispose();
  return { exitCode, execCalls, firstPaintMs, clickableMs, ctrlBackslashMs, separatorBefore, separatorAfter };
}

describe("inc5-4 B — station consultation remembers the dragged width, budgets kept", () => {
  it.each([
    { cols: 120, rows: 45, drag: 60 },
    { cols: 200, rows: 50, drag: 90 },
  ])("drags the separator to $drag, remembers it without lock, 0 launch, clickable <= 1 s, Ctrl-\\ <= 500 ms at $cols×$rows", async ({ cols, rows, drag }) => {
    const home = scratchDir("separator-station");
    const statePath = join(home, ".config", "h2a", "station-state.json");
    mkdirSync(join(home, ".config", "h2a"), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      version: 1, activeTab: "title:Sentropic", bottomPercent: 40, lastSessionByTab: { "title:Sentropic": "keep" }, compatGuards: {},
    }));

    const first = await runConsultation(cols, rows, statePath, home, drag);
    expect(first.exitCode).toBe(0);
    expect(first.execCalls).toEqual([]);
    expect(first.firstPaintMs!).toBeLessThanOrEqual(1_000);
    expect(first.clickableMs!).toBeLessThanOrEqual(1_000);
    expect(first.ctrlBackslashMs).toBeLessThanOrEqual(500);
    expect(first.separatorBefore).toBeGreaterThan(0);
    expect(first.separatorAfter).toBe(drag);

    // Only the width was merged: tab choices and the bottom share stay.
    const saved = readStationState(statePath);
    expect(saved.status).toBe("ok");
    expect(saved.state.panelWidth).toBe(drag);
    expect(saved.state.bottomPercent).toBe(40);
    expect(saved.state.activeTab).toBe("title:Sentropic");
    expect(saved.state.lastSessionByTab).toEqual({ "title:Sentropic": "keep" });
    expect(JSON.parse(readFileSync(statePath, "utf8")).version).toBe(1);

    const second = await runConsultation(cols, rows, statePath, home, undefined);
    expect(second.execCalls).toEqual([]);
    expect(second.separatorBefore).toBe(drag);
    expect(second.ctrlBackslashMs).toBeLessThanOrEqual(500);
  }, 20_000);
});

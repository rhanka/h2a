/**
 * inc5-3 — bottom zone (Décisions / Suivi) of the Portefeuilles panel:
 * 30 % of the panel height by default, resized by dragging its separator (or
 * `K`/`J`, Shift+↑/↓) between 20 % and 50 %, remembered in the station state
 * without a lock, and scrolled independently of the tree with discreet ▲/▼
 * markers. Acquired budgets stay: zero launch, clickable within 1 s, Ctrl-\
 * within 500 ms.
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
import { PanelInputParser } from "./panel-input.js";
import {
  RightPanelController,
  bottomZoneRows,
  buildRightPanelSnapshot,
  clampBottomPercent,
  type RightPanelDecision,
} from "./right-panel.js";
import {
  readStationState,
  withBottomPercent,
  writeStationState,
  EMPTY_STATION_STATE,
} from "./station-state.js";
import { runStation } from "./station.js";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;

const scratch: string[] = [];
afterEach(() => {
  while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true });
});
function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  scratch.push(dir);
  return dir;
}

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

/** Latest painted text of each row (`ESC[row;colH` + text). */
function paintedRows(out: FakeTtyOut): Map<number, string> {
  const rows = new Map<number, string>();
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  let match: RegExpExecArray | null;
  const text = out.chunks.join("");
  while ((match = re.exec(text)) !== null) rows.set(Number(match[1]), stripAnsi(match[3]!));
  return rows;
}

type Layout = { panelRows: number; divider: number; modeBar: number; zoneRows: number; footer: number };

/** Measure the painted layout: separator, tab bar, and rows of the bottom zone. */
function layoutOf(rows: Map<number, string>, panelRows: number): Layout {
  let divider = 0;
  let modeBar = 0;
  for (const [row, text] of rows) {
    if (row > panelRows) continue;
    if (/^─*═══─*/.test(text.replace(/▼/g, "─"))) divider = row;
    if (text.includes("Décisions") && text.includes("Suivi")) modeBar = row;
  }
  const footer = panelRows >= 15 ? 1 : 0;
  return { panelRows, divider, modeBar, zoneRows: panelRows - footer - modeBar + 1, footer };
}

const SGR = (button: number, x: number, y: number, release = false): string =>
  `\x1b[<${button};${x};${y}${release ? "m" : "M"}`;
const NO_CLI = { cliMouseEnabled: false } as const;

function bigSnapshot(decisionCount = 40) {
  const groups = Array.from({ length: 14 }, (_, g) => ({
    title: `Portefeuille ${g}`,
    open: true,
    sessions: Array.from({ length: 3 }, (_, s) => ({
      id: `s${g}-${s}`,
      label: `agent-${g}-${s}`,
      workspace: `ws-${g}`,
      role: s === 0 ? "conductor" : "builder",
      status: "running" as const,
    })),
  }));
  const decisions: RightPanelDecision[] = Array.from({ length: decisionCount }, (_, i) => ({
    id: `d${i}`,
    title: `Décision numéro ${i}`,
    kind: "decision",
    outcome: "pending",
    ...(i % 3 === 0 ? { blocking: true } : i % 3 === 1 ? { blockingState: "awaited" as const } : {}),
    sessionId: "s0-0",
  }));
  const trackItems = Array.from({ length: 30 }, (_, i) => ({
    id: `t${i}`,
    title: `Item de suivi ${i}`,
    status: i % 2 === 0 ? "in-progress" : "todo",
    sessionId: "s0-0",
  }));
  return buildRightPanelSnapshot({ currentSessionId: "", groups, decisions, trackItems: trackItems as never });
}

function openPanel(cols: number, rows: number, width: number, bottomPercent?: number) {
  const out = new FakeTtyOut(cols, rows);
  const panel = new RightPanelController({
    stdout: out,
    side: "left",
    width,
    showPortfolios: true,
    monochrome: false,
    snapshot: bigSnapshot(),
    ...(bottomPercent !== undefined ? { bottomPercent } : {}),
  });
  panel.setOpen(true, { focus: true });
  panel.paint();
  return { out, panel, panelRows: rows - 1 };
}

const SIZES = [
  { cols: 120, rows: 45, width: 44 },
  { cols: 200, rows: 50, width: 60 },
] as const;

describe("inc5-3 — bottom zone share (30 % default, 20–50 % by drag)", () => {
  it("clamps and converts shares to rows", () => {
    expect(clampBottomPercent(10)).toBe(20);
    expect(clampBottomPercent(90)).toBe(50);
    expect(clampBottomPercent(Number.NaN)).toBe(30);
    expect(bottomZoneRows(44, 30)).toBe(13);
    expect(bottomZoneRows(44, 20)).toBe(9);
    expect(bottomZoneRows(44, 50)).toBe(22);
    expect(bottomZoneRows(49, 30)).toBe(15);
    expect(bottomZoneRows(49, 20)).toBe(10);
    expect(bottomZoneRows(49, 50)).toBe(24);
  });

  it.each(SIZES)("gives the bottom zone 30 %% of the panel by default at $cols×$rows", ({ cols, rows, width }) => {
    const { out, panel, panelRows } = openPanel(cols, rows, width);
    const layout = layoutOf(paintedRows(out), panelRows);
    expect(panel.bottomPercent()).toBe(30);
    expect(layout.divider).toBe(layout.modeBar - 1);
    expect(layout.zoneRows).toBe(bottomZoneRows(panelRows, 30));
    expect(Math.abs(layout.zoneRows / panelRows - 0.3)).toBeLessThanOrEqual(1 / panelRows);
    // The tree takes every remaining row: title + tree + separator + zone + footer.
    expect(1 + (layout.divider - 2) + 1 + layout.zoneRows + layout.footer).toBe(panelRows);
  });

  it.each(SIZES)("drags the separator to 20 %% then 50 %% at $cols×$rows", ({ cols, rows, width }) => {
    const { out, panel, panelRows } = openPanel(cols, rows, width);
    const start = layoutOf(paintedRows(out), panelRows);
    const lastContent = panelRows - start.footer;

    // Press on the separator, move (button-motion), release lower: 20 %.
    const before = out.chunks.length;
    const press = panel.handleInput(SGR(0, 10, start.divider), NO_CLI);
    expect(press.actions).toEqual([]);
    expect(out.chunks.slice(before).join("")).toContain("\x1b[?1002h");
    const target20 = lastContent - bottomZoneRows(panelRows, 20);
    const motion = panel.handleInput(SGR(32, 10, start.divider + 2), NO_CLI);
    expect(motion.actions[0]).toMatchObject({ type: "resize-bottom", commit: false });
    const release = panel.handleInput(SGR(0, 10, target20, true), NO_CLI);
    expect(release.actions).toEqual([{ type: "resize-bottom", percent: panel.bottomPercent(), commit: true }]);
    expect(out.chunks.slice(before).join("")).toContain("\x1b[?1002l");
    const at20 = layoutOf(paintedRows(out), panelRows);
    expect(at20.zoneRows).toBe(bottomZoneRows(panelRows, 20));
    expect(at20.divider).toBe(target20);
    expect(panel.bottomPercent()).toBeGreaterThanOrEqual(20);
    expect(panel.bottomPercent()).toBeLessThan(21);

    // Below the minimum: stays at 20 %.
    panel.handleInput(SGR(0, 10, at20.divider), NO_CLI);
    panel.handleInput(SGR(0, 10, panelRows - 2, true), NO_CLI);
    expect(panel.bottomPercent()).toBe(20);
    expect(layoutOf(paintedRows(out), panelRows).zoneRows).toBe(bottomZoneRows(panelRows, 20));

    // Drag up past the maximum, release over the session area: 50 %.
    const again = layoutOf(paintedRows(out), panelRows);
    panel.handleInput(SGR(0, 5, again.divider), NO_CLI);
    panel.handleInput(SGR(32, cols - 5, 3), NO_CLI);
    const up = panel.handleInput(SGR(0, cols - 5, 2, true), NO_CLI);
    expect(up.actions).toEqual([{ type: "resize-bottom", percent: 50, commit: true }]);
    const at50 = layoutOf(paintedRows(out), panelRows);
    expect(at50.zoneRows).toBe(bottomZoneRows(panelRows, 50));
    expect(at50.zoneRows / panelRows).toBeLessThanOrEqual(0.5);
    expect(at50.zoneRows / panelRows).toBeGreaterThan(0.48);
  });

  it("keeps the motion mode of a session that already reports it", () => {
    const { out, panel, panelRows } = openPanel(120, 45, 44);
    const { divider } = layoutOf(paintedRows(out), panelRows);
    const before = out.chunks.length;
    const opts = { cliMouseEnabled: true, cliMouseMode: 1002 } as const;
    expect(panel.handleInput(SGR(0, 10, divider), opts).forwardBytes).toBeUndefined();
    expect(panel.handleInput(SGR(32, 70, divider - 4), opts).forwardBytes).toBeUndefined();
    expect(panel.handleInput(SGR(0, 70, divider - 4, true), opts).forwardBytes).toBeUndefined();
    const written = out.chunks.slice(before).join("");
    expect(written).not.toContain("\x1b[?1002h");
    expect(written).not.toContain("\x1b[?1002l");
    expect(panel.bottomPercent()).toBeGreaterThan(30);
  });

  it("resizes from the keyboard by 5 %% steps within 20–50 %%", () => {
    const { out, panel, panelRows } = openPanel(120, 45, 44);
    expect(panel.handleInput("K", NO_CLI).actions).toEqual([{ type: "resize-bottom", percent: 35, commit: true }]);
    panel.handleInput("\x1b[1;2A", NO_CLI); // Shift+↑
    expect(panel.bottomPercent()).toBe(40);
    panel.handleInput("KKKK", NO_CLI);
    expect(panel.bottomPercent()).toBe(50);
    expect(panel.handleInput("K", NO_CLI).actions).toEqual([]);
    panel.handleInput("JJJJJJJ", NO_CLI);
    expect(panel.bottomPercent()).toBe(20);
    panel.handleInput("\x1b[1;2B", NO_CLI); // Shift+↓ at the minimum
    expect(panel.bottomPercent()).toBe(20);
    expect(layoutOf(paintedRows(out), panelRows).zoneRows).toBe(bottomZoneRows(panelRows, 20));
  });

  it("starts from a remembered share", () => {
    const { out, panelRows } = openPanel(200, 50, 60, 50);
    expect(layoutOf(paintedRows(out), panelRows).zoneRows).toBe(bottomZoneRows(panelRows, 50));
  });
});

describe("inc5-3 — independent scrolling of the tree and the bottom zone", () => {
  it.each(SIZES)("scrolls each zone on its own with ▲/▼ markers at $cols×$rows", ({ cols, rows, width }) => {
    const { out, panel, panelRows } = openPanel(cols, rows, width);
    let painted = paintedRows(out);
    const start = layoutOf(painted, panelRows);
    // Overflow on both sides: ▼ on the separator and on the tab bar, no ▲ yet.
    expect(painted.get(start.divider)).toContain("▼");
    expect(painted.get(start.modeBar)!.trimEnd().endsWith("▼")).toBe(true);
    expect(painted.get(1)).not.toContain("▲");
    const firstBottom = painted.get(start.modeBar + 1);
    const firstTree = painted.get(2);

    // Wheel over the tree scrolls the tree only.
    panel.handleInput(SGR(65, 4, 5), NO_CLI);
    painted = paintedRows(out);
    expect(painted.get(2)).not.toBe(firstTree);
    expect(painted.get(1)).toContain("▲");
    expect(painted.get(start.modeBar + 1)).toBe(firstBottom);

    // Wheel over the bottom zone scrolls the decisions only.
    const treeNow = painted.get(2);
    panel.handleInput(SGR(65, 4, start.modeBar + 2), NO_CLI);
    painted = paintedRows(out);
    expect(painted.get(start.modeBar + 1)).not.toBe(firstBottom);
    expect(painted.get(start.modeBar)).toMatch(/▲▼\s*$/);
    expect(painted.get(2)).toBe(treeNow);

    // Focus the bottom zone with a click on a decision, then PgDn/PgUp page it.
    panel.handleInput(SGR(0, 4, start.modeBar + 1) + SGR(0, 4, start.modeBar + 1, true), NO_CLI);
    const bottomBefore = paintedRows(out).get(start.modeBar + 1);
    const down = panel.handleInput("\x1b[6~", NO_CLI);
    expect(down.actions[0]).toMatchObject({ type: "scroll" });
    painted = paintedRows(out);
    expect(painted.get(start.modeBar + 1)).not.toBe(bottomBefore);
    expect(painted.get(2)).toBe(treeNow);
    panel.handleInput("\x1b[5~\x1b[5~\x1b[5~\x1b[5~\x1b[5~\x1b[5~", NO_CLI);
    painted = paintedRows(out);
    expect(painted.get(start.modeBar)).not.toContain("▲");
    expect(painted.get(2)).toBe(treeNow);

    // Arrows move the decision cursor and keep it visible in the zone.
    for (let i = 0; i < 30; i += 1) panel.handleInput("\x1b[B", NO_CLI);
    painted = paintedRows(out);
    const zone = [...painted].filter(([row]) => row > start.modeBar && row <= panelRows - start.footer);
    expect(zone.some(([, text]) => text.includes("Décision numéro 30"))).toBe(true);
    expect(painted.get(2)).toBe(treeNow);

    // Focus back on the tree (click on an empty part of the tree is not needed:
    // a tree row selects), then PgDn pages the tree only.
    panel.handleInput(SGR(0, 20, 3) + SGR(0, 20, 3, true), NO_CLI);
    const bottomNow = paintedRows(out).get(start.modeBar + 1);
    const treeBefore = paintedRows(out).get(2);
    panel.handleInput("\x1b[6~", NO_CLI);
    painted = paintedRows(out);
    expect(painted.get(2)).not.toBe(treeBefore);
    expect(painted.get(start.modeBar + 1)).toBe(bottomNow);
  });

  it("keeps the selected tree row visible when the bottom zone grows", () => {
    const { out, panel, panelRows } = openPanel(120, 45, 44);
    const start = layoutOf(paintedRows(out), panelRows);
    // Select the last visible tree row with the keyboard.
    for (let i = 0; i < start.divider - 3; i += 1) panel.handleInput("j", NO_CLI);
    const selectedText = paintedRows(out).get(start.divider - 1)!.trim();
    panel.handleInput("KKKK", NO_CLI); // 50 %
    const painted = paintedRows(out);
    const after = layoutOf(painted, panelRows);
    const treeRows = [...painted].filter(([row]) => row >= 2 && row < after.divider).map(([, t]) => t.trim());
    expect(treeRows).toContain(selectedText);
  });

  it("switches to Suivi with the same zone size and its own scrolling", () => {
    const { out, panel, panelRows } = openPanel(120, 45, 44);
    const start = layoutOf(paintedRows(out), panelRows);
    const col = paintedRows(out).get(start.modeBar)!.indexOf("Suivi") + 2;
    panel.handleInput(SGR(0, col, start.modeBar) + SGR(0, col, start.modeBar, true), NO_CLI);
    let painted = paintedRows(out);
    expect(painted.get(start.modeBar)).toContain("[Suivi]");
    expect(layoutOf(painted, panelRows).zoneRows).toBe(start.zoneRows);
    expect(painted.get(start.modeBar)).toMatch(/▼\s*$/);
    panel.handleInput(SGR(65, 4, start.modeBar + 2), NO_CLI);
    painted = paintedRows(out);
    expect(painted.get(start.modeBar)).toMatch(/▲▼\s*$/);
  });
});

describe("inc5-3 — PgUp/PgDn parsing", () => {
  it("emits page events in panel focus and forwards them otherwise", () => {
    const parser = new PanelInputParser();
    const focus = { panelFocus: true, bracketedPasteEnabled: false };
    expect(parser.feed(Buffer.from("\x1b[5~\x1b[6~\x1b[1;2A"), focus)).toEqual([
      { type: "page", direction: "up" },
      { type: "page", direction: "down" },
      { type: "nav", direction: "up", shift: true },
    ]);
    const cli = { panelFocus: false, bracketedPasteEnabled: false };
    expect(parser.feed(Buffer.from("\x1b[6~"), cli)).toEqual([
      { type: "forward", bytes: Buffer.from("\x1b[6~") },
    ]);
  });
});

describe("inc5-3 — remembered share (station state, no lock)", () => {
  it("round-trips the share and ignores out-of-range values", () => {
    const dir = scratchDir("bottom-share");
    const path = join(dir, "station-state.json");
    expect(withBottomPercent(EMPTY_STATION_STATE, 10)).toBe(EMPTY_STATION_STATE);
    expect(writeStationState(path, withBottomPercent(EMPTY_STATION_STATE, 42.5))).toBe(true);
    expect(readStationState(path).state.bottomPercent).toBe(42.5);
    writeFileSync(path, JSON.stringify({ version: 1, bottomPercent: 80, lastSessionByTab: {}, compatGuards: {} }));
    expect(readStationState(path).state.bottomPercent).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Station: consultation (restore --lazy) with a resize gesture.
// ---------------------------------------------------------------------------

class FakeInput extends EventEmitter {
  readonly isTTY = false;
  resume(): void {}
  pause(): void {}
  setRawMode(): void {}
}

function stationConfig(): RemoteCliConfig {
  const groups = [
    { title: "Transverse", order: 0, open: true, projects: ["poc-k8s", "ubuntu"], pinned: [
      { convId: "f0000000-0000-4000-8000-000000001074", label: "K8s" },
      { convId: "f0000000-0000-4000-8000-000000000931", label: "swarm" },
    ] },
    { title: "Sentropic", order: 1, open: true, projects: ["sentropic", "p01-abcdefghij", "h2a", "p03-abcd", "p04-abcd"], pinned: [
      { convId: "f0000000-0000-4000-8000-000000000149", label: "Sentropic" },
      { convId: "f0000000-0000-4000-8000-000000000821", label: "a01-abcd" },
    ] },
    { title: "Portfolio infra", order: 2, open: true, projects: ["p06-a", "p07-abc", "p08-ab", "p09-abc", "p11-abcd"], pinned: [] },
    { title: "Client", order: 3, open: true, projects: ["p20-abcdefghijklm"], pinned: [
      { convId: "f0000000-0000-4000-8000-000000000291", label: "a12-abcdefgh" },
    ] },
    { title: "Autres", order: 4, open: false, projects: ["p37-ab", "p38-a", "p40-abc"], pinned: [] },
    { title: "Inactifs", order: 5, open: false, projects: ["p15-a", "p34"] },
  ];
  const layout = normalizeLayoutConfig({ panelSide: "left", groups: groups as never });
  return { layout: layout as never };
}

/** The panel ends on its footer row (hint + width buttons). */
function footerRow(screen: Map<number, string>): number {
  let last = 0;
  for (const [row, text] of screen) if (text.includes("largeur [-] [+]")) last = row;
  return last;
}

async function runConsultation(cols: number, rows: number, statePath: string, home: string, drag: boolean) {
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
  let firstLayout: Layout | undefined;
  let afterLayout: Layout | undefined;
  let panelRows = rows;
  const screen = (): Promise<Map<number, string>> =>
    new Promise((resolve) => {
      outer.write("", () => {
        const map = new Map<number, string>();
        for (let y = 0; y < rows; y += 1) {
          map.set(y + 1, outer.buffer.active.getLine(y)?.translateToString(true, 0, 80) ?? "");
        }
        resolve(map);
      });
    });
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
            let painted = await screen();
            panelRows = footerRow(painted);
            firstLayout = layoutOf(painted, panelRows);
            const modeText = painted.get(firstLayout.modeBar)!;
            const col = modeText.indexOf("Suivi") + 2;
            const sent = performance.now();
            stdin.emit("data", Buffer.from(SGR(0, col, firstLayout.modeBar) + SGR(0, col, firstLayout.modeBar, true)));
            for (let i = 0; i < 50; i += 1) {
              painted = await screen();
              if (painted.get(firstLayout.modeBar)?.includes("[Suivi]")) break;
              await tick(2);
            }
            clickableMs = performance.now() - t0;
            expect(performance.now() - sent).toBeLessThan(1_000);
            if (drag) {
              stdin.emit("data", Buffer.from(SGR(0, 6, firstLayout.divider)));
              stdin.emit("data", Buffer.from(SGR(32, 6, firstLayout.divider - 3)));
              stdin.emit("data", Buffer.from(SGR(0, 6, 2, true)));
              await tick();
              afterLayout = layoutOf(await screen(), panelRows);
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
  return { exitCode, execCalls, firstPaintMs, clickableMs, ctrlBackslashMs, firstLayout, afterLayout, panelRows };
}

describe("inc5-3 — station consultation keeps its budgets and remembers the share", () => {
  it.each(SIZES)("resizes, remembers without lock, 0 launch, clickable <= 1 s, Ctrl-\\ <= 500 ms at $cols×$rows", async ({ cols, rows }) => {
    const home = scratchDir("bottom-station");
    const statePath = join(home, ".config", "h2a", "station-state.json");
    mkdirSync(join(home, ".config", "h2a"), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      version: 1, activeTab: "title:Client", lastSessionByTab: { "title:Client": "keep" }, compatGuards: {},
    }));

    const first = await runConsultation(cols, rows, statePath, home, true);
    expect(first.exitCode).toBe(0);
    expect(first.execCalls).toEqual([]);
    expect(first.firstPaintMs!).toBeLessThanOrEqual(1_000);
    expect(first.clickableMs!).toBeLessThanOrEqual(1_000);
    expect(first.ctrlBackslashMs).toBeLessThanOrEqual(500);
    const panelRows = first.panelRows;
    expect(first.firstLayout!.zoneRows).toBe(bottomZoneRows(panelRows, 30));
    expect(first.afterLayout!.zoneRows).toBe(bottomZoneRows(panelRows, 50));

    // Only the share was merged into the file: the tab choices stay as they were.
    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    expect(saved.bottomPercent).toBe(50);
    expect(saved.activeTab).toBe("title:Client");
    expect(saved.lastSessionByTab).toEqual({ "title:Client": "keep" });

    const second = await runConsultation(cols, rows, statePath, home, false);
    expect(second.execCalls).toEqual([]);
    expect(second.firstLayout!.zoneRows).toBe(bottomZoneRows(panelRows, 50));
    expect(second.ctrlBackslashMs).toBeLessThanOrEqual(500);
  }, 20_000);
});

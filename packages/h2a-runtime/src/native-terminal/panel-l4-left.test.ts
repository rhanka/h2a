import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, describe, expect, it, vi } from "vitest";
import xtermMod from "@xterm/headless";

import {
  DEFAULT_PANEL_SIDE,
  normalizeLayoutConfig,
  resolvePanelSide,
  type RemoteCliConfig,
} from "../config.js";
import type { RegistryEntry } from "../registry.js";
import {
  renderNativeStatusBarLine,
  rightPanelStatusBarHitSpan,
  type NativeStatusBarSnapshot,
} from "../status-projection.js";
import type { NativeTerminalClient } from "./client.js";
import type {
  NativeTerminalControllerLease,
  NativeTerminalReplay,
  NativeTerminalSessionState,
} from "./host.js";
import { createNativeStatusBar, runAttach } from "./op.js";
import {
  RIGHT_PANEL_TOGGLE_SEQUENCE,
  RightPanelController,
  buildRightPanelSnapshot,
  computePanelGeometry,
  outerColToChildCol,
  routePanelMouse,
  type RightPanelSnapshot,
} from "./right-panel.js";
import { runStation, type StationHostClient } from "./station.js";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;
type HeadlessTerm = InstanceType<typeof XtermTerminal>;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeScratchDir(prefix: string): string {
  const base = join(process.cwd(), ".tmp", "l4-tests");
  mkdirSync(base, { recursive: true });
  const dir = join(base, `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

class FakeInput extends EventEmitter {
  readonly isTTY = false;
  readonly resume = vi.fn();
  readonly pause = vi.fn();
  readonly setRawMode = vi.fn();
}

class FakeTtyOut {
  readonly isTTY = true;
  columns: number;
  rows: number;
  readonly chunks: string[] = [];
  constructor(cols: number, rows: number) {
    this.columns = cols;
    this.rows = rows;
  }
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
  text(): string {
    return this.chunks.join("");
  }
}

async function writeTerm(term: HeadlessTerm, data: string): Promise<void> {
  if (data.length === 0) return;
  await new Promise<void>((resolve) => term.write(data, resolve));
}

function cellSignature(
  line: ReturnType<HeadlessTerm["buffer"]["active"]["getLine"]>,
  x: number,
): string {
  const cell = line?.getCell(x);
  if (!cell) return "<missing>";
  const ch = cell.getChars() || " ";
  const w = cell.getWidth();
  const fg = cell.isFgRGB()
    ? `rgb:${cell.getFgColor()}`
    : cell.isFgPalette()
      ? `pal:${cell.getFgColor()}`
      : "def";
  const bg = cell.isBgRGB()
    ? `rgb:${cell.getBgColor()}`
    : cell.isBgPalette()
      ? `pal:${cell.getBgColor()}`
      : "def";
  return `${JSON.stringify(ch)}/w${w}/fg:${fg}/bg:${bg}/b${cell.isBold()}/i${cell.isInverse()}`;
}

function rowText(term: HeadlessTerm, y: number, startX: number, endX: number): string {
  const line = term.buffer.active.getLine(y);
  let out = "";
  for (let x = startX; x < endX; x += 1) {
    const cell = line?.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    out += cell.getChars() || " ";
  }
  return out;
}

function make7Group23PinDataset(home: string): {
  config: RemoteCliConfig;
  registryPath: string;
  entries: RegistryEntry[];
  allPins: Array<{ group: string; convId: string; label: string; project: string; managedName: string }>;
} {
  const groupSpecs: Array<{
    title: string;
    open: boolean;
    permanent?: boolean;
    pinLabels?: string[];
    projects: string[];
  }> = [
    { title: "P0", open: true, permanent: true, pinLabels: ["k8s", "swarm"], projects: ["k8s", "swarm"] },
    {
      title: "P1",
      open: true,
      pinLabels: ["sentropic", "stp-apps", "h2a", "design-system", "engram", "sentbase"],
      projects: ["sentropic", "stp-apps", "h2a", "design-system", "engram", "sentbase"],
    },
    {
      title: "P2",
      open: true,
      pinLabels: ["st-assistant", "surch", "openerp", "opendb", "graphlm", "website", "mcp-wave"],
      projects: ["st-assistant", "surch", "openerp", "opendb", "graphlm", "website", "mcp-wave"],
    },
    {
      title: "P3",
      open: true,
      pinLabels: ["i-cond", "geo-cond", "tkm", "dev-mtl", "influence", "matchid", "ax"],
      projects: ["i-cond", "geo-cond", "tkm", "dev-mtl", "influence", "matchid", "ax"],
    },
    { title: "P4", open: true, pinLabels: ["ab-assistant"], projects: ["ab-assistant", "airbus-sim"] },
    { title: "P5", open: false, pinLabels: [], projects: ["cam-ai", "pokemon"] },
    { title: "Inactifs", open: false, projects: ["ellio", "legacy-a"] }, // pinned intentionally absent
  ];

  const allPins: Array<{ group: string; convId: string; label: string; project: string; managedName: string }> = [];
  const entries: RegistryEntry[] = [];
  const nowIso = new Date().toISOString();
  let seq = 0;

  const groups = groupSpecs.map((spec) => {
    for (const p of spec.projects) {
      mkdirSync(join(home, "src", p), { recursive: true });
    }
    if (spec.pinLabels === undefined) {
      return { title: spec.title, open: spec.open, projects: spec.projects };
    }
    const pinned = spec.pinLabels.map((label) => {
      seq += 1;
      const convId = `11111111-1111-4111-8111-${String(100000000000 + seq)}`;
      const managedName = `h2a-${label}`;
      const cwd = join(home, "src", label);
      allPins.push({ group: spec.title, convId, label, project: label, managedName });
      entries.push({
        id: managedName,
        tool: "claude",
        kind: "local-native",
        cwd,
        tmuxSession: managedName,
        label,
        convId,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      });
      return { convId, label };
    });
    return {
      title: spec.title,
      open: spec.open,
      ...(spec.permanent ? { permanent: true } : {}),
      projects: spec.projects,
      pinned,
    };
  });

  const registryPath = join(home, "registry.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, entries }, null, 2), "utf8");
  const config: RemoteCliConfig = {
    layout: {
      panelSide: "left",
      groups,
    },
  };
  return { config, registryPath, entries, allPins };
}

describe("ARCH.md §2 schema & single layout normalizer", () => {
  it("defaults panelSide to left, reads pinned exactly, and preserves absent pinned + unsupported schemaVersion", () => {
    expect(DEFAULT_PANEL_SIDE).toBe("left");
    expect(resolvePanelSide(undefined)).toBe("left");
    expect(resolvePanelSide({ layout: {} })).toBe("left");
    expect(resolvePanelSide({ layout: { panelSide: "right" } })).toBe("right");

    const normalized = normalizeLayoutConfig({
      groups: [
        {
          title: "P0",
          open: true,
          permanent: true,
          projects: ["k8s", "swarm"],
          pinned: [
            { convId: "conv-k8s", label: "k8s" },
            { convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b", label: "swarm" },
          ],
          managerConvId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
        },
        { title: "P5", open: false, pinned: [] },
        { title: "Inactifs", open: false },
        { title: "FutureV9", schemaVersion: 9 } as never,
      ],
    });
    expect(normalized.panelSide).toBe("left");
    expect(normalized.inactiveProjects).toEqual([]);
    expect(normalized.groups.map((g) => g.title)).toEqual(["P0", "P5", "Inactifs", "FutureV9"]);
    expect(normalized.groups[0]?.pinned).toEqual([
      { convId: "conv-k8s", label: "k8s" },
      { convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b", label: "swarm" },
    ]);
    expect(normalized.groups[1]?.pinned).toEqual([]);
    expect(normalized.groups[2]?.pinned).toBeUndefined();
    expect(normalized.groups[3]?.schemaVersion).toBe(9);
  });
});

describe("ARCH.md §3 L4 — single geometry function, left & right sides, collapse, resize & status toggle", () => {
  it("matches exact 120x40 / 32-col left (default & explicit) and right coordinates", () => {
    const leftDefault = computePanelGeometry({
      totalCols: 120,
      totalRows: 40,
      panelWidth: 32,
      open: true,
      statusBarActive: true,
    });
    expect(leftDefault.side).toBe("left");
    expect(leftDefault.panelStartCol).toBe(1);
    expect(leftDefault.panelEndCol).toBe(32);
    expect(leftDefault.childStartCol).toBe(33);
    expect(leftDefault.childEndCol).toBe(120);
    expect(leftDefault.childCols).toBe(88);
    expect(leftDefault.childColOffset).toBe(32);
    expect(leftDefault.childRows).toBe(39);
    expect(leftDefault.statusBarRow).toBe(40);

    // Click at 32 -> panel, 33 -> child col 1, 120 -> child col 88
    expect(
      routePanelMouse(
        { button: 0, x: 32, y: 5, release: false, wheel: false, shift: false },
        { ...leftDefault, open: leftDefault.panelOpen },
        { cliMouseEnabled: true },
      ).zone,
    ).toBe("panel");
    const leftChild1 = routePanelMouse(
      { button: 0, x: 33, y: 5, release: false, wheel: false, shift: false },
      { ...leftDefault, open: leftDefault.panelOpen },
      { cliMouseEnabled: true },
    );
    expect(leftChild1).toMatchObject({ zone: "cli", forwardToCli: true, childX: 1 });
    const leftChild88 = routePanelMouse(
      { button: 0, x: 120, y: 5, release: false, wheel: false, shift: false },
      { ...leftDefault, open: leftDefault.panelOpen },
      { cliMouseEnabled: true },
    );
    expect(leftChild88).toMatchObject({ zone: "cli", forwardToCli: true, childX: 88 });

    const rightGeom = computePanelGeometry({
      totalCols: 120,
      totalRows: 40,
      panelWidth: 32,
      side: "right",
      open: true,
      statusBarActive: true,
    });
    expect(rightGeom.panelStartCol).toBe(89);
    expect(rightGeom.panelEndCol).toBe(120);
    expect(rightGeom.childStartCol).toBe(1);
    expect(rightGeom.childEndCol).toBe(88);
    expect(rightGeom.childColOffset).toBe(0);
    expect(
      routePanelMouse(
        { button: 0, x: 88, y: 5, release: false, wheel: false, shift: false },
        { ...rightGeom, open: rightGeom.panelOpen },
        { cliMouseEnabled: true },
      ),
    ).toMatchObject({ zone: "cli", forwardToCli: true, childX: 88 });
    expect(
      routePanelMouse(
        { button: 0, x: 89, y: 5, release: false, wheel: false, shift: false },
        { ...rightGeom, open: rightGeom.panelOpen },
        { cliMouseEnabled: true },
      ).zone,
    ).toBe("panel");

    // Collapsed strip (R = 1) and narrow refusal (< 40 child cols)
    const leftClosed = computePanelGeometry({
      totalCols: 120,
      totalRows: 40,
      panelWidth: 32,
      side: "left",
      open: false,
      statusBarActive: true,
    });
    expect(leftClosed).toMatchObject({ reservedCols: 1, panelStartCol: 1, panelEndCol: 1, childStartCol: 2, childCols: 119 });

    const narrow = computePanelGeometry({
      totalCols: 60,
      totalRows: 40,
      panelWidth: 32,
      side: "left",
      open: true,
      statusBarActive: true,
    });
    expect(narrow).toMatchObject({ panelOpen: false, reservedCols: 1, childCols: 59 });

    // Too short (9 rows): R = 0, child recovers full width
    const short = computePanelGeometry({
      totalCols: 120,
      totalRows: 9,
      panelWidth: 32,
      side: "left",
      open: true,
      statusBarActive: false,
    });
    expect(short).toMatchObject({ panelActive: false, reservedCols: 0, childStartCol: 1, childEndCol: 120, childCols: 120 });
  });

  it("places status bar toggle at the configured edge and derives hit span from the rendered token", () => {
    const base: NativeStatusBarSnapshot = {
      cli: "claude",
      sessionName: "h2a-k8s",
      linkState: "attached",
      role: "owner",
      workload: {
        j: { open: 0, attention: 0, degraded: false },
        i: { waiting: 0, degraded: false },
        l: { active: 0, attention: 0, degraded: false },
      },
      delegatedSessions: 0,
      gateway: { state: "off", clientSessionId: "h2a-k8s" },
    };

    const leftMarker = { enabled: true, lit: true, degraded: false, side: "left" as const };
    const leftLine = renderNativeStatusBarLine({ ...base, rightPanelMarker: leftMarker }, 120);
    expect(leftLine.startsWith(" ▸▸* ")).toBe(true);
    const leftSpan = rightPanelStatusBarHitSpan(120, leftMarker)!;
    expect(leftSpan).toEqual({ startCol: 1, endCol: 5 });

    const rightMarker = { enabled: true, lit: false, degraded: false, side: "right" as const };
    const rightLine = renderNativeStatusBarLine({ ...base, rightPanelMarker: rightMarker }, 120);
    expect(rightLine.endsWith(" ▸▸ ")).toBe(true);
    const rightSpan = rightPanelStatusBarHitSpan(120, rightMarker)!;
    expect(rightSpan).toEqual({ startCol: 117, endCol: 120 });
  });

  it("handles click/drag/release child-local mouse coords, CPR translation, F12, resize, and 9-row recovery on left & right", () => {
    const snap: RightPanelSnapshot = buildRightPanelSnapshot({
      currentSessionId: "s1",
      groups: [
        { title: "P0", sessions: [{ id: "s1", label: "k8s", status: "running" }] },
        { title: "P1", sessions: [{ id: "s2", label: "h2a", status: "idle" }] },
      ],
      decisions: [],
    });

    for (const side of ["left", "right"] as const) {
      const out = new FakeTtyOut(120, 40);
      const panel = new RightPanelController({
        stdout: out,
        snapshot: snap,
        side,
        width: 32,
        resizable: true,
        clickActivates: true,
      });
      panel.setOpen(true, { focus: true });
      panel.paint();

      const g = panel.geometry();
      expect(g.reservedCols).toBe(32);
      expect(g.childCols).toBe(88);
      expect(g.panelStartCol).toBe(side === "left" ? 1 : 89);

      // Click second tab on row 1 at its rendered span
      const p1Span = panel.tabHitSpans()[1]!;
      expect(p1Span.startCol).toBeGreaterThanOrEqual(g.panelStartCol);
      expect(p1Span.endCol).toBeLessThanOrEqual(g.panelEndCol);
      const tabClick = panel.handleInput(`\x1b[<0;${p1Span.startCol};1M`, { cliMouseEnabled: true });
      expect(tabClick.actions).toEqual([{ type: "select-tab", index: 1 }]);
      expect(panel.activeTabIndex).toBe(1);

      // Click, drag, release inside child rectangle -> child-local coords!
      const childStart = g.childStartCol;
      const press = panel.handleInput(`\x1b[<0;${childStart};5M`, { cliMouseEnabled: true, cliMouseMode: 1002, cliMouseEncoding: "sgr" });
      const drag = panel.handleInput(`\x1b[<32;${childStart + 10};6M`, { cliMouseEnabled: true, cliMouseMode: 1002, cliMouseEncoding: "sgr" });
      const release = panel.handleInput(`\x1b[<0;${g.childEndCol};6m`, { cliMouseEnabled: true, cliMouseMode: 1002, cliMouseEncoding: "sgr" });
      expect(press.forward).toBe("\x1b[<0;1;5M");
      expect(drag.forward).toBe("\x1b[<32;11;6M");
      expect(release.forward).toBe("\x1b[<0;88;6m");
      expect(press.forwardedMouse?.[0]).toMatchObject({ x: 1, y: 5 });

      // CPR translation on left (including 1-byte fragmentation)
      if (side === "left") {
        const cprChunks = [...Buffer.from("\x1b[5;39R")];
        let collected = "";
        for (const byte of cprChunks) {
          const res = panel.handleInputBytes(Uint8Array.of(byte), { cliMouseEnabled: false });
          if (res.forward) collected += res.forward;
        }
        expect(collected).toBe("\x1b[5;7R");

        const decxcpr = panel.handleInput("\x1b[?8;33R", { cliMouseEnabled: false });
        expect(decxcpr.forward).toBe("\x1b[?8;1R");
      }

      // F12 collapses to 1-col strip, click on strip reopens
      panel.handleInput(RIGHT_PANEL_TOGGLE_SEQUENCE, { cliMouseEnabled: true });
      expect(panel.isOpen()).toBe(false);
      expect(panel.reservedCols()).toBe(1);
      const stripCol = side === "left" ? 1 : 120;
      panel.handleInput(`\x1b[<0;${stripCol};10M`, { cliMouseEnabled: true });
      expect(panel.isOpen()).toBe(true);
      expect(panel.hasPanelFocus()).toBe(true);

      // Resize to 9 rows -> child recovers full width (R = 0), focus suspended;
      // resize back to 40 rows -> usable panel and original focus restored!
      out.rows = 9;
      panel.onResize();
      expect(panel.reservedCols()).toBe(0);
      expect(panel.childCols(120)).toBe(120);
      expect(panel.hasPanelFocus()).toBe(false);

      out.rows = 40;
      panel.onResize();
      expect(panel.reservedCols()).toBe(32);
      expect(panel.isOpen()).toBe(true);
      expect(panel.hasPanelFocus()).toBe(true);
      expect(outerColToChildCol(panel.geometry(), side === "left" ? 33 : 1)).toBe(1);
    }
  });
});

describe("ARCH.md §3 L4 — PTY cell-for-cell fidelity on LEFT and RIGHT in runAttach", () => {
  for (const side of ["left", "right"] as const) {
    for (const statusBar of [true, false]) {
      it(`preserves child rectangle & panel cells across full ANSI corpus (side=${side}, statusBar=${statusBar})`, async () => {
        const totalCols = 120;
        const totalRows = 30;
        const panelWidth = 32;
        const geom = computePanelGeometry({
          totalCols,
          totalRows,
          panelWidth,
          side,
          open: true,
          statusBarActive: statusBar,
        });
        const { childCols, childRows, panelRows } = geom;

        const corpus = [
          `\x1b[1;1H${"A".repeat(childCols)}OVERFLOW_WRAP\r\n${"B".repeat(childCols)}\bZ`,
          `\x1b[4;1H${"X".repeat(childCols - 1)}中AFTER\x1b[?7l\x1b[6;1H${"Y".repeat(childCols + 5)}\x1b[?7h`,
          `\x1b[7;${childCols - 2}H\tT\x1b[8;${childCols + 20}HCUP\x1b[9;1H\x1b[${childCols + 15}GCHA\x1b[10;1H\x1b[5;3H\x1b[20DCUB_CLAMP`,
          `\x1b[1;1H\x1b[44m\x1b[1;10H\x1b[K\x1b[2;15H\x1b[1K\x1b[3;5H\x1b[2K\x1b[4;${childCols - 4}H\x1b[30X\x1b[0m`,
          `\x1b[5;1H${"0123456789".repeat(Math.ceil(childCols / 10)).slice(0, childCols)}\x1b[5;3H\x1b[5@\x1b[5;3H\x1b[5P`,
          `\x1b[6;${childCols - 3}HR\x1b[15b`,
          `\x1b[2;12r\x1b[3;1HLINE_A\x1b[2L\x1b[1M\x1b[2S\x1b[1T\x1b[r`,
          `\x1b[4;10H\x1b[J\x1b[2;5H\x1b[1J\x1b[2J\x1b[!p\x1b[1;1HAFTER_DECSTR`,
          `\x1b[?1049h\x1b[1;1H${"M".repeat(childCols + 12)}\x1b[3;1H\x1b[2KALT_OK\x1b[?1049l\x1b[2;1HBACK_NORMAL`,
          `\x1b[3;7H\x1b7\x1b[1;1HMOVED\x1b8RESTORED`,
        ];

        const stdin = new FakeInput();
        const stdout = new FakeTtyOut(totalCols, totalRows);
        const resizes: Array<{ cols: number; rows: number }> = [];
        let readStep = 0;
        let chunksBeforeDetach: number | undefined;

        const state: NativeTerminalSessionState = {
          id: "h2a-alpha",
          pid: 4242,
          status: "running",
          exit: null,
          stopSignal: null,
          generation: "gen-l4",
          incarnation: "inc-l4",
          latestSeq: 0,
          controllerEpoch: 1,
          controlled: true,
          controller: null,
          cols: childCols,
          rows: childRows,
        };
        const lease: NativeTerminalControllerLease = {
          role: "controller",
          id: "h2a-alpha",
          controllerId: "ctrl-l4",
          generation: "gen-l4",
          incarnation: "inc-l4",
          epoch: 1,
        };
        const client: Pick<
          NativeTerminalClient,
          "readOutput" | "state" | "acquireController" | "releaseController" | "write" | "resize" | "close"
        > = {
          state: vi.fn(async () => state),
          acquireController: vi.fn(async () => lease),
          releaseController: vi.fn(async () => ({
            id: "h2a-alpha",
            generation: "gen-l4",
            incarnation: "inc-l4",
            controllerEpoch: 1,
          })),
          write: vi.fn(async () => undefined),
          resize: vi.fn(async (_l, c, r) => {
            resizes.push({ cols: c, rows: r });
          }),
          close: vi.fn(),
          readOutput: vi.fn(async (): Promise<NativeTerminalReplay> => {
            readStep += 1;
            if (readStep === 1) {
              // Open panel via F12 right after initial attach
              stdin.emit("data", Buffer.from(RIGHT_PANEL_TOGGLE_SEQUENCE, "utf8"));
              return { generation: "gen-l4", incarnation: "inc-l4", gap: null, latestSeq: 0, chunks: [] };
            }
            const idx = readStep - 2;
            if (idx < corpus.length) {
              return {
                generation: "gen-l4",
                incarnation: "inc-l4",
                gap: null,
                latestSeq: idx + 1,
                chunks: [{ seq: idx + 1, data: corpus[idx]! }],
              };
            }
            chunksBeforeDetach = stdout.chunks.length;
            stdin.emit("data", Buffer.from([0x1c]));
            return { generation: "gen-l4", incarnation: "inc-l4", gap: null, latestSeq: corpus.length, chunks: [] };
          }),
        };

        const snapshot = buildRightPanelSnapshot({
          currentSessionId: "h2a-alpha",
          groups: [{ title: "P0", sessions: [{ id: "h2a-alpha", label: "alpha", status: "running" }] }],
          decisions: [],
        });

        const exitCode = await runAttach(
          "h2a-alpha",
          {
            stdin: stdin as unknown as NodeJS.ReadStream,
            stdout: stdout as unknown as NodeJS.WriteStream,
            connect: async () => client as NativeTerminalClient,
            now: () => 1_700_000_000_000,
            delay: async () => {},
            onResize: () => {},
            offResize: () => {},
          },
          {
            statusBar: statusBar ? { enabled: true, env: { H2A_STATUS_BAR: "1" } } : false,
            rightPanel: { enabled: true, side, width: panelWidth, snapshot },
          },
        );
        expect(exitCode).toBe(0);
        expect(resizes).toContainEqual({ cols: childCols, rows: childRows });

        // Replay outer chunks into outer @xterm/headless (up to before detach teardown)
        const outer = new XtermTerminal({ cols: totalCols, rows: totalRows, scrollback: 0, allowProposedApi: true });
        const ref = new XtermTerminal({ cols: childCols, rows: childRows, scrollback: 0, allowProposedApi: true });
        const preDetach = stdout.chunks.slice(0, chunksBeforeDetach).join("");
        await writeTerm(outer, preDetach);
        for (const batch of corpus) {
          await writeTerm(ref, batch);
        }

        const childOffsetX = geom.childColOffset;
        for (let y = 0; y < childRows; y += 1) {
          const outerLine = outer.buffer.active.getLine(y);
          const refLine = ref.buffer.active.getLine(y);
          for (let x = 0; x < childCols; x += 1) {
            const actual = cellSignature(outerLine, childOffsetX + x);
            const expected = cellSignature(refLine, x);
            if (actual !== expected) {
              expect(
                actual,
                `side=${side} statusBar=${statusBar} row=${y + 1} childCol=${x + 1} (outerCol=${childOffsetX + x + 1})\n` +
                  `  outer: ${JSON.stringify(rowText(outer, y, childOffsetX, childOffsetX + childCols))}\n` +
                  `  ref:   ${JSON.stringify(rowText(ref, y, 0, childCols))}`,
              ).toBe(expected);
            }
          }
        }
        // Verify panel header rendered inside the panel rectangle on row 1
        const panelHeader = rowText(outer, 0, geom.panelStartCol - 1, geom.panelEndCol);
        expect(panelHeader).toContain("[P0]");
        expect(panelRows).toBeGreaterThanOrEqual(29);
        outer.dispose();
        ref.dispose();
      });
    }
  }
});

describe("Increment 1 — Read-only lazy consultation mode (7 groups, 23 pins, left panel, <= 1s clickable)", () => {
  it("lists P0..Inactifs in order on LEFT, launches 0 processes at startup, opens only clicked session, and is clickable <= 1s", async () => {
    const root = makeScratchDir("inc1-consult");
    const home = join(root, "home");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    const { config, registryPath, allPins } = make7Group23PinDataset(home);
    expect(allPins).toHaveLength(23);

    const configPath = join(home, ".config", "sentropic", "h2a", "config.json");
    mkdirSync(join(home, ".config", "sentropic", "h2a"), { recursive: true });
    writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
    const configBefore = readFileSync(configPath, "utf8");

    // Simulate 1 already-live session (k8s in P0) and 22 dead pinned sessions, behind a SLOW 400ms host!
    const livePin = allPins[0]!; // k8s in P0
    const deadPin = allPins.find((p) => p.label === "ab-assistant")!; // P4
    const endpoint = join(root, "host-0.sock");
    const liveSessions: NativeTerminalSessionState[] = [
      {
        id: livePin.managedName,
        generation: "gen-inc1",
        incarnation: "inc-0",
        pid: 60_000,
        status: "running",
        latestSeq: 0,
        exit: null,
        stopSignal: null,
        controlled: false,
        controller: null,
        controllerEpoch: 0,
        cols: 88,
        rows: 39,
      },
    ];
    const acquiredIds: string[] = [];
    const execCalls: Array<{ args: readonly string[]; cwd: string }> = [];
    const setPortfolioOpenCalls: Array<{ title: string; open: boolean }> = [];

    const client: StationHostClient = {
      ping: async () => ({ generation: "gen-inc1", hostPid: 9999, protocolVersion: 1 }),
      list: async () => liveSessions,
      state: async (id) => {
        const found = liveSessions.find((s) => s.id === id);
        if (!found) throw new Error(`missing ${id}`);
        return found;
      },
      readOutput: async (id) => ({
        generation: "gen-inc1",
        incarnation: "inc-0",
        chunks: [],
        gap: null,
        latestSeq: 0,
        state: liveSessions.find((s) => s.id === id),
      }),
      acquireController: async (id, controllerId) => {
        acquiredIds.push(id);
        return {
          role: "controller",
          id,
          generation: "gen-inc1",
          incarnation: "inc-0",
          epoch: 1,
          controllerId,
        };
      },
      releaseController: async (lease) => ({
        id: lease.id,
        generation: lease.generation,
        incarnation: lease.incarnation,
        controllerEpoch: lease.epoch,
      }),
      write: async () => undefined,
      resize: async () => undefined,
      close: () => {},
    };

    const stdin = new FakeInput();
    const outer = new XtermTerminal({ cols: 120, rows: 45, scrollback: 0, allowProposedApi: true });
    const tStart = performance.now();
    let firstPaintMs: number | undefined;
    let portfolioClickMs: number | undefined;
    let clickPhase = 0;

    const stdout = {
      columns: 120,
      rows: 45,
      isTTY: false,
      write(chunk: string) {
        outer.write(chunk);
        const plain = String(chunk).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
        if (firstPaintMs === undefined && plain.includes("P0") && plain.includes("Inactifs")) {
          firstPaintMs = performance.now() - tStart;
          // Verify zero launches & zero acquisitions at startup!
          expect(execCalls).toEqual([]);
          expect(acquiredIds).toEqual([]);
          // Click on tab P2 on row 1 inside the LEFT panel (columns 1..32)!
          // Row 1 is `[P0] P1 P2 P3 P4 P5 Inactifs` -> `[P0]` = 1..4, `P1` = 6..7, `P2` = 9..10
          clickPhase = 1;
          setImmediate(() => {
            stdin.emit("data", Buffer.from("\x1b[<0;9;1M\x1b[<0;9;1m"));
          });
        } else if (clickPhase === 1 && plain.includes("[P2]")) {
          portfolioClickMs = performance.now() - tStart;
          clickPhase = 2;
          // Still ZERO launches after clicking a portfolio tab!
          expect(execCalls).toEqual([]);
          expect(acquiredIds).toEqual([]);
          // Click closed group P5 to toggle locally (read-only: zero writes, zero launches)
          // Tree rows (1-based outer row):
          // Row 1: header
          // Row 2: P0 (2) + rows 3..4 (k8s, swarm)
          // Row 5: P1 (6) + rows 6..11
          // Row 12: P2 (7) + rows 13..19
          // Row 20: P3 (7) + rows 21..27
          // Row 28: P4 (1) + row 29 (ab-assistant)
          // Row 30: P5 (0)
          // Row 31: Inactifs (0)
          setImmediate(() => {
            // Click P5 header (col 5, row 30) -> read-only toggle
            stdin.emit("data", Buffer.from("\x1b[<0;5;30M\x1b[<0;5;30m"));
            // Click ONLY ab-assistant (col 5, row 29) -> launches ONLY ab-assistant!
            stdin.emit("data", Buffer.from("\x1b[<0;5;29M\x1b[<0;5;29m"));
          });
        }
        return true;
      },
    };

    const exitCode = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Math.round(performance.now() - tStart),
        delay: (ms) => new Promise((r) => setTimeout(r, ms)),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => [endpoint],
        connect: async () => {
          // Simulate slow 400 ms host inventory
          await new Promise((r) => setTimeout(r, 400));
          return client;
        },
        setPortfolioOpen: (title, open) => {
          setPortfolioOpenCalls.push({ title, open });
        },
        execH2a: async (req) => {
          execCalls.push({ args: req.args, cwd: req.cwd });
          // Simulate newly launched session becoming live!
          liveSessions.push({
            id: deadPin.managedName,
            generation: "gen-inc1",
            incarnation: "inc-ab",
            pid: 60_001,
            status: "running",
            latestSeq: 0,
            exit: null,
            stopSignal: null,
            controlled: false,
            controller: null,
            controllerEpoch: 0,
            cols: 88,
            rows: 39,
          });
          return { ok: true, stdout: "" };
        },
      },
      {
        locale: "en",
        lazy: true,
        panel: {
          side: "left",
          width: 32,
          snapshotOptions: {
            home,
            config,
            registryPath,
            h2aRoot,
            env: {},
            trackSources: [],
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () =>
            Math.round(performance.now() - tStart),
          ),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "relaunch" && ev.phase === "done") {
            setTimeout(() => {
              stdin.emit("data", Buffer.from([0x1c]));
            }, 30);
          }
        },
      },
    );

    expect(exitCode).toBe(0);
    expect(firstPaintMs).toBeDefined();
    expect(firstPaintMs!).toBeLessThanOrEqual(1_000);
    expect(portfolioClickMs).toBeDefined();
    expect(portfolioClickMs!).toBeLessThanOrEqual(1_000);

    // Read-only consultation: zero config writes
    expect(setPortfolioOpenCalls).toEqual([]);
    expect(readFileSync(configPath, "utf8")).toBe(configBefore);

    // Clicking ab-assistant launched ONLY ab-assistant (1 of 23!)
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.args).toContain("--resume");
    expect(execCalls[0]!.args).toContain(deadPin.convId);

    // Verify rendered left panel occupies columns 1..32 with groups in exact order P0..Inactifs
    await writeTerm(outer, "");
    const leftLines: string[] = [];
    for (let y = 0; y < 32; y += 1) {
      leftLines.push(rowText(outer, y, 0, 32));
    }
    const leftText = leftLines.join("\n");
    const p0Idx = leftText.indexOf("P0 (2)");
    const p1Idx = leftText.indexOf("P1 (6)");
    const p2Idx = leftText.indexOf("P2 (7)");
    const p3Idx = leftText.indexOf("P3 (7)");
    const p4Idx = leftText.indexOf("P4 (1)");
    const p5Idx = leftText.indexOf("P5 (0)");
    const inactifsIdx = leftText.indexOf("Inactifs (0)");
    expect(p0Idx).toBeGreaterThan(-1);
    expect(p1Idx).toBeGreaterThan(p0Idx);
    expect(p2Idx).toBeGreaterThan(p1Idx);
    expect(p3Idx).toBeGreaterThan(p2Idx);
    expect(p4Idx).toBeGreaterThan(p3Idx);
    expect(p5Idx).toBeGreaterThan(p4Idx);
    expect(inactifsIdx).toBeGreaterThan(p5Idx);
    expect(leftText).toContain("ab-assistant");
    expect(leftText).toContain("swarm");
    // Right columns [33..120] had NO panel text painted into them
    const rightHeader = rowText(outer, 0, 32, 120).trim();
    expect(rightHeader).toBe("");
    outer.dispose();
  }, 10_000);

  it("attaches directly to an already-live pinned session on click with zero process launches", async () => {
    const root = makeScratchDir("inc1-live-click");
    const home = join(root, "home");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    const { config, registryPath, allPins } = make7Group23PinDataset(home);
    const livePin = allPins[0]!; // k8s in P0 (row 3)
    const endpoint = join(root, "host-live.sock");
    const liveSession: NativeTerminalSessionState = {
      id: livePin.managedName,
      generation: "gen-live",
      incarnation: "inc-live",
      pid: 61_000,
      status: "running",
      latestSeq: 0,
      exit: null,
      stopSignal: null,
      controlled: false,
      controller: null,
      controllerEpoch: 0,
      cols: 88,
      rows: 39,
    };

    const acquired: string[] = [];
    const execCalls: string[][] = [];
    const client: StationHostClient = {
      ping: async () => ({ generation: "gen-live", hostPid: 9998, protocolVersion: 1 }),
      list: async () => [liveSession],
      state: async () => liveSession,
      readOutput: async () => ({
        generation: "gen-live",
        incarnation: "inc-live",
        chunks: [],
        gap: null,
        latestSeq: 0,
        state: liveSession,
      }),
      acquireController: async (id, controllerId) => {
        acquired.push(id);
        return {
          role: "controller",
          id,
          generation: "gen-live",
          incarnation: "inc-live",
          epoch: 1,
          controllerId,
        };
      },
      releaseController: async (lease) => ({
        id: lease.id,
        generation: lease.generation,
        incarnation: lease.incarnation,
        controllerEpoch: lease.epoch,
      }),
      write: async () => undefined,
      resize: async () => undefined,
      close: () => {},
    };

    const stdin = new FakeInput();
    const stdout = new FakeTtyOut(120, 45);
    let clicked = false;

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Date.now(),
        delay: (ms) => new Promise((r) => setTimeout(r, ms)),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => [endpoint],
        connect: async () => client,
        execH2a: async (req) => {
          execCalls.push([...req.args]);
          return { ok: true, stdout: "" };
        },
      },
      {
        locale: "en",
        lazy: true,
        panel: {
          side: "left",
          width: 32,
          snapshotOptions: { home, config, registryPath, h2aRoot, env: {}, trackSources: [] },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => Date.now()),
        onCrashLog: () => {},
        onEvent: (ev) => {
          // Wait until live inventory merged k8s as live, then click k8s (row 3, col 5)
          if (
            !clicked &&
            ev.type === "snapshot" &&
            ev.snapshot.workspaces[0]?.pinned?.[0]?.sessionId === livePin.managedName
          ) {
            clicked = true;
            // Zero auto-attach before click!
            expect(acquired).toEqual([]);
            setImmediate(() => {
              stdin.emit("data", Buffer.from("\x1b[<0;5;3M\x1b[<0;5;3m"));
            });
          }
          if (ev.type === "displayed" && ev.sessionId === livePin.managedName) {
            setImmediate(() => {
              stdin.emit("data", Buffer.from([0x1c]));
            });
          }
        },
      },
    );

    expect(code).toBe(0);
    expect(execCalls).toEqual([]);
    expect(acquired).toEqual([livePin.managedName]);
  }, 10_000);
});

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
import { assertSafeName } from "../delegate.js";
import type { RegistryEntry } from "../registry.js";
import {
  renderNativeStatusBarLine,
  rightPanelStatusBarHitSpan,
  type NativeStatusBarSnapshot,
} from "../status-projection.js";
import { localSessionName, slugify } from "../tmux.js";
import {
  collectActiveWriters,
  type ActiveWriterProbes,
} from "./active-writers.js";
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
import {
  buildLiveRightPanelSnapshot,
  resolvePinnedRowsForGroup,
  safePinnedRunSlug,
} from "./right-panel-snapshot.js";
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

const makeTempDir = makeScratchDir;

function findLeftPanelAgentRow(rawOutput: string, label: string): number {
  const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const re = /\x1b\[(\d+);1H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  const rows = new Map<number, string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawOutput)) !== null) rows.set(Number(m[1]), strip(m[2]!));
  for (const [rowNum, text] of rows) {
    if (
      !text.includes("[Décisions]") &&
      !text.includes("[Suivi]") &&
      (text.includes(`· ${label}`) || text.includes(`·${label}`) ||
        text.trimStart().toLowerCase().replace(/^[▾▸] /u, "").startsWith(`⚑ ${label.toLowerCase()} `))
    ) {
      return rowNum;
    }
  }
  for (const [rowNum, text] of rows) {
    if (text.includes(label) && !text.includes("▾") && !text.includes("▸")) return rowNum;
  }
  return -1;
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
      pinLabels: ["sentropic", "a01-abcd", "h2a", "design-system", "a04-ab", "p04-abcd"],
      projects: ["sentropic", "a01-abcd", "h2a", "design-system", "a04-ab", "p04-abcd"],
    },
    {
      title: "P2",
      open: true,
      pinLabels: ["a05-abcdefgh", "p06-a", "p07-abc", "p08-ab", "p09-abc", "a07-abc", "p11-abcd"],
      projects: ["a05-abcdefgh", "p06-a", "p07-abc", "p08-ab", "p09-abc", "a07-abc", "p11-abcd"],
    },
    {
      title: "P3",
      open: true,
      pinLabels: ["a08-ab", "a10-abcd", "p14", "p16-abc", "p17-abcde", "a11-abc", "pj"],
      projects: ["a08-ab", "a10-abcd", "p14", "p16-abc", "p17-abcde", "a11-abc", "pj"],
    },
    { title: "P4", open: true, pinLabels: ["a12-abcdefgh"], projects: ["a12-abcdefgh", "client-sim"] },
    { title: "P5", open: false, pinLabels: [], projects: ["p37-ab", "a21-abc"] },
    { title: "Inactifs", open: false, projects: ["p15-a", "legacy-a"] }, // pinned intentionally absent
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
            { convId: "f0000000-0000-4000-8000-000000000931", label: "swarm" },
          ],
          managerConvId: "f0000000-0000-4000-8000-000000000931",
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
      { convId: "f0000000-0000-4000-8000-000000000931", label: "swarm" },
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

      // Click bottom view switcher ("Tracking") at its exact rendered viewHitSpan inside the panel
      const trkSpan = panel.viewHitSpans().find((s) => s.view === "track")!;
      expect(trkSpan.startCol).toBeGreaterThanOrEqual(g.panelStartCol);
      expect(trkSpan.endCol).toBeLessThanOrEqual(g.panelEndCol);
      const viewClick = panel.handleInput(`\x1b[<0;${trkSpan.startCol};${panel.viewFooterRow()!}M`, { cliMouseEnabled: true });
      expect(viewClick.actions).toEqual([{ type: "select-view", view: "track" }]);
      expect(panel.bottomView()).toBe("track");

      // Cycle portfolio with Tab -> activeTabIndex becomes 1
      const tabAct = panel.handleInput("\t", { cliMouseEnabled: false });
      expect(tabAct.actions).toEqual([{ type: "select-tab", index: 1 }]);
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
        // Verify panel header and portfolio rendered inside the panel rectangle
        const panelHeader = rowText(outer, 0, geom.panelStartCol - 1, geom.panelEndCol);
        expect(panelHeader).toContain("Portefeuilles");
        const panelRow1 = rowText(outer, 1, geom.panelStartCol - 1, geom.panelEndCol);
        expect(panelRow1).toContain("P0");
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
    const deadPin = allPins.find((p) => p.label === "a12-abcdefgh")!; // P4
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
      readOutput: async (id) => {
        const found = liveSessions.find((s) => s.id === id);
        return {
          generation: "gen-inc1",
          incarnation: "inc-0",
          chunks: [],
          gap: null,
          latestSeq: 0,
          ...(found !== undefined ? { state: found } : {}),
        };
      },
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
    const outer = new XtermTerminal({ cols: 120, rows: 100, scrollback: 0, allowProposedApi: true });
    const tStart = performance.now();
    let firstPaintMs: number | undefined;
    let portfolioClickMs: number | undefined;
    let clickPhase = 0;

    const findPaintedRow = (needle: string): number => {
      for (let y = 0; y < 100; y += 1) {
        if (rowText(outer, y, 0, 32).includes(needle)) return y + 1;
      }
      return -1;
    };

    const stdout = {
      columns: 120,
      rows: 100,
      isTTY: false,
      write(chunk: string) {
        outer.write(chunk);
        const plain = String(chunk).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
        if (firstPaintMs === undefined && plain.includes("P0") && plain.includes("Inactifs")) {
          firstPaintMs = performance.now() - tStart;
          // Verify zero launches & zero acquisitions at startup!
          expect(execCalls).toEqual([]);
          expect(acquiredIds).toEqual([]);
          clickPhase = 1;
          setImmediate(async () => {
            await new Promise<void>((r) => outer.write("", r));
            // Click closed group P5 header inside LEFT panel -> read-only toggle open, ZERO launches!
            const p5Row = findPaintedRow("▸ P5");
            expect(p5Row).toBeGreaterThan(1);
            stdin.emit("data", Buffer.from(`\x1b[<0;5;${p5Row}M\x1b[<0;5;${p5Row}m`));
          });
        } else if (clickPhase === 1 && plain.includes("▾ P5")) {
          portfolioClickMs = performance.now() - tStart;
          clickPhase = 2;
          // Still ZERO launches after clicking a portfolio!
          expect(execCalls).toEqual([]);
          expect(acquiredIds).toEqual([]);
          setImmediate(async () => {
            await new Promise<void>((r) => outer.write("", r));
            // Click ONLY a12-abcdefgh agent row -> launches ONLY a12-abcdefgh (1 of 23)!
            let abRow = -1;
            for (let y = 0; y < 100; y += 1) {
              const txt = rowText(outer, y, 0, 32);
              if (txt.includes("a12-abcdefgh") && !txt.includes("▾")) abRow = y + 1;
            }
            expect(abRow).toBeGreaterThan(1);
            stdin.emit("data", Buffer.from(`\x1b[<0;12;${abRow}M\x1b[<0;12;${abRow}m`));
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

    // Inc2: in --lazy mode, clicking a portfolio persists its `open` state (via canonical groupKey)
    // while launching NOTHING (still zero launches for P5; only explicit click on a12-abcdefgh launched).
    expect(setPortfolioOpenCalls).toEqual([{ title: "title:P5", open: true }]);
    expect(readFileSync(configPath, "utf8")).toBe(configBefore);

    // Clicking a12-abcdefgh launched ONLY a12-abcdefgh (1 of 23!)
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.args).toContain("--resume");
    expect(execCalls[0]!.args).toContain(deadPin.convId);

    // Verify rendered left panel occupies columns 1..32 with groups in exact order P0..Inactifs (without (N) counts)
    await writeTerm(outer, "");
    const leftLines: string[] = [];
    for (let y = 0; y < 65; y += 1) {
      leftLines.push(rowText(outer, y, 0, 32));
    }
    const leftText = leftLines.join("\n");
    const p0Idx = leftText.indexOf("▾ P0");
    const p1Idx = leftText.indexOf("▾ P1");
    const p2Idx = leftText.indexOf("▾ P2");
    const p3Idx = leftText.indexOf("▾ P3");
    const p4Idx = leftText.indexOf("▾ P4");
    const p5Idx = leftText.indexOf("▾ P5");
    const inactifsIdx = leftText.indexOf("▸ Inactifs");
    expect(p0Idx).toBeGreaterThan(-1);
    expect(p1Idx).toBeGreaterThan(p0Idx);
    expect(p2Idx).toBeGreaterThan(p1Idx);
    expect(p3Idx).toBeGreaterThan(p2Idx);
    expect(p4Idx).toBeGreaterThan(p3Idx);
    expect(p5Idx).toBeGreaterThan(p4Idx);
    expect(inactifsIdx).toBeGreaterThan(p5Idx);
    expect(leftText).not.toContain("P0 (");
    expect(leftText).toContain("a12-abcdefgh");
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
    let liveSession: NativeTerminalSessionState = {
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
        liveSession = { ...liveSession, controlled: true, controllerEpoch: 1 };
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
          // Wait until live inventory merged k8s as live, then click the conductor on its repo row
          if (
            !clicked &&
            ev.type === "snapshot" &&
            ev.snapshot.workspaces[0]?.pinned?.[0]?.sessionId === livePin.managedName
          ) {
            clicked = true;
            // Zero auto-attach before click!
            expect(acquired).toEqual([]);
            setImmediate(() => {
              const k8sRow = findLeftPanelAgentRow(stdout.text(), livePin.label);
              expect(k8sRow).toBeGreaterThan(1);
              stdin.emit("data", Buffer.from(`\x1b[<0;12;${k8sRow}M\x1b[<0;12;${k8sRow}m`));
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

describe("Increment 1.1 — Blocker 1: single-writer guard across tmux (h2a-*/remote-*/rc-*), ~/.claude/sessions, /proc & registry", () => {
  it("detects active external writers from tmux, ~/.claude/sessions/*.json, /proc and registry, and marks them active ailleurs with no relaunch", async () => {
    const root = makeScratchDir("inc11-writers-unit");
    const home = join(root, "home");
    const nowIso = new Date().toISOString();
    const convTmuxH2a = "22222222-2222-4222-8222-100000000001";
    const convTmuxRemote = "22222222-2222-4222-8222-100000000002";
    const convTmuxRc = "22222222-2222-4222-8222-100000000003";
    const convClaudeFile = "22222222-2222-4222-8222-100000000004";
    const convProc = "22222222-2222-4222-8222-100000000005";
    const convRegistryPid = "22222222-2222-4222-8222-100000000006";
    const convDead = "22222222-2222-4222-8222-100000000007";

    for (const proj of ["a", "b", "c", "d", "e", "f", "g"]) {
      const cwd = join(home, "src", proj);
      mkdirSync(cwd, { recursive: true });
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
      mkdirSync(join(home, ".claude", "projects", encoded), { recursive: true });
    }
    const writeTranscript = (proj: string, convId: string) => {
      const cwd = join(home, "src", proj);
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
      writeFileSync(join(home, ".claude", "projects", encoded, `${convId}.jsonl`), "{}\n", "utf8");
    };
    writeTranscript("a", convTmuxH2a);
    writeTranscript("b", convTmuxRemote);
    writeTranscript("c", convTmuxRc);
    writeTranscript("d", convClaudeFile);
    writeTranscript("e", convProc);
    writeTranscript("f", convRegistryPid);
    writeTranscript("g", convDead);

    // ~/.claude/sessions/<pid>.json (one live Claude PID, one stale dead PID for convDead)
    const sessionsDir = join(home, ".claude", "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, "51004.json"),
      JSON.stringify({ pid: 51004, sessionId: convClaudeFile, cwd: join(home, "src", "d") }),
      "utf8",
    );
    writeFileSync(
      join(sessionsDir, "51999.json"),
      JSON.stringify({ pid: 51999, sessionId: convDead, cwd: join(home, "src", "g") }),
      "utf8",
    );

    const registryPath = join(home, "registry.json");
    const entries: RegistryEntry[] = [
      {
        id: "a",
        tool: "claude",
        kind: "local-tmux",
        cwd: join(home, "src", "a"),
        tmuxSession: "h2a-a",
        label: "a",
        convId: convTmuxH2a,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      {
        id: "b",
        tool: "claude",
        kind: "local-tmux",
        cwd: join(home, "src", "b"),
        tmuxSession: "remote-b",
        label: "b",
        convId: convTmuxRemote,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      {
        id: convRegistryPid,
        tool: "claude",
        kind: "local",
        cwd: join(home, "src", "f"),
        label: "f",
        pid: 51006,
        convId: convRegistryPid,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "hook",
        sessionClass: "human",
      },
    ];
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }, null, 2), "utf8");

    const probes: ActiveWriterProbes = {
      listTmuxPanes: async () => ({
        known: true,
        panes: [
          { sessionName: "h2a-a", panePid: 50001 },
          { sessionName: "remote-b", panePid: 50002 },
          {
            sessionName: "rc-c",
            panePid: 50003,
            paneStartCommand: `claude --resume ${convTmuxRc}`,
          },
        ],
      }),
      listProcProcesses: () => [
        { pid: 50003, ppid: 1, state: "S", argv: ["/bin/bash"] },
        { pid: 51004, ppid: 1, state: "S", argv: ["/home/u/.local/bin/claude"] },
        { pid: 51005, ppid: 1, state: "S", argv: ["claude", "--resume", convProc] },
        { pid: 51006, ppid: 1, state: "S", argv: ["claude", "--model", "opus"] },
        // Zombie for convDead must NOT block relaunch
        { pid: 51007, ppid: 1, state: "Z", argv: ["claude", "--resume", convDead] },
      ],
    };

    const writers = await collectActiveWriters({
      home,
      env: {},
      registryPath,
      probes,
    });
    expect(writers.externalByConvId.get(convTmuxH2a)).toMatchObject({
      source: "tmux",
      tmuxSession: "h2a-a",
    });
    expect(writers.externalByConvId.get(convTmuxRemote)).toMatchObject({
      source: "tmux",
      tmuxSession: "remote-b",
    });
    expect(writers.externalByConvId.get(convTmuxRc)).toMatchObject({
      source: "tmux",
      tmuxSession: "rc-c",
    });
    expect(writers.externalByConvId.get(convClaudeFile)).toMatchObject({
      source: "claude-session",
      pid: 51004,
    });
    expect(writers.externalByConvId.get(convProc)).toMatchObject({
      source: "proc",
      pid: 51005,
    });
    expect(writers.externalByConvId.get(convRegistryPid)).toMatchObject({
      source: "registry",
      pid: 51006,
    });
    expect(writers.externalByConvId.has(convDead)).toBe(false);

    const config: RemoteCliConfig = {
      layout: {
        panelSide: "left",
        groups: [
          {
            title: "P0",
            open: true,
            projects: ["a", "b", "c", "d", "e", "f", "g"],
            pinned: [
              { convId: convTmuxH2a, label: "A" },
              { convId: convTmuxRemote, label: "B" },
              { convId: convTmuxRc, label: "C" },
              { convId: convClaudeFile, label: "D" },
              { convId: convProc, label: "E" },
              { convId: convRegistryPid, label: "F" },
              { convId: convDead, label: "G" },
            ],
          },
        ],
      },
    };
    const snap = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home,
      config,
      registryPath,
      env: {},
      consultationMode: true,
      collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
      activeWriterProbes: probes,
    });
    const pins = snap.workspaces[0]?.pinned ?? [];
    for (const convId of [
      convTmuxH2a,
      convTmuxRemote,
      convTmuxRc,
      convClaudeFile,
      convProc,
      convRegistryPid,
    ]) {
      const row = pins.find((p) => p.convId === convId);
      expect(row?.activeElsewhere).toBeDefined();
      expect(row?.reason).toBe("active ailleurs");
      expect(row?.relaunch).toBeUndefined();
    }
    const deadRow = pins.find((p) => p.convId === convDead);
    expect(deadRow?.activeElsewhere).toBeUndefined();
    expect(deadRow?.relaunch?.name).toBe("h2a-G");

    // Verify native PID ancestry: a claude process running inside a live native
    // session is classified as attachable native (NOT external activeElsewhere).
    const convInNative = "22222222-2222-4222-8222-100000000099";
    const nativeWriters = await collectActiveWriters({
      home,
      env: {},
      registryPath,
      nativeInventory: {
        complete: true,
        hosts: [],
        sessions: [
          {
            id: "h2a-native-child",
            socketPath: "/mock.sock",
            pid: 70000,
            status: "running",
            generation: "g",
            incarnation: "i",
            latestSeq: 0,
            exit: null,
            stopSignal: null,
            controlled: false,
            controller: null,
            controllerEpoch: 0,
            cols: 80,
            rows: 24,
          },
        ],
      },
      probes: {
        listTmuxPanes: async () => ({ known: true, panes: [] }),
        listProcProcesses: () => [
          { pid: 70000, ppid: 1, state: "S", argv: ["/bin/bash"] },
          { pid: 70001, ppid: 70000, state: "S", argv: ["claude", "--resume", convInNative] },
        ],
        listClaudeSessions: () => [{ pid: 70001, sessionId: convInNative }],
      },
    });
    expect(nativeWriters.nativeByConvId.get(convInNative)).toBe("h2a-native-child");
    expect(nativeWriters.externalByConvId.has(convInNative)).toBe(false);

    // Verify fail-closed when registry.json is corrupt/unreadable.
    const badReg = join(root, "corrupt-registry.json");
    writeFileSync(badReg, "{not-json", "utf8");
    const badSnap = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home,
      config,
      registryPath: badReg,
      env: {},
      consultationMode: true,
      collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
      activeWriterProbes: {
        listTmuxPanes: async () => ({ known: true, panes: [] }),
        listProcProcesses: () => [],
        listClaudeSessions: () => [],
      },
    });
    const badDead = badSnap.workspaces[0]?.pinned?.find((p) => p.convId === convDead);
    expect(badDead?.activeElsewhere?.source).toBe("unknown");
    expect(badDead?.relaunch).toBeUndefined();
  });

  it("blocks click launch in runStation when an external writer is active (tmux rc-*, /proc, TOCTOU) and displays 'active ailleurs' with 0 launches", async () => {
    const root = makeScratchDir("inc11-click-external");
    const home = join(root, "home");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });

    const convRc = "33333333-3333-4333-8333-100000000001";
    const convToctou = "33333333-3333-4333-8333-100000000002";
    for (const [proj, convId] of [
      ["orchard", convRc],
      ["terrace", convToctou],
    ] as const) {
      const cwd = join(home, "src", proj);
      mkdirSync(cwd, { recursive: true });
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
      mkdirSync(join(home, ".claude", "projects", encoded), { recursive: true });
      writeFileSync(join(home, ".claude", "projects", encoded, `${convId}.jsonl`), "{}\n", "utf8");
    }

    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }, null, 2), "utf8");
    const config: RemoteCliConfig = {
      layout: {
        panelSide: "left",
        groups: [
          {
            title: "P0",
            open: true,
            projects: ["orchard", "terrace"],
            pinned: [
              { convId: convRc, label: "Orchard" },
              { convId: convToctou, label: "Terrace" },
            ],
          },
        ],
      },
    };

    // Simulate TOCTOU: `convToctou` is dead during initialRefresh, then starts in /proc BEFORE click!
    let toctouProcessRunning = false;
    const probes: ActiveWriterProbes = {
      listTmuxPanes: async () => ({
        known: true,
        panes: [
          {
            sessionName: "rc-orchard",
            panePid: 62001,
            paneStartCommand: `claude --resume ${convRc}`,
          },
        ],
      }),
      listProcProcesses: () =>
        toctouProcessRunning
          ? [{ pid: 62002, ppid: 1, state: "S", argv: ["claude", "--resume", convToctou] }]
          : [],
    };

    const execCalls: string[][] = [];
    const cards: string[] = [];
    const stdin = new FakeInput();
    const stdout = new FakeTtyOut(120, 40);
    let stage = 0;
    let terraceRowBeforeCard: number;

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Date.now(),
        delay: (ms) => new Promise((r) => setTimeout(r, ms)),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => [],
        connect: async () => {
          throw new Error("no native hosts");
        },
        execH2a: async (req) => {
          execCalls.push([...req.args]);
          return { ok: true, stdout: "" };
        },
      },
      {
        locale: "fr",
        lazy: true,
        panel: {
          side: "left",
          width: 36,
          snapshotOptions: {
            home,
            config,
            registryPath,
            h2aRoot,
            env: {},
            trackSources: [],
            activeWriterProbes: probes,
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => Date.now()),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (
            stage === 0 &&
            ev.type === "snapshot" &&
            ev.snapshot.workspaces[0]?.pinned?.[0]?.activeElsewhere?.tmuxSession === "rc-orchard"
          ) {
            stage = 1;
            // Keep the painted row positions before the card overlays the pane.
            setImmediate(() => {
              const orchardRow = findLeftPanelAgentRow(stdout.text(), "Orchard");
              terraceRowBeforeCard = findLeftPanelAgentRow(stdout.text(), "Terrace");
              expect(orchardRow).toBeGreaterThan(1);
              expect(terraceRowBeforeCard).toBeGreaterThan(1);
              stdin.emit("data", Buffer.from(`\x1b[<0;12;${orchardRow}M\x1b[<0;12;${orchardRow}m`));
            });
          } else if (ev.type === "card") {
            cards.push(ev.text);
            if (stage === 1) {
              stage = 2;
              // Dismiss card, start external claude --resume for Terrace (TOCTOU!), then click Terrace row!
              toctouProcessRunning = true;
              setImmediate(() => {
                stdin.emit("data", Buffer.from("\x1b"));
                setTimeout(() => {
                  const repaintedRow = findLeftPanelAgentRow(stdout.text(), "Terrace");
                  const rowToClick = repaintedRow > 1 ? repaintedRow : terraceRowBeforeCard;
                  stdin.emit("data", Buffer.from(`\x1b[<0;12;${rowToClick}M\x1b[<0;12;${rowToClick}m`));
                }, 70);
              });
            } else if (stage === 2) {
              stage = 3;
              setImmediate(() => {
                stdin.emit("data", Buffer.from([0x1c]));
              });
            }
          }
        },
      },
    );

    expect(code).toBe(0);
    expect(execCalls).toEqual([]);
    expect(cards.some((c) => c.includes("Orchard") && c.includes("active ailleurs") && c.includes("rc-orchard"))).toBe(true);
    expect(cards.some((c) => c.includes("Terrace") && c.includes("active ailleurs"))).toBe(true);
    const plain = stdout.text().replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
    expect(plain).toContain("active ailleurs");
  }, 10_000);
});

describe("Increment 1.1 — Blocker 2: case-preserving slug alignment (K8s, Sentropic, a09x, spaces & legacy prefixes)", () => {
  it("aligns relaunch.name with localSessionName(slugify(runName)) and passes slugified safe --name", () => {
    const root = makeScratchDir("inc11-case-unit");
    const home = join(root, "home");
    const nowIso = new Date().toISOString();

    const makeTranscript = (proj: string, convId: string) => {
      const cwd = join(home, "src", proj);
      mkdirSync(cwd, { recursive: true });
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
      mkdirSync(join(home, ".claude", "projects", encoded), { recursive: true });
      writeFileSync(join(home, ".claude", "projects", encoded, `${convId}.jsonl`), "{}\n", "utf8");
      return cwd;
    };

    const convK8s = "44444444-4444-4444-8444-100000000001";
    const convSentropic = "44444444-4444-4444-8444-100000000002";
    const convP47x = "44444444-4444-4444-8444-100000000003";
    const convSpace = "44444444-4444-4444-8444-100000000004";
    const convLegacyRemote = "44444444-4444-4444-8444-100000000005";
    const convLegacyRc = "44444444-4444-4444-8444-100000000006";

    makeTranscript("k8s", convK8s);
    makeTranscript("sentropic", convSentropic);
    makeTranscript("p47x", convP47x);
    makeTranscript("my-app", convSpace);
    const legacyRemoteCwd = join(home, "src", "legacy-remote");
    const legacyRcCwd = join(home, "src", "legacy-rc");
    mkdirSync(legacyRemoteCwd, { recursive: true });
    mkdirSync(legacyRcCwd, { recursive: true });

    const registryEntries: RegistryEntry[] = [
      {
        id: "remote-K8sLegacy",
        tool: "claude",
        kind: "local-tmux",
        cwd: legacyRemoteCwd,
        tmuxSession: "remote-K8sLegacy",
        label: "K8s Legacy",
        convId: convLegacyRemote,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      {
        id: "rc-p47x",
        tool: "claude",
        kind: "local-tmux",
        cwd: legacyRcCwd,
        tmuxSession: "rc-p47x",
        convId: convLegacyRc,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
    ];

    const { pinned } = resolvePinnedRowsForGroup({
      group: {
        title: "Mixed",
        open: true,
        projects: ["k8s", "sentropic", "p47x", "my-app"],
        pinned: [
          { convId: convK8s, label: "K8s" },
          { convId: convSentropic, label: "Sentropic" },
          { convId: convP47x, label: "a09x" },
          { convId: convSpace, label: "My App" },
          { convId: convLegacyRemote, label: "K8s Legacy" },
          { convId: convLegacyRc, label: "a09x" },
        ],
      },
      home,
      registryEntries,
    });

    const expected: ReadonlyArray<{ convId: string; expectedArgName: string; expectedSession: string }> = [
      { convId: convK8s, expectedArgName: "K8s", expectedSession: "h2a-K8s" },
      { convId: convSentropic, expectedArgName: "Sentropic", expectedSession: "h2a-Sentropic" },
      { convId: convP47x, expectedArgName: "a09x", expectedSession: "h2a-a09x" },
      { convId: convSpace, expectedArgName: "My-App", expectedSession: "h2a-My-App" },
      { convId: convLegacyRemote, expectedArgName: "K8s-Legacy", expectedSession: "h2a-K8s-Legacy" },
      { convId: convLegacyRc, expectedArgName: "a09x", expectedSession: "h2a-a09x" },
    ];

    for (const item of expected) {
      const row = pinned.find((p) => p.convId === item.convId);
      expect(row?.relaunch).toBeDefined();
      const args = row!.relaunch!.args;
      const nameIdx = args.indexOf("--name");
      expect(nameIdx).toBeGreaterThan(-1);
      const passedName = args[nameIdx + 1]!;
      expect(passedName).toBe(item.expectedArgName);
      expect(passedName).toBe(safePinnedRunSlug(passedName));
      expect(() => assertSafeName(passedName)).not.toThrow();
      expect(row!.relaunch!.name).toBe(item.expectedSession);
      expect(row!.relaunch!.name).toBe(localSessionName(slugify(passedName)));
    }
  });

  it("launches and immediately attaches K8s, Sentropic and a09x on click in runStation using exact h2a run naming", async () => {
    const cases = [
      { label: "K8s", project: "k8s", convId: "55555555-5555-4555-8555-100000000001" },
      { label: "Sentropic", project: "sentropic", convId: "55555555-5555-4555-8555-100000000002" },
      { label: "a09x", project: "p47x", convId: "55555555-5555-4555-8555-100000000003" },
    ] as const;

    for (const testCase of cases) {
      const root = makeScratchDir(`inc11-case-station-${testCase.project}`);
      const home = join(root, "home");
      const h2aRoot = join(home, ".h2a");
      mkdirSync(join(h2aRoot, "presence"), { recursive: true });
      const cwd = join(home, "src", testCase.project);
      mkdirSync(cwd, { recursive: true });
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
      mkdirSync(join(home, ".claude", "projects", encoded), { recursive: true });
      writeFileSync(
        join(home, ".claude", "projects", encoded, `${testCase.convId}.jsonl`),
        "{}\n",
        "utf8",
      );
      const registryPath = join(home, "registry.json");
      writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }, null, 2), "utf8");
      const config: RemoteCliConfig = {
        layout: {
          panelSide: "left",
          groups: [
            {
              title: "P0",
              open: true,
              projects: [testCase.project],
              pinned: [{ convId: testCase.convId, label: testCase.label }],
            },
          ],
        },
      };

      const endpoint = join(root, "host.sock");
      const liveSessions: NativeTerminalSessionState[] = [];
      const displayedIds: string[] = [];
      const execCalls: string[][] = [];

      const client: StationHostClient = {
        ping: async () => ({ generation: "gen-case", hostPid: 9991, protocolVersion: 1 }),
        list: async () => liveSessions,
        state: async (id) => {
          const s = liveSessions.find((x) => x.id === id);
          if (!s) throw new Error(`missing ${id}`);
          return s;
        },
        readOutput: async (id) => {
          const found = liveSessions.find((x) => x.id === id);
          return {
            generation: "gen-case",
            incarnation: "inc-case",
            chunks: [],
            gap: null,
            latestSeq: 0,
            ...(found !== undefined ? { state: found } : {}),
          };
        },
        acquireController: async (id, controllerId) => {
          const idx = liveSessions.findIndex((x) => x.id === id);
          if (idx >= 0) {
            liveSessions[idx] = { ...liveSessions[idx]!, controlled: true, controllerEpoch: 1 };
          }
          return {
            role: "controller",
            id,
            generation: "gen-case",
            incarnation: "inc-case",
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
      const stdout = new FakeTtyOut(120, 40);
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
            // Reproduce exact `index.ts:6649` + `index.ts:6943` behavior!
            const idx = req.args.indexOf("--name");
            const nameArg = idx >= 0 ? req.args[idx + 1]! : req.cwd;
            assertSafeName(nameArg);
            const createdId = localSessionName(slugify(nameArg));
            liveSessions.push({
              id: createdId,
              generation: "gen-case",
              incarnation: "inc-case",
              pid: 63001,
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
              activeWriterProbes: {
                listTmuxPanes: async () => ({ known: true, panes: [] }),
                listProcProcesses: () => [],
              },
            },
          },
          createStatusBar: (id) =>
            createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => Date.now()),
          onCrashLog: () => {},
          onEvent: (ev) => {
            if (!clicked && ev.type === "snapshot") {
              clicked = true;
              setImmediate(() => {
                const row = findLeftPanelAgentRow(stdout.text(), testCase.label);
                expect(row).toBeGreaterThan(1);
                stdin.emit("data", Buffer.from(`\x1b[<0;12;${row}M\x1b[<0;12;${row}m`));
              });
            }
            if (ev.type === "displayed") {
              displayedIds.push(ev.sessionId);
              setImmediate(() => {
                stdin.emit("data", Buffer.from([0x1c]));
              });
            }
          },
        },
      );

      expect(code).toBe(0);
      expect(execCalls).toHaveLength(1);
      expect(execCalls[0]).toContain("--name");
      expect(execCalls[0]).toContain(testCase.label);
      expect(displayedIds).toEqual([`h2a-${testCase.label}`]);
    }
  }, 15_000);
});

describe("Increment 1.1 — Blocker 3: initial click race waits for initialRefresh / #resolveOwner before launching", () => {
  it("attaches without launching when an already-live native pin is clicked immediately BEFORE slow initialRefresh finishes", async () => {
    const root = makeScratchDir("inc11-initial-race");
    const home = join(root, "home");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    const { config, registryPath, allPins } = make7Group23PinDataset(home);
    const livePin = allPins[0]!; // k8s in P0 (row 3)
    const endpoint = join(root, "host-slow-race.sock");

    let liveSession: NativeTerminalSessionState = {
      id: livePin.managedName,
      generation: "gen-race",
      incarnation: "inc-race",
      pid: 64_000,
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
    const displayed: string[] = [];
    const execCalls: string[][] = [];
    let initialRefreshFinished = false;

    const client: StationHostClient = {
      ping: async () => ({ generation: "gen-race", hostPid: 9992, protocolVersion: 1 }),
      list: async () => [liveSession],
      state: async () => liveSession,
      readOutput: async () => ({
        generation: "gen-race",
        incarnation: "inc-race",
        chunks: [],
        gap: null,
        latestSeq: 0,
        state: liveSession,
      }),
      acquireController: async (id, controllerId) => {
        acquired.push(id);
        liveSession = { ...liveSession, controlled: true, controllerEpoch: 1 };
        return {
          role: "controller",
          id,
          generation: "gen-race",
          incarnation: "inc-race",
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
    let clickedEarly = false;
    const stdout = {
      columns: 120,
      rows: 45,
      isTTY: false,
      write(chunk: string) {
        const plain = String(chunk).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
        // Click k8s agent row IMMEDIATELY on shellSeed first paint — BEFORE slow 250ms initialRefresh finishes!
        if (!clickedEarly && plain.includes("P0") && plain.includes("k8s")) {
          const k8sRow = findLeftPanelAgentRow(String(chunk), "k8s");
          if (k8sRow <= 1) return true;
          clickedEarly = true;
          expect(initialRefreshFinished).toBe(false);
          setImmediate(() => {
            stdin.emit("data", Buffer.from(`\x1b[<0;12;${k8sRow}M\x1b[<0;12;${k8sRow}m`));
          });
        }
        return true;
      },
    };

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Date.now(),
        delay: (ms) => new Promise((r) => setTimeout(r, ms)),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => [endpoint],
        connect: async () => {
          await new Promise((r) => setTimeout(r, 250));
          initialRefreshFinished = true;
          return client;
        },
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
          snapshotOptions: {
            home,
            config,
            registryPath,
            h2aRoot,
            env: {},
            trackSources: [],
            activeWriterProbes: {
              listTmuxPanes: async () => ({ known: true, panes: [] }),
              listProcProcesses: () => [],
            },
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => Date.now()),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "displayed") {
            displayed.push(ev.sessionId);
            setImmediate(() => {
              stdin.emit("data", Buffer.from([0x1c]));
            });
          }
        },
      },
    );

    expect(code).toBe(0);
    expect(clickedEarly).toBe(true);
    expect(initialRefreshFinished).toBe(true);
    expect(execCalls).toEqual([]);
    expect(acquired).toEqual([livePin.managedName]);
    expect(displayed).toEqual([livePin.managedName]);
  }, 10_000);

  it("probes #resolveOwner before launching even when a live native session is absent from registry.json", async () => {
    const root = makeScratchDir("inc11-resolve-owner-unregistered");
    const home = join(root, "home");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    const convId = "66666666-6666-4666-8666-100000000001";
    const cwd = join(home, "src", "k8s");
    mkdirSync(cwd, { recursive: true });
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    mkdirSync(join(home, ".claude", "projects", encoded), { recursive: true });
    writeFileSync(join(home, ".claude", "projects", encoded, `${convId}.jsonl`), "{}\n", "utf8");
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }, null, 2), "utf8");

    const config: RemoteCliConfig = {
      layout: {
        panelSide: "left",
        groups: [
          {
            title: "P0",
            open: true,
            projects: ["k8s"],
            pinned: [{ convId, label: "K8s" }],
          },
        ],
      },
    };
    const endpoint = join(root, "host-unreg.sock");
    let liveSession: NativeTerminalSessionState = {
      id: "h2a-K8s",
      generation: "gen-unreg",
      incarnation: "inc-unreg",
      pid: 65_000,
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
      ping: async () => ({ generation: "gen-unreg", hostPid: 9993, protocolVersion: 1 }),
      list: async () => [liveSession],
      state: async () => liveSession,
      readOutput: async () => ({
        generation: "gen-unreg",
        incarnation: "inc-unreg",
        chunks: [],
        gap: null,
        latestSeq: 0,
        state: liveSession,
      }),
      acquireController: async (id, controllerId) => {
        acquired.push(id);
        liveSession = { ...liveSession, controlled: true, controllerEpoch: 1 };
        return {
          role: "controller",
          id,
          generation: "gen-unreg",
          incarnation: "inc-unreg",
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
    const stdout = new FakeTtyOut(120, 40);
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
          snapshotOptions: {
            home,
            config,
            registryPath,
            h2aRoot,
            env: {},
            trackSources: [],
            activeWriterProbes: {
              listTmuxPanes: async () => ({ known: true, panes: [] }),
              listProcProcesses: () => [],
            },
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => Date.now()),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (!clicked && ev.type === "snapshot") {
            clicked = true;
            setImmediate(() => {
              stdin.emit("data", Buffer.from("\x1b[<0;12;3M\x1b[<0;12;3m"));
            });
          }
          if (ev.type === "displayed" && ev.sessionId === "h2a-K8s") {
            setImmediate(() => {
              stdin.emit("data", Buffer.from([0x1c]));
            });
          }
        },
      },
    );

    expect(code).toBe(0);
    expect(execCalls).toEqual([]);
    expect(acquired).toEqual(["h2a-K8s"]);
  }, 10_000);

  it("Inc3.1 Blocker 1: #startRelaunchFile guards against active external writers (tmux rc-* / ~/.claude/sessions) even when runStation is called with lazy: false", async () => {
    const home = makeTempDir("inc3-1-blocker1-relaunch-guard");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    const convActive = "44444444-4444-4444-8444-000000000001";
    const projCwd = join(home, "src", "p46-abc");
    mkdirSync(projCwd, { recursive: true });
    const nowIso = new Date().toISOString();
    const registryPath = join(home, "registry.json");
    writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "k8s",
            tool: "claude",
            kind: "local-native",
            cwd: projCwd,
            tmuxSession: "h2a-k8s",
            label: "K8s",
            convId: convActive,
            enrolledAt: nowIso,
            lastSeenAt: nowIso,
            source: "run",
            sessionClass: "human",
          },
        ],
      }),
      "utf8",
    );
    const config: RemoteCliConfig = {
      layout: {
        panelSide: "left",
        groups: [{ title: "P0", open: true, projects: ["p46-abc"] }],
      },
    };
    const stdin = new EventEmitter() as EventEmitter & { isTTY: boolean; resume(): void; pause(): void };
    stdin.isTTY = false;
    stdin.resume = () => {};
    stdin.pause = () => {};
    const stdout = { columns: 120, rows: 30, isTTY: false, write: () => true };
    const execCalls: string[][] = [];
    const relaunchEvents: Array<{ key: string; phase: string; code?: string }> = [];

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Date.now(),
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
        locale: "en",
        lazy: false,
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
            scanReader: () => [],
            activeWriterProbes: {
              listTmuxPanes: async () => ({
                known: true,
                panes: [
                  {
                    sessionName: "rc-k8s",
                    panePid: 8100,
                    paneStartCommand: `claude --resume ${convActive}`,
                  },
                ],
              }),
              listProcProcesses: () => [],
              listClaudeSessions: () => [],
            },
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => Date.now()),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "relaunch") {
            relaunchEvents.push({ key: ev.key, phase: ev.phase, ...(ev.code ? { code: ev.code } : {}) });
            if (ev.phase === "failed") {
              setImmediate(() => stdin.emit("data", Buffer.from([0x1c])));
            }
          }
        },
      },
    );

    expect(code).toBe(0);
    expect(execCalls).toEqual([]);
    expect(relaunchEvents.some((e) => e.phase === "failed" && e.code === "active-elsewhere")).toBe(true);
  }, 10_000);

  it("Inc3.1 Blocker 2(b): convId-less stop on remote-k8s or lowercase h2a-k8s emits stopped-by-owner (zero relaunch) in resolvePinnedRowsForGroup and blocks click launch", async () => {
    const home = makeTempDir("inc3-1-blocker2-pinned-stop");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    const convK8s = "55555555-5555-4555-8555-000000000001";
    const convOther = "55555555-5555-4555-8555-000000000002";
    const projCwd = join(home, "src", "p46-abc");
    mkdirSync(projCwd, { recursive: true });
    const encoded = projCwd.replace(/[^a-zA-Z0-9]/g, "-");
    const claudeDir = join(home, ".claude", "projects", encoded);
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, `${convK8s}.jsonl`), `{"type":"summary","cwd":${JSON.stringify(projCwd)}}\n`, "utf8");

    const nowIso = new Date().toISOString();
    const p0Group = {
      title: "P0",
      open: true,
      permanent: true,
      projects: ["p46-abc"],
      pinned: [{ convId: convK8s, label: "K8s" }],
    };

    for (const stoppedName of ["remote-k8s", "h2a-k8s"] as const) {
      const entries: RegistryEntry[] = [
        {
          id: "k8s",
          tool: "claude",
          kind: stoppedName.startsWith("remote-") ? "local-tmux" : "local-native",
          cwd: projCwd,
          tmuxSession: stoppedName,
          label: "k8s",
          enrolledAt: nowIso,
          lastSeenAt: nowIso,
          source: "run",
          sessionClass: "human",
          restorePolicy: "manual",
          restorePolicyUpdatedAt: nowIso,
        },
      ];
      const resolved = resolvePinnedRowsForGroup({
        group: p0Group,
        home,
        registryEntries: entries,
      });
      expect(resolved.pinned[0]).toMatchObject({
        convId: convK8s,
        label: "K8s",
        stoppedByOwner: true,
        reason: "stopped-by-owner",
      });
      expect(resolved.pinned[0]?.relaunch).toBeUndefined();
    }

    // A stop on a DIFFERENT exact convId sharing `h2a-k8s` must NOT block `convK8s`.
    const otherEntries: RegistryEntry[] = [
      {
        id: "k8s-other",
        tool: "claude",
        kind: "local-native",
        cwd: projCwd,
        tmuxSession: "h2a-k8s",
        label: "k8s",
        convId: convOther,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
        restorePolicy: "manual",
        restorePolicyUpdatedAt: nowIso,
      },
    ];
    const resolvedOther = resolvePinnedRowsForGroup({
      group: p0Group,
      home,
      registryEntries: otherEntries,
    });
    expect(resolvedOther.pinned[0]?.stoppedByOwner).toBeUndefined();
    expect(resolvedOther.pinned[0]?.relaunch?.name).toBe("h2a-K8s");

    // End-to-end click guard in runStation: even if stopped on disk AFTER snapshot (TOCTOU)
    // using `remote-k8s` without convId, clicking `K8s` is blocked under lock with 0 launches.
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }), "utf8");
    const config: RemoteCliConfig = {
      layout: { panelSide: "left", groups: [p0Group] },
    };
    const stdin = new EventEmitter() as EventEmitter & { isTTY: boolean; resume(): void; pause(): void };
    stdin.isTTY = false;
    stdin.resume = () => {};
    stdin.pause = () => {};
    const stdout = { columns: 120, rows: 30, isTTY: false, write: () => true };
    const execCalls: string[][] = [];
    const cards: string[] = [];
    let clicked = false;

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Date.now(),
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
            activeWriterProbes: {
              listTmuxPanes: async () => ({ known: true, panes: [] }),
              listProcProcesses: () => [],
              listClaudeSessions: () => [],
            },
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => Date.now()),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (!clicked && ev.type === "snapshot" && ev.snapshot.cached !== true) {
            clicked = true;
            // Write convId-less `remote-k8s` stop right before click (TOCTOU test).
            writeFileSync(
              registryPath,
              JSON.stringify({
                version: 1,
                entries: [
                  {
                    id: "k8s",
                    tool: "claude",
                    kind: "local-tmux",
                    cwd: projCwd,
                    tmuxSession: "remote-k8s",
                    label: "k8s",
                    enrolledAt: nowIso,
                    lastSeenAt: nowIso,
                    source: "run",
                    sessionClass: "human",
                    restorePolicy: "manual",
                    restorePolicyUpdatedAt: nowIso,
                  },
                ],
              }),
              "utf8",
            );
            setImmediate(() => {
              stdin.emit("data", Buffer.from("\x1b[<0;12;3M\x1b[<0;12;3m"));
            });
          }
          if (ev.type === "card") {
            cards.push(ev.text);
            setImmediate(() => stdin.emit("data", Buffer.from([0x1c])));
          }
        },
      },
    );

    expect(code).toBe(0);
    expect(execCalls).toEqual([]);
    expect(cards.some((text) => text.includes("arrêt manuel"))).toBe(true);
  }, 10_000);
});

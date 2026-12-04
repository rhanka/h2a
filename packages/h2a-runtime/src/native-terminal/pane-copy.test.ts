/**
 * Pane copy fix — owner report of 1 December 2026: copy/paste from the
 * session no longer works in pane mode. The station keeps the outer mouse
 * (panel clicks, tree, separators); in the session zone a drag selects and
 * copies (OSC 52), a middle click pastes, the wheel opens the history (pane
 * display). A session that asked for the mouse keeps receiving it.
 *
 * Synthetic data only; never the live workstation.
 */
import { describe, expect, it } from "vitest";
import xtermMod from "@xterm/headless";

import { createNativeStatusBar } from "./op.js";
import { RightPanelController, buildRightPanelSnapshot } from "./right-panel.js";
import { createSessionView } from "./session-view.js";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;
type Xterm = InstanceType<typeof XtermTerminal>;

const SGR = (button: number, x: number, y: number, release = false): string =>
  `\x1b[<${button};${x};${y}${release ? "m" : "M"}`;
const NO_CLI = { cliMouseEnabled: false } as const;

class TtyOut {
  readonly isTTY = true;
  readonly chunks: string[] = [];
  readonly term: Xterm | undefined;
  constructor(
    public columns: number,
    public rows: number,
    withTerm = false,
  ) {
    if (withTerm) this.term = new XtermTerminal({ cols: columns, rows, scrollback: 0, allowProposedApi: true });
  }
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    this.term?.write(String(chunk));
    return true;
  }
  since(mark: number): string {
    return this.chunks.slice(mark).join("");
  }
  async screen(): Promise<string[]> {
    const term = this.term!;
    await new Promise<void>((resolve) => term.write("", resolve));
    return Array.from({ length: term.rows }, (_, y) => term.buffer.active.getLine(y)?.translateToString(true) ?? "");
  }
}

function snapshot() {
  return buildRightPanelSnapshot({
    currentSessionId: "s-alpha",
    groups: [
      {
        title: "Démo",
        open: true,
        sessions: [
          { id: "s-alpha", label: "alpha", workspace: "alpha", role: "builder", status: "running" as const },
          { id: "s-beta", label: "beta", workspace: "beta", role: "builder", status: "running" as const },
        ],
      },
    ],
    decisions: [],
  });
}

function leftPanel(out: TtyOut, width = 30): RightPanelController {
  const panel = new RightPanelController({
    stdout: out,
    side: "left",
    width,
    resizable: true,
    clickActivates: true,
    snapshot: snapshot(),
    isStatusBarActive: () => false,
  });
  panel.setOpen(true);
  panel.paint();
  return panel;
}

describe("session zone mouse — the pane serves the gestures a session did not ask for", () => {
  it("leaves the wheel over the session zone to the history viewport, never to the session", () => {
    const out = new TtyOut(120, 40);
    const panel = leftPanel(out);
    const up = panel.handleInput(SGR(64, 80, 10), NO_CLI);
    expect(up.actions).toEqual([{ type: "cli-wheel", up: true }]);
    expect(up.forwardBytes).toBeUndefined();
    // Over the tree, the wheel still scrolls the panel.
    expect(panel.handleInput(SGR(65, 5, 4), NO_CLI).actions.every((a) => a.type === "scroll")).toBe(true);
  });

  it("forwards the wheel to a session that asked for the mouse", () => {
    const out = new TtyOut(120, 40);
    const panel = leftPanel(out);
    const res = panel.handleInput(SGR(64, 80, 10), {
      cliMouseEnabled: true,
      cliMouseMode: 1000,
      cliMouseEncoding: "sgr",
    });
    expect(res.actions).toEqual([]);
    expect(res.forwardBytes?.toString()).toBe(SGR(64, 80 - 30, 10));
  });

  it("drags a selection in the session zone with button-motion reporting for the gesture only", () => {
    const out = new TtyOut(120, 40);
    const panel = leftPanel(out);
    const mark = out.chunks.length;
    const press = panel.handleInput(SGR(0, 41, 5), NO_CLI);
    expect(press.actions).toEqual([{ type: "session-select", phase: "start", row: 4, col: 10 }]);
    expect(out.since(mark)).toContain("\x1b[?1002h");
    expect(panel.handleInput(SGR(32, 50, 7), NO_CLI).actions).toEqual([
      { type: "session-select", phase: "extend", row: 6, col: 19 },
    ]);
    // Over the panel, the selection stays clamped to the session zone.
    expect(panel.handleInput(SGR(32, 3, 8), NO_CLI).actions).toEqual([
      { type: "session-select", phase: "extend", row: 7, col: 0 },
    ]);
    const end = out.chunks.length;
    expect(panel.handleInput(SGR(0, 60, 9, true), NO_CLI).actions).toEqual([
      { type: "session-select", phase: "end", row: 8, col: 29 },
    ]);
    // Click reporting comes back with the end of the motion (one tracking mode per terminal).
    expect(out.since(end)).toContain("\x1b[?1002l\x1b[?1000h");
    // A press whose release was lost ends the drag; the next press is routed as usual.
    panel.handleInput(SGR(0, 41, 5), NO_CLI);
    const lost = out.chunks.length;
    expect(panel.handleInput(SGR(0, 5, 4), NO_CLI).actions.some((a) => a.type === "session-select")).toBe(false);
    expect(out.since(lost)).toContain("\x1b[?1002l\x1b[?1000h");
    // A middle click pastes.
    expect(panel.handleInput(SGR(1, 60, 9), NO_CLI).actions).toEqual([{ type: "session-paste" }]);
  });

  it("keeps panel clicks and the separator drag", () => {
    const out = new TtyOut(120, 40);
    const panel = leftPanel(out);
    const screenRows = out.since(0);
    expect(screenRows).toContain("beta");
    const sep = panel.separatorCol()!;
    panel.handleInput(SGR(0, sep, 10), NO_CLI);
    const moved = panel.handleInput(SGR(0, sep + 6, 10, true), NO_CLI);
    expect(moved.actions).toEqual([{ type: "resize-panel", width: 36, commit: true }]);
  });
});

/** A view with the real status-bar containment and an outer terminal. */
async function liveView(cols = 100, rows = 20, panelWidth = 30) {
  const out = new TtyOut(cols, rows, true);
  const panel = leftPanel(out, panelWidth);
  const bar = createNativeStatusBar("s-alpha", out as unknown as NodeJS.WriteStream, () => 0, {
    enabled: false,
  });
  bar.setRightPanel(panel);
  await bar.probe(true);
  const view = createSessionView({
    sessionId: "s-alpha",
    stdout: out as unknown as NodeJS.WriteStream,
    now: () => 0,
    tty: "test",
    statusBar: bar,
    ownOuterMouse: true,
    getChildCols: () => panel.childCols(cols),
  });
  return { out, panel, bar, view, childStart: panelWidth + 1 };
}

describe("session selection — highlight and exact text", () => {
  it("highlights the dragged cells and returns their exact text, wide characters once", async () => {
    const { out, bar, view, childStart } = await liveView();
    view.relayOutput("premier: Bonjour le monde\r\nsecond: 日本語 ✓ largeur double\r\nprompt> ");
    const sel = { anchor: { row: 0, col: 9 }, head: { row: 1, col: 30 } };
    out.write(bar.setSessionSelection!(sel));
    expect(bar.selectionText!(sel)).toBe("Bonjour le monde\nsecond: 日本語 ✓ largeur double");
    const term = out.term!;
    await out.screen();
    const line0 = term.buffer.active.getLine(0)!;
    expect(line0.getCell(childStart - 1 + 8)!.isInverse()).toBe(0);
    expect(line0.getCell(childStart - 1 + 9)!.isInverse()).not.toBe(0);
    // Live output clears the highlight before it is relayed.
    view.relayOutput("x");
    await out.screen();
    expect(term.buffer.active.getLine(0)!.getCell(childStart - 1 + 9)!.isInverse()).toBe(0);
    const scr = await out.screen();
    expect(scr[2]!.slice(childStart - 1)).toBe("prompt> x");
  });
});

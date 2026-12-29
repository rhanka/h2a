import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RegistryEntry } from "../registry.js";
import { buildLiveRightPanelSnapshot, resolvePinnedRowsForGroup } from "./right-panel-snapshot.js";
import { readPaneReceipts, writePortfolioPin } from "../portfolio-pin-writer.js";
import { describe, expect, it } from "vitest";

import {
  RIGHT_PANEL_DEFAULT_WIDTH,
  RIGHT_PANEL_TOGGLE_SEQUENCE,
  RIGHT_PANEL_WHEEL_STEP,
  buildRightPanelSnapshot,
  decisionsFromTrackDecisions,
  panelDisplayColumns,
  parseSgrMouse,
  resolveRightPanelEnabled,
  resolveRightPanelWidth,
  resolveStatusGlyph,
  rightPanelReservedCols,
  routePanelMouse,
  sessionStatusGlyph,
  RightPanelController,
  type RightPanelDelegatedChild,
  type RightPanelSnapshot,
  type RightPanelWorkspace,
} from "./right-panel.js";
import {
  formatRightPanelBarMarker,
  renderNativeStatusBarLine,
  rightPanelStatusBarHitSpan,
  type NativeStatusBarSnapshot,
} from "../status-projection.js";
import { TerminalModeTracker } from "@sentropic/cluster-mesh/workstation/terminal";

class FakeOut {
  columns = 100;
  rows = 30;
  readonly chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
  text(): string {
    return this.chunks.join("");
  }
}

function fixtureSnapshot(): RightPanelSnapshot {
  return buildRightPanelSnapshot({
    currentSessionId: "s-current",
    groups: [
      {
        title: "core",
        sessions: [
          { id: "s-current", label: "alpha", status: "running" },
          { id: "s-blocked", label: "beta", status: "blocked" },
          { id: "s-sub", label: "worker-1", status: "running", delegated: true },
        ],
      },
      {
        title: "docs",
        sessions: [{ id: "s-q", label: "gamma", status: "question" }],
      },
    ],
    decisions: [
      {
        id: "d1",
        title: "Choisir le fournisseur",
        kind: "decision",
        sessionId: "s-blocked",
        dossierLink: "docs/decisions/d1.md",
      },
    ],
  });
}

describe("right panel config (default OFF)", () => {
  it("is disabled without env or config opt-in", () => {
    expect(resolveRightPanelEnabled({}, {})).toBe(false);
    expect(resolveRightPanelEnabled({}, { rightPanel: { enabled: true } })).toBe(true);
    expect(resolveRightPanelEnabled({ H2A_RIGHT_PANEL: "1" }, {})).toBe(true);
    expect(
      resolveRightPanelEnabled({ H2A_RIGHT_PANEL: "0" }, { rightPanel: { enabled: true } }),
    ).toBe(false);
  });

  it("defaults to width 32 and clamps overrides", () => {
    expect(RIGHT_PANEL_DEFAULT_WIDTH).toBe(32);
    expect(resolveRightPanelWidth({}, {})).toBe(32);
    expect(resolveRightPanelWidth({}, { rightPanel: { width: 40 } })).toBe(40);
    expect(resolveRightPanelWidth({}, { rightPanel: { width: 500 } })).toBe(60);
    expect(resolveRightPanelWidth({ H2A_RIGHT_PANEL_WIDTH: "24" }, {})).toBe(24);
  });
});

describe("right panel geometry (columns reserved like the bottom bar rows)", () => {
  it("reserves the full width while open and one marker column while collapsed", () => {
    expect(
      rightPanelReservedCols({ totalCols: 100, width: 32, open: true }),
    ).toBe(32);
    expect(
      rightPanelReservedCols({ totalCols: 100, width: 32, open: false }),
    ).toBe(1);
  });

  it("refuses to open below the minimum child width and keeps the strip", () => {
    expect(
      rightPanelReservedCols({ totalCols: 50, width: 32, open: true }),
    ).toBe(1);
  });
});

describe("right panel snapshot projection", () => {
  it("hides delegated sub-sessions by default and marks attention with * (PANEL §4.5 dedup)", () => {
    const snap = fixtureSnapshot();
    const labels = snap.workspaces.flatMap((w) => w.sessions.map((s) => s.label));
    expect(labels).toEqual(["alpha", "beta", "gamma"]);
    // PANEL §4.5: deduplicated subjects — s-blocked (with d1 attributed to it) + s-q = 2
    expect(snap.attentionCount).toBe(2);
    expect(sessionStatusGlyph("blocked").symbol).toBe("✖");
    expect(sessionStatusGlyph("question").attention).toBe(true);
    expect(sessionStatusGlyph("running").symbol).toBe("▶");
    // PANEL §10: unknown uses distinct glyph `·` (never `?`)
    expect(sessionStatusGlyph("unknown").symbol).toBe("·");
  });

  it("table-tests PANEL §4.5 / PANEL:441 attentionCount and collapsedLit rules", () => {
    // 18 old pending/deferred decisions already seen => unlit, attentionCount = 0
    const oldDecisions = Array.from({ length: 13 }, (_, i) => ({
      id: `d-old-${i}`,
      title: `Old pending ${i}`,
      kind: "decision" as const,
      outcome: "pending" as const,
    })).concat(
      Array.from({ length: 5 }, (_, i) => ({
        id: `d-def-${i}`,
        title: `Deferred ${i}`,
        kind: "decision" as const,
        outcome: "deferred" as const,
      })),
    );
    const seen = new Set(oldDecisions.map((d) => d.id));
    const allSeen = buildRightPanelSnapshot({
      currentSessionId: "s-1",
      groups: [{ title: "core", sessions: [{ id: "s-1", label: "a", status: "running" }] }],
      decisions: oldDecisions,
      seenDecisionKeys: seen,
    });
    expect(allSeen.collapsedLit).toBe(false);
    expect(allSeen.attentionCount).toBe(0);

    // 1 new unseen pending decision => lit, attentionCount = 1
    const withNew = buildRightPanelSnapshot({
      currentSessionId: "s-1",
      groups: [{ title: "core", sessions: [{ id: "s-1", label: "a", status: "running" }] }],
      decisions: [
        ...oldDecisions,
        { id: "d-new", title: "New pending", kind: "decision", outcome: "pending" },
      ],
      seenDecisionKeys: seen,
    });
    expect(withNew.collapsedLit).toBe(true);
    expect(withNew.attentionCount).toBe(1);

    // Deferred decision alone (even unseen) => NEVER lit, NEVER counted
    const deferredOnly = buildRightPanelSnapshot({
      currentSessionId: "s-1",
      groups: [{ title: "core", sessions: [{ id: "s-1", label: "a", status: "running" }] }],
      decisions: [{ id: "d-def-only", title: "Deferred", kind: "decision", outcome: "deferred" }],
    });
    expect(deferredOnly.collapsedLit).toBe(false);
    expect(deferredOnly.attentionCount).toBe(0);

    // Another session blocked => lit; only attached session blocked => unlit
    const otherBlocked = buildRightPanelSnapshot({
      currentSessionId: "s-1",
      groups: [
        {
          title: "core",
          sessions: [
            { id: "s-1", label: "a", status: "running" },
            { id: "s-2", label: "b", status: "blocked" },
          ],
        },
      ],
      decisions: [],
    });
    expect(otherBlocked.collapsedLit).toBe(true);
    expect(otherBlocked.attentionCount).toBe(1);

    const selfBlocked = buildRightPanelSnapshot({
      currentSessionId: "s-1",
      groups: [{ title: "core", sessions: [{ id: "s-1", label: "a", status: "blocked" }] }],
      decisions: [],
    });
    expect(selfBlocked.collapsedLit).toBe(false);
    expect(selfBlocked.attentionCount).toBe(0);

    // Unreadable source => degraded: true -> collapsed marker renders '?'
    const degradedOut = new FakeOut();
    const degradedPanel = new RightPanelController({
      stdout: degradedOut as unknown as NodeJS.WriteStream,
      snapshot: buildRightPanelSnapshot({
        currentSessionId: "s-1",
        groups: [],
        decisions: [],
        degraded: true,
      }),
    });
    degradedPanel.paint();
    expect(degradedOut.text()).toContain("?");
  });

  it("derives decisions/questions from Track rows, pending only, with dossier link", () => {
    const rows = decisionsFromTrackDecisions([
      { id: "a", title: "A", outcome: "pending", workspace: "core", dossier: { path: "docs/a.md" } },
      { id: "b", title: "B", outcome: "selected", workspace: "core" },
      {
        id: "c",
        title: "C",
        outcome: "deferred",
        workspace: "docs",
        qa: [{ question: "Quel périmètre ?", answer: undefined }],
      },
    ]);
    expect(rows.map((r) => r.id)).toEqual(["a", "c"]);
    expect(rows[0]!.dossierLink).toBe("docs/a.md");
    expect(rows[1]!.kind).toBe("question");
  });
});

describe("right panel rendering", () => {
  it("renders status symbols, portfolio header, ANSI colour and attention dossier link", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
      side: "right",
    });
    // Collapsed strip shows attention `*` when another session/decision needs owner attention.
    panel.paint();
    expect(out.text()).toContain("*");
    panel.toggle();
    // Move selection to `beta` (`s-blocked`, owner of d1) so scoped Decisions surface `docs/decisions/d1.md`.
    panel.handleInput("\x1b[B", { cliMouseEnabled: false });
    const text = out.text();
    expect(text).toContain("core");
    expect(text).toContain("docs");
    expect(text).toContain("beta");
    expect(text).toContain("docs/decisions/d1.md");
    expect(text).toContain("\x1b[");
    expect(panel.isOpen()).toBe(true);
    expect(panel.childCols(100)).toBe(68);
  });

  it("collapsed marker lights when another session is blocked or questioned", () => {
    const snap = fixtureSnapshot();
    expect(snap.collapsedLit).toBe(true);
    const calm = buildRightPanelSnapshot({
      currentSessionId: "s-current",
      groups: [
        { title: "core", sessions: [{ id: "s-current", label: "alpha", status: "blocked" }] },
      ],
      decisions: [],
    });
    expect(calm.collapsedLit).toBe(false);
  });
});

describe("right panel keyboard", () => {
  it("F12 toggles and is consumed; Esc returns focus to the CLI without closing", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
    });
    const opened = panel.handleInput(RIGHT_PANEL_TOGGLE_SEQUENCE, { cliMouseEnabled: false });
    expect(opened.consumed).toBe(true);
    expect(panel.isOpen()).toBe(true);
    expect(panel.hasPanelFocus()).toBe(true);

    const esc = panel.handleInput("\x1b", { cliMouseEnabled: false });
    expect(esc.consumed).toBe(true);
    // Bare ESC disambiguates via flushPending (so split ESC[A / ESC[24~ never leak)
    panel.flushPending({ cliMouseEnabled: false });
    expect(panel.isOpen()).toBe(true);
    expect(panel.hasPanelFocus()).toBe(false);

    const plain = panel.handleInput("x", { cliMouseEnabled: false });
    expect(plain.consumed).toBe(false);
    expect(plain.forward).toBe("x");
  });

  it("supports key-by-key /s /d /t /a /c /gw, unknown /x, Shift+Tab, arrows, and distinct selection vs Enter activation (L0.5a)", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
    });
    panel.toggle();

    // Key-by-key /d switches to decisions; /t to track; /s back to sessions
    panel.handleInput("/", { cliMouseEnabled: false });
    expect(panel.slashPrompt()).toBe("/");
    panel.handleInput("d", { cliMouseEnabled: false });
    expect(panel.view).toBe("decisions");
    expect(panel.slashPrompt()).toBeUndefined();

    expect(panel.handleInput("/c", { cliMouseEnabled: false }).actions[0]).toMatchObject({ type: "open-chat" });

    panel.handleInput("/", { cliMouseEnabled: false });
    panel.handleInput("z", { cliMouseEnabled: false });
    expect(panel.notice()).toBe("commande inconnue : /z");

    panel.handleInput("/", { cliMouseEnabled: false });
    panel.handleInput("g", { cliMouseEnabled: false });
    panel.handleInput("w", { cliMouseEnabled: false });
    panel.handleInput("\r", { cliMouseEnabled: false });
    expect(panel.notice()).toContain("/gw");

    panel.handleInput("/", { cliMouseEnabled: false });
    panel.handleInput("s", { cliMouseEnabled: false });
    expect(panel.view).toBe("sessions");

    // Down arrow selects row 1 (does NOT activate); Enter activates row 1 (distinct actions)
    const sel = panel.handleInput("\x1b[B", { cliMouseEnabled: false });
    expect(sel.actions).toEqual([
      { type: "select-session", index: 1, sessionId: "s-blocked" },
    ]);
    expect(panel.selectedSessionIndex()).toBe(1);

    const act = panel.handleInput("\r", { cliMouseEnabled: false });
    expect(act.actions).toEqual([
      { type: "activate-session", index: 1, sessionId: "s-blocked" },
    ]);

    // Tab and Shift+Tab cycle meta-workspace tabs forward and backward
    panel.handleInput("\t", { cliMouseEnabled: false });
    expect(panel.activeTabIndex).toBe(1);
    panel.handleInput("\x1b[Z", { cliMouseEnabled: false });
    expect(panel.activeTabIndex).toBe(0);
  });

  it("renders visible bottom-bar toggle marker over its exact hit-test span (r2 :462, PANEL §4.4)", () => {
    const base: NativeStatusBarSnapshot = {
      cli: "claude",
      sessionName: "h2a-alpha",
      linkState: "attached",
      role: "dev",
      workload: {
        j: { open: 0, attention: 0, degraded: false },
        i: { waiting: 0, degraded: false },
        l: { active: 0, attention: 0, degraded: false },
      },
      delegatedSessions: 0,
      gateway: { state: "off", clientSessionId: "h2a-alpha" },
    };
    // Panel off: no marker glyph
    expect(renderNativeStatusBarLine(base, 100)).not.toContain("▸▸");

    // Panel on + lit: `▸▸*` rendered at exact rightPanelStatusBarHitSpan columns
    const marker = { enabled: true, lit: true, degraded: false, side: "right" as const };
    expect(formatRightPanelBarMarker(marker)).toBe("▸▸*");
    const line = renderNativeStatusBarLine({ ...base, rightPanelMarker: marker }, 100);
    expect(line.endsWith(" ▸▸* ")).toBe(true);
    const span = rightPanelStatusBarHitSpan(100, marker)!;
    expect(span).toEqual({ startCol: 96, endCol: 100 });
    expect(
      routePanelMouse(
        { button: 0, x: span.startCol, y: 30, release: false, wheel: false, shift: false },
        { totalCols: 100, totalRows: 30, childCols: 99, open: false, side: "right", statusBarMarker: marker },
        { cliMouseEnabled: false },
      ).zone,
    ).toBe("status-marker");
    expect(
      routePanelMouse(
        { button: 0, x: span.startCol - 1, y: 30, release: false, wheel: false, shift: false },
        { totalCols: 100, totalRows: 30, childCols: 99, open: false, side: "right", statusBarMarker: marker },
        { cliMouseEnabled: false },
      ).zone,
    ).toBe("status-bar");
  });

  it("/s /d /t switch views and Tab cycles portfolios only in panel focus while keeping tree visible", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
      side: "right",
    });
    panel.toggle();
    // Move selection to `beta` (owner of d1) before toggling /d <-> /t
    panel.handleInput("\x1b[B", { cliMouseEnabled: false });
    expect(panel.view).toBe("decisions");
    expect(panel.bottomView()).toBe("decisions");
    expect(out.text()).toContain("docs/decisions/d1.md");
    panel.handleInput("/t", { cliMouseEnabled: false });
    expect(panel.view).toBe("track");
    expect(panel.bottomView()).toBe("track");
    panel.handleInput("/d", { cliMouseEnabled: false });
    expect(panel.view).toBe("decisions");
    expect(panel.bottomView()).toBe("decisions");
    // Tree remains selected on `beta` across /d <-> /t
    expect(panel.selectedScope()?.id).toBe("s-blocked");
    panel.handleInput("/s", { cliMouseEnabled: false });
    expect(panel.view).toBe("sessions");
    expect(panel.activeTabIndex).toBe(0);
    panel.handleInput("\t", { cliMouseEnabled: false });
    expect(panel.activeTabIndex).toBe(1);
  });
});

describe("right panel mouse (SGR)", () => {
  it("parses SGR press/release/wheel events and keeps the split tail", () => {
    const parsed = parseSgrMouse("a\x1b[<0;70;5M\x1b[<65;70;6M\x1b[<0;7");
    expect(parsed.events).toHaveLength(2);
    expect(parsed.events[0]).toMatchObject({ x: 70, y: 5, release: false });
    expect(parsed.events[1]!.wheel).toBe(true);
    expect(parsed.rest).toBe("a\x1b[<0;7");
  });

  it("routes panel clicks to tab/session/link and CLI clicks by CLI mouse state", () => {
    const geom = { totalCols: 100, totalRows: 30, childCols: 68, open: true, side: "right" as const };
    expect(
      routePanelMouse({ button: 0, x: 70, y: 1, release: false, wheel: false, shift: false }, geom, { cliMouseEnabled: false }).zone,
    ).toBe("panel");
    const cliOff = routePanelMouse(
      { button: 0, x: 10, y: 5, release: false, wheel: false, shift: false },
      geom,
      { cliMouseEnabled: false },
    );
    expect(cliOff.zone).toBe("cli");
    expect(cliOff.forwardToCli).toBe(false);
    const cliOn = routePanelMouse(
      { button: 0, x: 10, y: 5, release: false, wheel: false, shift: false },
      geom,
      { cliMouseEnabled: true },
    );
    expect(cliOn.forwardToCli).toBe(true);
    const shift = routePanelMouse(
      { button: 4, x: 10, y: 5, release: false, wheel: false, shift: true },
      geom,
      { cliMouseEnabled: true },
    );
    expect(shift.zone).toBe("native-selection");
  });

  it("a click on the bottom-bar marker toggles the panel", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
      side: "right",
    });
    const click = panel.handleInput("\x1b[<0;99;30M", { cliMouseEnabled: false });
    expect(click.consumed).toBe(true);
    expect(panel.isOpen()).toBe(true);
  });

  it("clicking a decision row surfaces its dossier link target text", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
      side: "right",
    });
    panel.toggle();
    panel.handleInput("\x1b[B", { cliMouseEnabled: false }); // select beta (owns d1)
    panel.handleInput("/d", { cliMouseEnabled: false });
    const linkRow = rowOf(out, "docs/decisions/d1.md");
    out.chunks.length = 0;
    const result = panel.handleInput(`\x1b[<0;80;${linkRow}M`, { cliMouseEnabled: false });
    expect(result.consumed).toBe(true);
    expect(result.actions).toContainEqual({ type: "open-link", target: "docs/decisions/d1.md" });
  });

  it("L0.5b: transcodes CLI-zone SGR clicks to SGR/urxvt/utf8/x10 and filters unsubscribed classes", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
      side: "right",
    });
    // SGR (1006) verbatim
    const sgr = panel.handleInput("\x1b[<0;10;5M\x1b[<0;10;5m", {
      cliMouseEnabled: true,
      cliMouseMode: 1000,
      cliMouseEncoding: "sgr",
    });
    expect(sgr.consumed).toBe(false);
    expect(sgr.forward).toBe("\x1b[<0;10;5M\x1b[<0;10;5m");

    // urxvt (1015): press button 0 => 32; release => 35
    const urxvt = panel.handleInput("\x1b[<0;10;5M\x1b[<0;10;5m", {
      cliMouseEnabled: true,
      cliMouseMode: 1000,
      cliMouseEncoding: "urxvt",
    });
    expect(urxvt.consumed).toBe(false);
    expect(urxvt.forward).toBe("\x1b[32;10;5M\x1b[35;10;5M");

    // X10 (default): press encoded as ESC [ M cb cx cy; mode 9 drops release & wheel & motion
    const x10Mode9 = panel.handleInput("\x1b[<0;10;5M\x1b[<0;10;5m\x1b[<64;10;5M", {
      cliMouseEnabled: true,
      cliMouseMode: 9,
      cliMouseEncoding: "x10",
    });
    expect(x10Mode9.consumed).toBe(false);
    expect(x10Mode9.forward).toBe(`\x1b[M${String.fromCharCode(32, 42, 37)}`);

    // Mode 1000 drops motion (button bit 32)
    const motionUnder1000 = panel.handleInput("\x1b[<35;10;5M", {
      cliMouseEnabled: true,
      cliMouseMode: 1000,
      cliMouseEncoding: "sgr",
    });
    expect(motionUnder1000.consumed).toBe(true);

    // Mode 1002 forwards drag motion (button 32) and drops free motion (button 35)
    const dragUnder1002 = panel.handleInput("\x1b[<32;10;5M\x1b[<35;10;5M", {
      cliMouseEnabled: true,
      cliMouseMode: 1002,
      cliMouseEncoding: "sgr",
    });
    expect(dragUnder1002.consumed).toBe(false);
    expect(dragUnder1002.forward).toBe("\x1b[<32;10;5M");

    // Shift keeps native-selection: never acted on, never forwarded
    const shiftClick = panel.handleInput("\x1b[<4;10;5M", {
      cliMouseEnabled: true,
      cliMouseMode: 1003,
      cliMouseEncoding: "sgr",
    });
    expect(shiftClick.consumed).toBe(true);
    expect(shiftClick.actions).toEqual([]);
  });

  it("L0.5b: routes last row to CLI/panel when status bar is inactive and consumes non-marker bar clicks when active", () => {
    const geomInactive = {
      totalCols: 100,
      totalRows: 30,
      childCols: 99,
      open: false,
      side: "right" as const,
      statusBarActive: false,
    };
    // Last row, CLI columns => CLI zone (not status-marker!)
    const cliLastRow = routePanelMouse(
      { button: 0, x: 96, y: 30, release: false, wheel: false, shift: false },
      geomInactive,
      { cliMouseEnabled: true },
    );
    expect(cliLastRow.zone).toBe("cli");
    expect(cliLastRow.forwardToCli).toBe(true);
    // Last row, marker column => panel zone
    const markerLastRow = routePanelMouse(
      { button: 0, x: 100, y: 30, release: false, wheel: false, shift: false },
      geomInactive,
      { cliMouseEnabled: true },
    );
    expect(markerLastRow.zone).toBe("panel");
    expect(markerLastRow.forwardToCli).toBe(false);

    // When status bar IS active, non-marker bar click never reaches CLI
    const barMiddle = routePanelMouse(
      { button: 0, x: 20, y: 30, release: false, wheel: false, shift: false },
      { ...geomInactive, statusBarActive: true },
      { cliMouseEnabled: true },
    );
    expect(barMiddle.forwardToCli).toBe(false);
    expect(barMiddle.zone).toBe("status-bar");
  });

  it("L0.5b: buffers split SGR mouse sequences and never disables outer mouse on close", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
      side: "right",
    });
    const part1 = panel.handleInput("\x1b[<0;100;", { cliMouseEnabled: true, cliMouseMode: 1000, cliMouseEncoding: "sgr" });
    expect(part1.consumed).toBe(true);
    const part2 = panel.handleInput("15M", { cliMouseEnabled: true, cliMouseMode: 1000, cliMouseEncoding: "sgr" });
    expect(part2.consumed).toBe(true);
    expect(panel.isOpen()).toBe(true);
    out.chunks.length = 0;
    panel.toggle();
    expect(panel.isOpen()).toBe(false);
    expect(out.text()).not.toContain("\x1b[?1000l");
    expect(out.text()).not.toContain("\x1b[?1006l");
    expect(out.text()).not.toContain("\x1b[?69l");
  });
});

describe("child mouse tracking detection", () => {
  it("reflects the CLI's own DECSET mouse modes", () => {
    const tracker = new TerminalModeTracker();
    expect(tracker.isMouseTrackingEnabled()).toBe(false);
    tracker.feed("\x1b[?1002h\x1b[?1006h");
    expect(tracker.isMouseTrackingEnabled()).toBe(true);
    tracker.feed("\x1b[?1002l");
    expect(tracker.isMouseTrackingEnabled()).toBe(false);
  });
});

describe("PANEL L1 unit helpers (hit spans, expander state, wheel step, width accounting)", () => {
  it("exposes exact mode hit spans matching rendered columns and falls back cleanly on glyph oracle disagreement", () => {
    expect(RIGHT_PANEL_WHEEL_STEP).toBe(3);
    expect(panelDisplayColumns("a\u0301中文")).toBe(5);
    expect(panelDisplayColumns("■")).toBe(1);
    expect(resolveStatusGlyph("paused").symbol).toBe("■");
    expect(resolveStatusGlyph("paused", () => 2).symbol).toBe("#");
    expect(resolveStatusGlyph("running", () => 2).symbol).toBe(">");

    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: fixtureSnapshot(),
      width: 32,
      side: "right",
    });
    panel.toggle();
    expect(out.text()).toContain("▾ core");
    expect(out.text()).toContain("▾ docs");
    expect(out.text()).not.toContain("core (");
    // Inc5-4 (B): on the right, column 69 holds the vertical separator and the
    // content starts at 70: [Décisions] (70..80), space (81), Suivi (82..86).
    expect(panel.viewHitSpans()).toEqual([
      { view: "decisions", startCol: 70, endCol: 80 },
      { view: "track", startCol: 82, endCol: 86 },
    ]);
  });

  it("toggles delegated expander via right/left/Space keys and never leaks draft state into selectedDelegatedNamesForBar", () => {
    const out = new FakeOut();
    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-1",
      groups: [
        {
          title: "core",
          sessions: [
            {
              id: "s-1",
              label: "alpha",
              status: "running",
              draftRecovery: "saved-for-recovery",
              draftCapability: "refused-no-draft-adapter",
              delegatedNames: ["w-1"],
              delegatedChildren: [
                { id: "j-1", label: "w-1", tool: "claude", state: "running", origin: "cli:h2a-delegate" },
              ],
            },
            {
              id: "s-2",
              label: "beta",
              status: "idle",
              delegatedDegraded: true,
            },
          ],
        },
      ],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: snap,
      width: 32,
      side: "right",
    });
    // Closed: undefined (byte-identical count form)
    expect(panel.selectedDelegatedNamesForBar()).toBeUndefined();

    panel.toggle();
    expect(panel.selectedDelegatedNamesForBar()).toEqual(["w-1"]);
    const exp = panel.handleInput("\x1b[C", { cliMouseEnabled: false }); // Right arrow
    expect(exp.actions).toEqual([
      { type: "toggle-delegated-expander", sessionId: "s-1", expanded: true },
    ]);
    expect(out.text()).toContain("w-1");
    const col = panel.handleInput("\x1b[D", { cliMouseEnabled: false }); // Left arrow
    expect(col.actions).toEqual([
      { type: "toggle-delegated-expander", sessionId: "s-1", expanded: false },
    ]);

    // Move to beta (delegatedDegraded) -> bar receives "unknown" (`deleg ?`)
    panel.handleInput("\x1b[B", { cliMouseEnabled: false });
    expect(panel.selectedDelegatedNamesForBar()).toBe("unknown");

    // Clear selection -> undefined (byte-identical count form)
    panel.clearSelection();
    expect(panel.selectedDelegatedNamesForBar()).toBeUndefined();
  });
});

describe("S2 restorable expander (plan 09-S2)", () => {
  function restorableSnapshot(): RightPanelSnapshot {
    return buildRightPanelSnapshot({
      currentSessionId: "s-live",
      groups: [
        {
          title: "core",
          sessions: [{ id: "s-live", label: "live", status: "running" }],
          restorable: [
            {
              key: "registry:dead-1",
              label: "dead-one",
              reason: "launch-cap",
              reasonText: "launch cap",
              state: "queued",
              relaunch: {
                args: ["run", "claude", "/src/a", "--resume", "sid-1", "--name", "dead-one", "--no-attach"],
                env: [],
                cwd: "/src/a",
              },
            },
            {
              key: "registry:dead-2",
              label: "dead-two",
              reason: "unresolved-conversation",
              reasonText: "conversation not resolved",
              state: "queued",
            },
            {
              key: "registry:dead-3",
              label: "dead-three",
              reason: "dual-host",
              reasonText: "identity on two hosts",
              state: "queued",
            },
            {
              key: "registry:dead-4",
              label: "dead-four",
              reason: "unknown-view",
              reasonText: "view unknown",
              state: "queued",
            },
            {
              key: "registry:dead-5",
              label: "dead-five",
              reason: "unclassified-scan",
              reasonText: "unclassified-scan",
              state: "queued",
            },
          ],
        },
      ],
      decisions: [],
    });
  }

  function plainish(text: string): string {
    return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  }

  it("should list every restorable row under its tab, uncapped, with its reason", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: restorableSnapshot(),
      width: 60,
      side: "right",
    });
    const mark = out.chunks.length;
    panel.toggle();
    const collapsed = plainish(out.chunks.slice(mark).join(""));
    expect(panel.isOpen()).toBe(true);
    expect(collapsed).toContain("5 restorable");
    for (const label of ["dead-one", "dead-two", "dead-three", "dead-four", "dead-five"]) {
      expect(collapsed).not.toContain(label);
    }

    // Walk down to the expander and open it: one uncapped section, one motif a row.
    panel.handleInput("j", { cliMouseEnabled: false });
    const toggled = panel.handleInput("\r", { cliMouseEnabled: false });
    expect(toggled.actions).toContainEqual({
      type: "toggle-restorable-expander",
      tab: "core",
      groupKey: "title:core",
      expanded: true,
    });
    const expanded = plainish(out.chunks.slice(mark).join(""));
    for (
      const [label, reason] of [
        ["dead-one", "launch cap"],
        ["dead-two", "conversation not resolved"],
        ["dead-three", "identity on two hosts"],
        ["dead-four", "view unknown"],
        ["dead-five", "unclassified-scan"],
      ]
    ) {
      expect(expanded).toContain(label);
      expect(expanded).toContain(reason);
    }

    // Enter on the relaunchable row offers its gesture; a row without
    // gesture offers nothing and guesses no identifier.
    panel.handleInput("j", { cliMouseEnabled: false });
    const gesture = panel.handleInput("\r", { cliMouseEnabled: false });
    expect(gesture.actions).toContainEqual({
      type: "activate-restorable-row",
      key: "registry:dead-1",
    });
    panel.handleInput("j", { cliMouseEnabled: false });
    const silent = panel.handleInput("\r", { cliMouseEnabled: false });
    expect(silent.actions).toEqual([]);
  });

  it("should not walk into a collapsed restorable section", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: restorableSnapshot(),
      width: 60,
      side: "right",
    });
    panel.toggle();
    // Down from the live session lands on the collapsed expander.
    const down = panel.handleInput("j", { cliMouseEnabled: false });
    expect(down.actions).toEqual([]);
    // A further Down stays clamped instead of selecting any hidden row; Up + Enter returns to live session.
    const hidden = panel.handleInput("j", { cliMouseEnabled: false });
    expect(hidden.actions).toEqual([]);
    panel.handleInput("k", { cliMouseEnabled: false });
    const enter = panel.handleInput("\r", { cliMouseEnabled: false });
    expect(enter.actions).toContainEqual({
      type: "activate-session",
      index: 0,
      sessionId: "s-live",
    });
  });

  it("should paint an empty state text as motif alone, never deferred (NB-14)", () => {
    const out = new FakeOut();
    const snapshot = restorableSnapshot();
    const core = snapshot.workspaces[0]!;
    core.restorable = [
      {
        key: "registry:capped-1",
        label: "capped-one",
        reason: "launch-cap",
        reasonText: "launch cap",
        state: "deferred",
        stateText: "",
        relaunch: {
          args: ["run", "claude", "/src/a", "--resume", "sid-1", "--name", "capped-one", "--no-attach"],
          env: [],
          cwd: "/src/a",
        },
      },
    ];
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot,
      width: 60,
      side: "right",
    });
    panel.toggle();
    // Walk down to the expander and open it.
    panel.handleInput("j", { cliMouseEnabled: false });
    const mark = out.chunks.length;
    panel.handleInput("\r", { cliMouseEnabled: false });
    const expanded = plainish(out.chunks.slice(mark).join(""));
    expect(expanded).toContain("capped-one");
    // The motif stands alone in parentheses: no state, no separator.
    expect(expanded).toContain("(launch cap)");
    expect(expanded).not.toContain("deferred");
  });

  it("should select a restorable row on first click and fire its gesture on second click", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: restorableSnapshot(),
      width: 60,
      side: "right",
    });
    panel.toggle();
    // Open the expander by keyboard, then click the first row twice.
    panel.handleInput("j", { cliMouseEnabled: false });
    const mark = out.chunks.length;
    panel.handleInput("\r", { cliMouseEnabled: false });
    const rowY = rowOf(out, "dead-one", mark);
    expect(rowY).toBeGreaterThan(1);
    const clickRow = (y: number) =>
      panel.handleInputBytes(Buffer.from(`\x1b[<0;90;${y}M`), { cliMouseEnabled: false });
    const first = clickRow(rowY);
    expect(first.actions).toEqual([]);
    const second = clickRow(rowY);
    expect(second.actions).toContainEqual({
      type: "activate-restorable-row",
      key: "registry:dead-1",
    });
  });
});

// ---------------------------------------------------------------------------
// Station panel ergonomics: width, one-click activation, help, restorable list
// ---------------------------------------------------------------------------

import {
  RIGHT_PANEL_ADJUST_MAX_WIDTH,
  RIGHT_PANEL_AUTO_MAX_WIDTH,
  RIGHT_PANEL_AUTO_MIN_WIDTH,
  RIGHT_PANEL_MIN_CHILD_COLS,
  RIGHT_PANEL_MIN_WIDTH,
  RIGHT_PANEL_WIDTH_STEP,
  autoRightPanelWidth,
  explicitRightPanelWidth,
  groupRestorableRows,
  isUsefulRestorableRow,
  type RightPanelRestorableRow,
} from "./right-panel.js";

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

/** Rows of the panel as last painted, by 1-based screen row. */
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
  throw new Error(`no painted row contains ${JSON.stringify(needle)}`);
}

const INPUT = { cliMouseEnabled: false } as const;
const click = (x: number, y: number): string => `\x1b[<0;${x};${y}M`;

describe("station panel width: a bounded share of the terminal, adjustable by hand", () => {
  it("should take 30 % of the terminal between 32 and 64 columns", () => {
    expect(autoRightPanelWidth(250)).toBe(RIGHT_PANEL_AUTO_MAX_WIDTH);
    expect(autoRightPanelWidth(160)).toBe(48);
    expect(autoRightPanelWidth(120)).toBe(44);
    expect(autoRightPanelWidth(100)).toBe(RIGHT_PANEL_AUTO_MIN_WIDTH);
    expect(autoRightPanelWidth(0)).toBe(RIGHT_PANEL_DEFAULT_WIDTH);
  });

  it("should leave the session its minimum width on a narrow terminal", () => {
    // 66 columns: 32 for the panel would leave 34 to the session; it gets 26.
    expect(autoRightPanelWidth(66)).toBe(66 - RIGHT_PANEL_MIN_CHILD_COLS);
    expect(autoRightPanelWidth(60)).toBe(RIGHT_PANEL_MIN_WIDTH);
    for (let cols = 60; cols <= 400; cols += 1) {
      const width = autoRightPanelWidth(cols);
      expect(cols - width, `cols ${cols}`).toBeGreaterThanOrEqual(RIGHT_PANEL_MIN_CHILD_COLS);
      expect(width, `cols ${cols}`).toBeGreaterThanOrEqual(RIGHT_PANEL_MIN_WIDTH);
    }
  });

  it("should report an explicit width only when the environment or the configuration names one", () => {
    expect(explicitRightPanelWidth({}, {})).toBeUndefined();
    expect(explicitRightPanelWidth({ H2A_RIGHT_PANEL_WIDTH: "44" }, {})).toBe(44);
    expect(explicitRightPanelWidth({}, { rightPanel: { width: 50 } })).toBe(50);
    expect(explicitRightPanelWidth({ H2A_RIGHT_PANEL_WIDTH: "5" }, {})).toBe(RIGHT_PANEL_MIN_WIDTH);
    // The attach panel keeps its fixed default.
    expect(resolveRightPanelWidth({}, {})).toBe(RIGHT_PANEL_DEFAULT_WIDTH);
  });

  it("should follow the terminal in automatic mode and keep a fixed width otherwise", () => {
    const out = new FakeOut();
    out.columns = 200;
    const auto = new RightPanelController({ stdout: out, snapshot: fixtureSnapshot(), autoWidth: true });
    auto.setOpen(true);
    expect(auto.width()).toBe(60);
    expect(auto.childCols(200)).toBe(140);
    out.columns = 120;
    expect(auto.width()).toBe(44);
    const fixed = new RightPanelController({ stdout: out, snapshot: fixtureSnapshot(), width: 40, autoWidth: true });
    out.columns = 200;
    expect(fixed.width()).toBe(40);
  });

  it("should resize with + and - when the panel has the keyboard, inside the bounds", () => {
    const out = new FakeOut();
    out.columns = 200;
    const panel = new RightPanelController({ stdout: out, snapshot: fixtureSnapshot(), autoWidth: true, resizable: true });
    panel.setOpen(true, { focus: true });
    const wider = panel.handleInput("+", INPUT);
    expect(wider.actions).toEqual([{ type: "resize-panel", width: 60 + RIGHT_PANEL_WIDTH_STEP }]);
    expect(panel.width()).toBe(64);
    const narrower = panel.handleInput("--", INPUT);
    expect(narrower.actions.map((a) => a.type)).toEqual(["resize-panel", "resize-panel"]);
    expect(panel.width()).toBe(56);
    // Lower bound, then upper bound (the session keeps 40 columns).
    for (let i = 0; i < 40; i += 1) panel.handleInput("-", INPUT);
    expect(panel.width()).toBe(RIGHT_PANEL_MIN_WIDTH);
    expect(panel.handleInput("-", INPUT).actions).toEqual([]);
    for (let i = 0; i < 80; i += 1) panel.handleInput("+", INPUT);
    expect(panel.width()).toBe(RIGHT_PANEL_ADJUST_MAX_WIDTH);
    out.columns = 150;
    expect(panel.width()).toBe(150 - RIGHT_PANEL_MIN_CHILD_COLS);
  });

  it("should ignore + and - on a panel that is not resizable (attach)", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({ stdout: out, snapshot: fixtureSnapshot() });
    panel.setOpen(true, { focus: true });
    expect(panel.handleInput("+", INPUT).actions).toEqual([]);
    expect(panel.width()).toBe(RIGHT_PANEL_DEFAULT_WIDTH);
  });

  it("should resize from the footer buttons with the mouse", () => {
    const out = new FakeOut();
    out.columns = 200;
    const panel = new RightPanelController({
      stdout: out, snapshot: fixtureSnapshot(), autoWidth: true, resizable: true, side: "right", isStatusBarActive: () => false,
    });
    panel.setOpen(true);
    panel.paint();
    const footer = paintedRows(out).get(out.rows)!;
    expect(footer.trimEnd().endsWith("[-] [+]")).toBe(true);
    // `[+]` is the last three columns of the terminal, `[-]` the three before the gap.
    const plus = panel.handleInput(click(199, out.rows), INPUT);
    expect(plus.actions).toEqual([{ type: "resize-panel", width: 64 }]);
    const minus = panel.handleInput(click(200 - 6, out.rows), INPUT);
    expect(minus.actions).toEqual([{ type: "resize-panel", width: 60 }]);
    // Mode bar Tracking/Décisions buttons respond on viewFooterRow().
    const trkSpan = panel.viewHitSpans().find((s) => s.view === "track")!;
    expect(panel.handleInput(click(trkSpan.startCol + 1, panel.viewFooterRow()!), INPUT).actions).toEqual([
      { type: "select-view", view: "track" },
    ]);
  });
});

describe("station panel click: one click switches, the help says so", () => {
  it("should activate a session on its first click when the station asks for it", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out, snapshot: fixtureSnapshot(), clickActivates: true, side: "right", isStatusBarActive: () => false,
    });
    panel.setOpen(true);
    panel.paint();
    const row = rowOf(out, "beta");
    const result = panel.handleInput(click(out.columns - 5, row), INPUT);
    expect(result.actions).toEqual([{ type: "activate-session", index: 1, sessionId: "s-blocked" }]);
    expect(panel.selectedSessionIndex()).toBe(1);
  });

  it("should keep the two-click rule without the option (attach panel unchanged)", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({ stdout: out, snapshot: fixtureSnapshot(), side: "right", isStatusBarActive: () => false });
    panel.setOpen(true);
    panel.paint();
    const row = rowOf(out, "beta");
    expect(panel.handleInput(click(out.columns - 5, row), INPUT).actions).toEqual([
      { type: "select-session", index: 1, sessionId: "s-blocked" },
    ]);
    expect(panel.handleInput(click(out.columns - 5, row), INPUT).actions).toEqual([
      { type: "activate-session", index: 1, sessionId: "s-blocked" },
    ]);
  });

  it("should paint the compact help on the footer without encroaching on Décisions/Tracking and hide it on a short panel", () => {
    const out = new FakeOut();
    out.columns = 200;
    const hints = ["click: open the session", "▸: unfold", "[-] [+]: width"];
    const panel = new RightPanelController({
      stdout: out, snapshot: fixtureSnapshot(), autoWidth: true, side: "right", labels: { hints }, isStatusBarActive: () => false,
    });
    panel.setOpen(true);
    panel.paint();
    const rows = paintedRows(out);
    expect(rows.get(out.rows)!.trimEnd()).toBe("click: open the session");
    // No painted line passes the column of the vertical separator (inc5-4 B).
    // PR 622: a status row reserves the two cells before its sign, so it can
    // stop short of the width; no row ever reaches it.
    for (const [, text] of rows) expect(panelDisplayColumns(text)).toBeLessThanOrEqual(60 - 1);

    // Narrow panel still holds exact width without wrapping.
    out.columns = 100;
    const mark = out.chunks.length;
    panel.paint();
    const narrow = paintedRows(out, mark);
    expect(narrow.get(out.rows)!.trimEnd()).toBe("click: open the session");
    for (const [, text] of narrow) {
      expect(panelDisplayColumns(text)).toBeLessThanOrEqual(RIGHT_PANEL_AUTO_MIN_WIDTH - 1);
    }

    // Under 16 rows hints are hidden.
    out.rows = 7;
    const shortMark = out.chunks.length;
    panel.paint();
    expect([...paintedRows(out, shortMark).values()].join("\n")).not.toContain("click:");
  });

  it("should keep a clicked row on its painted line when help lines are shown", () => {
    const out = new FakeOut();
    const panel = new RightPanelController({
      stdout: out, snapshot: fixtureSnapshot(), clickActivates: true, side: "right",
      labels: { hints: ["click: open"] }, isStatusBarActive: () => false,
    });
    panel.setOpen(true);
    panel.paint();
    // The help line itself is inert.
    const helpRow = rowOf(out, "click: open");
    expect(panel.handleInput(click(out.columns - 5, helpRow), INPUT).actions).toEqual([]);
    expect(panel.handleInput(click(out.columns - 5, rowOf(out, "alpha")), INPUT).actions).toEqual([
      { type: "activate-session", index: 0, sessionId: "s-current" },
    ]);
  });
});

describe("station restorable list: useful rows first, scans folded and counted", () => {
  const relaunch = { args: ["run"], env: [], cwd: "/src/x" } as const;
  function noisyRows(): RightPanelRestorableRow[] {
    const rows: RightPanelRestorableRow[] = [
      { key: "registry:blocked", label: "blocked", reason: "unresolved-conversation", state: "ended" },
    ];
    for (let i = 0; i < 300; i += 1) {
      rows.push({ key: `scan:engram:${i}`, label: "engram", reason: "unclassified-scan", state: "ended" });
    }
    rows.push({ key: "registry:muse", label: "muse", reason: "launch", state: "queued", relaunch });
    for (let i = 0; i < 40; i += 1) {
      rows.push({ key: `scan:h2a:${i}`, label: "h2a/tmp/wt", reason: "unclassified-scan", state: "ended" });
    }
    rows.push({ key: "registry:capped", label: "capped", reason: "launch-cap", state: "deferred", relaunch });
    rows.push({ key: "scan:solo", label: "solo", reason: "per-project-scan-cap", state: "ended" });
    return rows;
  }
  function noisySnapshot(): RightPanelSnapshot {
    return buildRightPanelSnapshot({
      currentSessionId: "s-current",
      groups: [
        {
          title: "core",
          sessions: [{ id: "s-current", label: "alpha", status: "running" }],
          restorable: noisyRows(),
          restorableHeader: "3 restorable + 341 scans",
        },
      ],
      decisions: [],
    });
  }
  function noisyPanel(out: FakeOut): RightPanelController {
    out.columns = 200;
    out.rows = 40;
    const panel = new RightPanelController({
      stdout: out, snapshot: noisySnapshot(), autoWidth: true, clickActivates: true, groupRestorable: true, side: "right",
      labels: { archivedHeader: (count, groups) => `${count} scans (${groups} labels) [a]` },
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    return panel;
  }

  it("should tell a row worth a line from a scan without any gesture", () => {
    const rows = noisyRows();
    expect(isUsefulRestorableRow(rows.find((r) => r.key === "registry:muse")!)).toBe(true);
    expect(isUsefulRestorableRow(rows.find((r) => r.key === "registry:blocked")!)).toBe(true);
    expect(isUsefulRestorableRow(rows.find((r) => r.key === "scan:solo")!)).toBe(false);
    expect(isUsefulRestorableRow({ key: "scan:f", label: "f", reason: "unclassified-scan", state: "failed" })).toBe(true);
  });

  it("should put the relaunchable rows first and fold 341 scans into 3 counted groups", () => {
    const grouped = groupRestorableRows(noisyRows());
    expect(grouped.useful.map((row) => row.key)).toEqual(["registry:muse", "registry:capped", "registry:blocked"]);
    expect(grouped.archivedCount).toBe(341);
    expect(grouped.archivedGroups.map((row) => row.label)).toEqual(["engram ×300", "h2a/tmp/wt ×40", "solo"]);
    expect(grouped.archivedGroups.every((row) => row.relaunch === undefined)).toBe(true);
    // The place of a row never depends on the state of its relaunch.
    const moved = noisyRows().map((row) =>
      row.key === "registry:capped" ? { ...row, state: "launching" as const } : row,
    );
    expect(groupRestorableRows(moved).useful.map((row) => row.key)).toEqual(grouped.useful.map((row) => row.key));
  });

  it("should stay collapsed by default, then show 3 rows and one folded line instead of 344", () => {
    const out = new FakeOut();
    const panel = noisyPanel(out);
    const collapsed = [...paintedRows(out).values()].join("\n");
    expect(collapsed).toContain("▸ 3 restorable + 341 scans");
    expect(collapsed).not.toContain("engram");
    expect(collapsed).not.toContain("muse");

    const mark = out.chunks.length;
    panel.handleInput(click(150, rowOf(out, "3 restorable")), INPUT);
    const open = [...paintedRows(out, mark).values()].map((line) => line.trimEnd()).filter((line) => line !== "");
    expect(open).toContain("Portefeuilles");
    expect(open).toContain("▾ core");
    expect(open.some((l) => l.includes("alpha") && l.endsWith("▶"))).toBe(true);
    expect(open).toContain("  ▾ 3 restorable + 341 scans");
    expect(open).toContain("    · muse (queued)");
    expect(open).toContain("    · capped (launch-cap · deferred)");
    expect(open).toContain("    · blocked (ended · unresolved-conversation)");
    expect(open).toContain("    ▸ 341 scans (3 labels) [a]");
    expect(open.some((l) => l.includes("[Décisions]  Suivi"))).toBe(true);
  });

  it("should unfold the scans with a click or the a key, one line per label with its count", () => {
    const out = new FakeOut();
    const panel = noisyPanel(out);
    panel.handleInput(click(150, rowOf(out, "3 restorable")), INPUT);
    let mark = out.chunks.length;
    const unfolded = panel.handleInput(click(150, rowOf(out, "341 scans (")), INPUT);
    expect(unfolded.actions).toEqual([{ type: "toggle-restorable-archive", tab: "core", groupKey: "title:core", expanded: true }]);
    const lines = [...paintedRows(out, mark).values()].map((line) => line.trimEnd());
    expect(lines).toContain("    ▾ 341 scans (3 labels) [a]");
    expect(lines).toContain("      · engram ×300 (ended · unclassified-scan)");
    expect(lines).toContain("      · h2a/tmp/wt ×40 (ended · unclassified-scan)");
    expect(lines).toContain("      · solo (ended · per-project-scan-cap)");
    expect(lines.filter((line) => line.includes("engram"))).toHaveLength(1);

    mark = out.chunks.length;
    expect(panel.handleInput("a", INPUT).actions).toEqual([
      { type: "toggle-restorable-archive", tab: "core", groupKey: "title:core", expanded: false },
    ]);
    expect([...paintedRows(out, mark).values()].join("\n")).not.toContain("engram");
  });

  it("should offer the gesture of a relaunchable row on one click, and none on a folded scan", () => {
    const out = new FakeOut();
    const panel = noisyPanel(out);
    panel.handleInput(click(150, rowOf(out, "3 restorable")), INPUT);
    let mark = out.chunks.length;
    panel.paint();
    expect(panel.handleInput(click(150, rowOf(out, "capped", mark)), INPUT).actions).toEqual([
      { type: "activate-restorable-row", key: "registry:capped" },
    ]);
    panel.handleInput(click(150, rowOf(out, "341 scans (", mark)), INPUT);
    mark = out.chunks.length;
    panel.paint();
    expect(panel.handleInput(click(150, rowOf(out, "engram ×300", mark)), INPUT).actions).toEqual([]);
  });

  it("should walk the useful rows with the keyboard and activate the one under the cursor", () => {
    const out = new FakeOut();
    const panel = noisyPanel(out);
    // alpha → expander → open it → muse → capped → Enter.
    panel.handleInput("j", INPUT);
    panel.handleInput("\r", INPUT);
    panel.handleInput("jj", INPUT);
    expect(panel.handleInput("\r", INPUT).actions).toEqual([
      { type: "activate-restorable-row", key: "registry:capped" },
    ]);
    // Past the last useful row (on blocked then ▸ 341 scans), Enter toggles scan archive rather than launching scans.
    panel.handleInput("jj", INPUT);
    expect(panel.handleInput("\r", INPUT).actions[0]?.type).toBe("toggle-restorable-archive");
  });

  it("should keep the plain uncapped list without the option (attach panel unchanged)", () => {
    const out = new FakeOut();
    out.columns = 200;
    out.rows = 520;
    const panel = new RightPanelController({ stdout: out, snapshot: noisySnapshot(), width: 60, side: "right", isStatusBarActive: () => false });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const mark = out.chunks.length;
    panel.handleInput(click(150, rowOf(out, "3 restorable")), INPUT);
    const lines = [...paintedRows(out, mark).values()];
    expect(lines.filter((line) => line.includes("engram"))).toHaveLength(300);
  });
});

describe("L1 — collapsible portfolios (open: true|false)", () => {
  it("renders a closed portfolio on one line without count and toggles open/closed on one click", () => {
    const out = new FakeOut();
    out.columns = 180;
    out.rows = 30;
    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-live",
      groups: [
        {
          title: "portfolio 1",
          open: true,
          sessions: [{ id: "s-live", label: "swarm", status: "running" }],
          restorable: [
            { key: "k-1", label: "h2a", project: "h2a", reason: "launch", state: "queued" },
            { key: "scan-1", label: "old", project: "h2a", reason: "unclassified-scan", state: "ended" },
          ],
        },
        {
          title: "portfolio 4",
          open: false,
          sessionCount: 11,
          sessions: [{ id: "hidden-live", label: "a12-abcdefgh", status: "running" }],
          restorable: [],
        },
      ],
      decisions: [],
      degraded: false,
    });

    const panel = new RightPanelController({
      stdout: out,
      snapshot: snap,
      width: 48,
      side: "right",
      clickActivates: true,
      groupRestorable: true,
      showPortfolios: true,
      labels: { portfoliosHeader: "Portefeuilles" },
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const rendered = [...paintedRows(out, 0).values()].map((l) => l.trimEnd());
    expect(rendered.some((l) => l.includes("▾ portfolio 1"))).toBe(true);
    expect(rendered.some((l) => l.includes("▸ portfolio 4"))).toBe(true);
    expect(rendered.some((l) => l.includes("portfolio 1 ("))).toBe(false);
    expect(rendered.some((l) => l.includes("a12-abcdefgh"))).toBe(false);

    // One click on closed portfolio 4 opens it and selects its tab.
    const yClosed = rowOf(out, "▸ portfolio 4");
    const openRes = panel.handleInput(click(150, yClosed), INPUT);
    expect(openRes.actions).toEqual([{ type: "toggle-portfolio", tab: "portfolio 4", open: true }]);
    expect(panel.activeTabIndex).toBe(1);

    // One click on open portfolio 1 closes it.
    const yOpen = rowOf(out, "▾ portfolio 1");
    const closeRes = panel.handleInput(click(150, yOpen), INPUT);
    expect(closeRes.actions).toEqual([{ type: "toggle-portfolio", tab: "portfolio 1", open: false }]);
  });
});

describe("stopped lane fold", () => {
  const repo = { title: "Garden", members: ["orchard"], open: true, sessions: [] } satisfies RightPanelWorkspace;
  const stoppedPin = { convId: "stopped", label: "Stopped lane", project: "orchard",
    role: "builder", state: "ended" } as const;

  function show(snapshot: RightPanelSnapshot) {
    const out = new FakeOut();
    out.columns = 180;
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", consultationMode: true,
      clickActivates: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    return { out, panel };
  }

  it("folds unresolved pins and pins that exited without an owner stop", () => {
    const exited = { convId: "11111111-1111-4111-8111-111111111111", label: "Exited on its own", role: "builder" };
    const unresolved = { convId: "unresolved", label: "Unresolved lane", role: "builder" };
    const now = "2026-01-01T00:00:00Z";
    const { pinned } = resolvePinnedRowsForGroup({
      home: "/example", group: { title: repo.title, projects: ["orchard"], pinned: [unresolved, exited] },
      registryEntries: [{
        id: "h2a-exited", convId: exited.convId, tool: "codex", kind: "local-native", cwd: "/example/src/orchard",
        source: "run", enrolledAt: now, lastSeenAt: now, endedAt: now,
      }],
    });
    expect(pinned[0]).toMatchObject({ reason: "unresolved-conversation" });
    expect(pinned[0]?.state).toBeUndefined();
    expect(pinned[0]?.relaunch).toBeUndefined();
    expect(pinned[1]).toMatchObject({ state: "deferred", relaunch: { cwd: "/example/src/orchard" } });
    expect(pinned[1]?.stoppedByOwner).toBeUndefined();
    expect(pinned[1]?.sessionId).toBeUndefined();
    const { out, panel } = show(buildRightPanelSnapshot({
      groups: [{ ...repo, pinned: [...pinned,
        { ...stoppedPin, convId: "launch", label: "Launching lane", state: "launching" },
        { ...stoppedPin, convId: "queued", label: "Queued lane", state: "queued" },
        { ...stoppedPin, convId: "waiting", label: "Waiting pin", status: "waiting" },
        { ...stoppedPin, convId: "control", label: "Control lane", role: "control", state: undefined },
      ] }],
      decisions: [],
    }));
    const fold = rowOf(out, "▸ 2 conversations arrêtées");
    for (const label of ["Launching lane", "Queued lane", "Waiting pin", "Control lane"]) {
      expect(rowOf(out, label)).toBeLessThan(fold);
    }
    const collapsed = [...paintedRows(out).values()].join("\n");
    expect(collapsed).not.toContain(unresolved.label);
    expect(collapsed).not.toContain(exited.label);
    expect(panel.handleInput(click(25, fold), INPUT).actions).toEqual([]);
    panel.paint();
    expect(rowOf(out, unresolved.label)).toBe(fold + 1);
    expect(rowOf(out, exited.label)).toBe(fold + 2);
    expect(paintedRows(out).get(fold + 2)).not.toContain("arrêt manuel");
  });

  it("keeps a stopped pin visible when its live MCP worker has no lazy attachment", async () => {
    const home = mkdtempSync(join(tmpdir(), "right-panel-"));
    try {
      const h2aRoot = join(home, "h2a");
      const store = join(h2aRoot, "registry");
      const registryPath = join(home, "registry.json");
      const cwd = join(home, "src", "orchard");
      const now = "2026-01-01T00:00:00Z";
      const convId = "22222222-2222-4222-8222-222222222222";
      const common = { kind: "local-tmux", cwd, tool: "codex", source: "run", enrolledAt: now, lastSeenAt: now };
      mkdirSync(store, { recursive: true });
      writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [
        { ...common, id: "parent", tmuxSession: "h2a-parent", convId, restorePolicy: "manual" },
        { ...common, id: "worker", tmuxSession: "h2a-worker", pid: 44007, sessionClass: "background", jobState: "running" },
      ] }));
      writeFileSync(join(store, "mcp-delegations.jsonl"), JSON.stringify({
        version: 1, origin: "mcp:h2a_run", workerTmuxSession: "h2a-worker", workerPid: 44007,
        delegatorTmuxSession: "h2a-parent", delegatorInstance: "codex:Garden:01", recordedAt: now,
      }) + "\n");
      const snapshot = await buildLiveRightPanelSnapshot({
        home, h2aRoot, env: {}, registryPath, currentSessionId: "", consultationMode: true, trackSources: [],
        config: { layout: { groups: [{ title: repo.title, open: true, projects: ["orchard"],
          pinned: [{ convId, label: "Stopped parent", role: "builder" }],
        }] } },
        collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
        listTmux: async () => ({ known: true, sessions: [{
          name: "h2a-worker", slug: "worker", profile: "codex", path: cwd, attached: false,
          tmuxId: "$1", tmuxCreatedAt: "1", tmuxServerPid: "44000", tmuxSocketPath: join(home, "tmux.sock"),
        }] }),
        listManagedTmuxPanes: async () => ({ known: true, panes: [] }),
        unmanagedProbe: { listProcesses: () => [], readUid: () => undefined, readCwd: () => undefined },
        activeWriterProbes: {
          listTmuxPanes: async () => ({ known: true, panes: [] }), listProcProcesses: () => [], listClaudeSessions: () => [],
        },
      });
      const workspace = snapshot.workspaces.find((ws) => ws.title === repo.title)!;
      expect(workspace.pinned?.[0]).toMatchObject({
        stoppedByOwner: true, delegatedChildren: [{ id: "worker", state: "unavailable", origin: "mcp:h2a_run" }],
      });
      expect(workspace.pinned?.[0]?.delegatedChildren?.[0]?.sessionId).toBeUndefined();
      expect(snapshot.workspaces.flatMap((ws) => ws.sessions).map((session) => session.id)).not.toContain("h2a-worker");
      const { out, panel } = show(snapshot);
      const parent = rowOf(out, "Stopped parent");
      panel.handleInput(click(25, parent), INPUT);
      panel.handleInput("\x1b[C", INPUT);
      panel.paint();
      expect(rowOf(out, "h2a-worker")).toBe(parent + 1);
    } finally {
      rmSync(home, { recursive: true });
    }
  });

  it("uses the repo scope when selecting the fold in a repo without a conductor", () => {
    const { out, panel } = show(buildRightPanelSnapshot({
      groups: [{ ...repo, pinned: [stoppedPin] }],
      decisions: [{ id: "decision", title: "Orchard decision", kind: "decision", project: "orchard" }],
      trackItems: [{ id: "item", title: "Orchard item", status: "todo", project: "orchard" }],
    }));
    const fold = rowOf(out, "▸ 1 conversation arrêtée");
    expect(panel.handleInput(click(25, fold), INPUT).actions).toEqual([]);
    panel.paint();
    expect(panel.selectedScope()).toEqual({
      kind: "workspace", label: "orchard", workspace: "orchard", wsIndex: 0, groupKey: "title:Garden",
    });
    expect(rowOf(out, "Suivi · orchard")).toBeGreaterThan(fold);
    expect(rowOf(out, "Orchard decision")).toBeGreaterThan(fold);
    panel.setBottomView("track");
    expect(rowOf(out, "Orchard item")).toBeGreaterThan(fold);
  });

  it("keeps the declared conductor visible when all candidates are stopped", () => {
    const managerConvId = "declared";
    const now = "2026-01-01T00:00:00Z";
    const { pinned } = resolvePinnedRowsForGroup({
      home: "/example",
      group: { title: repo.title, projects: ["orchard"], managerConvId, pinned: [
        { convId: "other", label: "Role-less pin" }, { convId: managerConvId, label: "Declared conductor" },
      ] },
      registryEntries: ["other", managerConvId].map((convId) => ({
        id: convId, convId, tool: "codex", kind: "local-native", cwd: "/example/src/orchard", source: "run",
        enrolledAt: now, lastSeenAt: now, restorePolicy: "manual",
      })),
    });
    expect(pinned.map(({ role, stoppedByOwner }) => ({ role, stoppedByOwner }))).toEqual([
      { role: "conductor", stoppedByOwner: true }, { role: "conductor", stoppedByOwner: true },
    ]);
    const { out } = show(buildRightPanelSnapshot({
      groups: [{ ...repo, managerConvId, pinned: [...pinned, stoppedPin] }], decisions: [],
    }));
    expect(rowOf(out, "Declared conductor")).toBeLessThan(rowOf(out, "▸ 1 conversation arrêtée"));
  });

  it.each(["failed", "done", "cancelled"] as const)("folds a parent whose %s child still has a session id", (state) => {
    const { out } = show(buildRightPanelSnapshot({
      groups: [{ ...repo, pinned: [{ ...stoppedPin, delegatedChildren: [
        { id: "child", label: "Finished child", tool: "codex", origin: "h2a-subagent", state, sessionId: "old-session" },
      ] }] }],
      decisions: [],
    }));
    expect(rowOf(out, "▸ 1 conversation arrêtée")).toBeGreaterThan(0);
    expect([...paintedRows(out).values()].join("\n")).not.toContain(stoppedPin.label);
  });

  it("moves the cursor onto the fold when its selected lane stops on refresh", () => {
    const running = { id: "running", label: stoppedPin.label, project: "orchard", status: "running" } as const;
    const neighbor = { id: "neighbor", label: "Neighbor lane", project: "orchard", status: "running" } as const;
    const { out, panel } = show(buildRightPanelSnapshot({
      groups: [{ ...repo, sessions: [running, neighbor], pinned: [{ ...stoppedPin, sessionId: running.id }] }],
      decisions: [],
    }));
    panel.handleInput(click(25, rowOf(out, stoppedPin.label)), INPUT);
    expect(panel.selectedScope()?.id).toBe(stoppedPin.convId);
    panel.setSnapshot(buildRightPanelSnapshot({
      groups: [{ ...repo, sessions: [neighbor], pinned: [stoppedPin] }], decisions: [],
    }));
    expect(panel.selectedScope()?.kind).toBe("workspace");
    expect(panel.handleInput("\r", INPUT).actions).toEqual([]);
    panel.paint();
    expect(rowOf(out, stoppedPin.label)).toBe(rowOf(out, "▾ 1 conversation arrêtée") + 1);
  });
});

describe("repo role profiles", () => {
  const oldPin = { convId: "former", label: "Former lead", role: "conductor" };
  const nextPin = { convId: "next", label: "Muse lead", role: "conductor" };
  const runs = [oldPin, nextPin].map(({ convId }, i) => ({
    id: "run-" + convId, cwd: "/example/src/orchard", convId, tool: i ? "muse" : "claude",
    tmuxSession: "h2a-" + convId, kind: "local-native", sessionClass: "human",
    enrolledAt: "invalid", lastSeenAt: "2026-01-01T00:00:00Z",
  })) as RegistryEntry[];
  const group = { title: "Garden", projects: ["orchard"], pinned: [oldPin, nextPin] };
  const live = { id: "h2a-next", label: "Muse lead", project: "orchard", role: "conductor",
    convId: "next", status: "running" as const };
  const options = { home: "/example", registryEntries: runs, group, liveByConvId: new Map([["next", live]]) };

  it("invalidEnrollmentTimeOmitted", () => {
    for (const row of resolvePinnedRowsForGroup(options).pinned) expect(row).not.toHaveProperty("enrolledAtMs");
  });

  it("folds 30 mixed stopped lanes under a live Muse conductor and preserves the fold on refresh", async () => {
    const home = mkdtempSync(join(tmpdir(), "right-panel-"));
    try {
      const registryPath = join(home, "registry.json");
      const tools = ["claude", "codex", "agy", "vibe"] as const;
      const lanes = Array.from({ length: 30 }, (_, index) => {
        const suffix = String(index).padStart(2, "0");
        return {
          id: `h2a-stopped-${suffix}`, convId: `11111111-1111-4111-8111-${suffix.padStart(12, "0")}`,
          label: `Stopped lane ${suffix}`, tool: tools[index % tools.length]!,
          kind: "local-native", cwd: join(home, "src", "orchard"), source: "run", sessionClass: "human",
          enrolledAt: "2026-01-01T00:00:00Z", lastSeenAt: "2026-01-01T00:00:00Z", restorePolicy: "manual",
        } satisfies RegistryEntry;
      });
      const registry = JSON.stringify({ version: 1, entries: lanes });
      writeFileSync(registryPath, registry);
      const pinned = lanes.slice(0, 12).map(({ convId, label }) => ({ convId, label, role: "builder" }));
      const refresh = async (): Promise<RightPanelSnapshot> => {
        const snapshot = await buildLiveRightPanelSnapshot({
          currentSessionId: "", home, h2aRoot: join(home, "h2a"), env: {}, registryPath, consultationMode: true,
          config: { layout: { groups: [{ title: "Garden", projects: ["orchard"], open: true, pinned }] } },
          collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
          listTmux: async () => ({ known: true, sessions: [] }), trackSources: [],
          activeWriterProbes: {
            listTmuxPanes: async () => ({ known: true, panes: [] }),
            listProcProcesses: () => [],
            listClaudeSessions: () => [],
          },
        });
        const repo = snapshot.workspaces.find((ws) => ws.title === "Garden")!;
        return { ...snapshot, workspaces: [{ ...repo, sessions: [{ ...live, tool: "muse" }, ...repo.sessions] }] };
      };
      const out = new FakeOut();
      out.columns = 180;
      out.rows = 100;
      const panel = new RightPanelController({
        stdout: out, snapshot: await refresh(), width: 68, side: "left", consultationMode: true,
        clickActivates: true, isStatusBarActive: () => false,
      });
      panel.setOpen(true, { focus: true });
      panel.paint();
      const owner = rowOf(out, "orchard · Muse lead");
      const fold = rowOf(out, "▸ 30 conversations arrêtées");
      expect(fold).toBe(owner + 1);
      const collapsed = [...paintedRows(out).values()].join("\n");
      expect(collapsed).not.toContain("Stopped lane");
      expect(collapsed.match(/conversations arrêtées/g)).toHaveLength(1);
      expect(panel.handleInput(click(25, fold), INPUT).actions).toEqual([]);
      panel.paint();
      expect(rowOf(out, "Stopped lane 00")).toBe(fold + 1);
      panel.setSnapshot(await refresh());
      expect(rowOf(out, "▾ 30 conversations arrêtées")).toBe(fold);
      for (const [index, lane] of lanes.entries()) {
        const row = rowOf(out, lane.label);
        expect(row).toBeGreaterThan(fold);
        expect(panel.handleInput(click(25, row), INPUT).actions).toContainEqual(expect.objectContaining(
          index < pinned.length
            ? { type: "activate-pinned-session", convId: lane.convId }
            : { type: "activate-session", sessionId: lane.id },
        ));
      }
      expect(readFileSync(registryPath, "utf8")).toBe(registry);
    } finally {
      rmSync(home, { recursive: true });
    }
  });

  it("keeps active children, waiting rows, controls, and relaunchable failed conductors above the stopped fold", () => {
    const child = {
      id: "running-child", label: "Running child", tool: "codex", origin: "h2a-subagent", state: "running",
    } satisfies RightPanelDelegatedChild;
    const out = new FakeOut();
    out.columns = 180;
    const snapshot = buildRightPanelSnapshot({
      groups: [{ title: "Garden", members: ["orchard"], sessions: [
        live,
        { id: "waiting", label: "Waiting lane", project: "orchard", status: "waiting" },
        { id: "live-paused", label: "Live paused lane", project: "orchard", status: "paused" },
        { id: "parent", label: "Stopped parent", project: "orchard", status: "paused", stoppedByOwner: true,
          delegatedChildren: [child] },
        { id: "extra-parent", label: "Extra parent", project: "orchard", status: "paused", stoppedByOwner: true,
          extraRows: [{ id: "child-row", text: "Active child row" }] },
      ], pinned: [
        { convId: "ended-parent", label: "Ended parent", project: "orchard", state: "ended",
          delegatedChildren: [{ ...child, id: "waiting-child", label: "Waiting child", state: "pending" }] },
        { convId: "control", label: "Stopped control", project: "orchard", role: "control", state: "ended" },
        { convId: "failed", label: "Relaunchable lead", project: "orchard", role: "conductor", state: "failed",
          relaunch: { args: ["run", "claude"], env: [], cwd: "/src/orchard" } },
        { convId: "finished", label: "Finished lane", project: "orchard", state: "ended",
          delegatedChildren: [{ ...child, state: "done" }] },
      ] }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", consultationMode: true,
      clickActivates: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const fold = rowOf(out, "▸ 1 conversation arrêtée");
    for (const label of ["Waiting lane", "Live paused lane", "Stopped control", "Relaunchable lead", "Active child row"]) {
      expect(rowOf(out, label)).toBeLessThan(fold);
    }
    for (const [parent, worker] of [["Stopped parent", "Running child"], ["Ended parent", "Waiting child"]] as const) {
      const row = rowOf(out, parent);
      expect(row).toBeLessThan(fold);
      panel.handleInput(click(25, row), INPUT);
      panel.handleInput("\x1b[C", INPUT);
      panel.paint();
      expect(rowOf(out, worker)).toBe(row + 1);
    }
  });

  it("folds the unrelated failed worker and preserves the former lead fold", () => {
    const dir = mkdtempSync(join(tmpdir(), "garden-"));
    try {
      const configPath = join(dir, "config.json");
      writeFileSync(configPath, JSON.stringify({ layout: { groups: [group] } }));
      const switchProof = {
        id: "forward", scope: "ws:example", localCloneKey: "clone:one", cwd: runs[0]!.cwd,
        sourceRun: "run-former", receiverRun: "run-next", claim: "a", claimedAt: "b",
      };
      writePortfolioPin({ configPath, action: "replace", convId: "former", replacement: "next", switchProof });
      const receipts = readPaneReceipts(configPath);
      const show = (paneReceipts = receipts, registryEntries = runs, title = group.title) => {
        const [former, next] = resolvePinnedRowsForGroup({
          ...options, group: { ...group, title }, registryEntries, paneReceipts,
        }).pinned;
        const failed = {
          ...former!, state: "failed" as const, code: "exit-nonzero",
          relaunch: { args: ["run", "claude"], env: [], cwd: runs[0]!.cwd },
        };
        const out = new FakeOut();
        out.columns = 180;
        const snapshot = buildRightPanelSnapshot({
          groups: [{
            title, members: ["orchard"], sessions: [live], pinned: [
              next!, failed, { ...failed, convId: "worker", role: "builder", label: "Failed worker" },
              { ...failed, convId: "older", label: "Older lead" },
            ],
          }], decisions: [],
        });
        const panel = new RightPanelController({
          stdout: out, snapshot, width: 68, side: "left", consultationMode: true,
          clickActivates: true, isStatusBarActive: () => false,
        });
        panel.setOpen(true, { focus: true });
        panel.paint();
        const screen = [...paintedRows(out).values()].join("\n");
        expect(screen).not.toContain("Failed worker");
        expect(screen).toContain("▸ 1 conversation arrêtée");
        expect(screen).toContain("Older lead");
        return { out, panel, screen };
      };
      const { out, panel, screen } = show();
      expect(screen).not.toContain("Former lead");
      const fold = rowOf(out, "▸ 1 ancienne conversation");
      expect(panel.handleInput(click(25, fold), INPUT).actions).toEqual([]);
      panel.paint();
      expect(rowOf(out, "Former lead")).toBeGreaterThan(fold);
      const stoppedFold = rowOf(out, "▸ 1 conversation arrêtée");
      expect(panel.handleInput(click(25, stoppedFold), INPUT).actions).toEqual([]);
      panel.paint();
      expect(rowOf(out, "Failed worker")).toBeGreaterThan(stoppedFold);
      expect(show([]).screen).toContain("Former lead");
      expect(show(receipts, runs, "Elsewhere").screen).toContain("Former lead");
      for (const index of [0, 1]) for (const change of [{ id: "other" }, { cwd: "/other" }]) {
        expect(show(receipts, runs.map((r, i) => i === index ? { ...r, ...change } : r)).screen).toContain("Former lead");
      }
      const liveByConvId = new Map(options.liveByConvId);
      liveByConvId.set("former", { ...live, id: "h2a-former", convId: "former" });
      const both = resolvePinnedRowsForGroup({ ...options, liveByConvId, paneReceipts: receipts });
      expect(both.pinned[1]).not.toHaveProperty("previousConvId");
      const journal = join(dir, "policy-journal.jsonl");
      const committed = readFileSync(journal, "utf8");
      writeFileSync(journal, committed.replace("ws:example", "ws:elsewhere"));
      expect(() => readPaneReceipts(configPath)).toThrow(/invalid pane receipt/);
      writeFileSync(journal, committed.split("\n")[0] + "\n");
      expect(show(readPaneReceipts(configPath)).screen).toContain("Former lead");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  it.each([
    { seat: { conductor: "muse:meadow:harvest", sessionId: "native-muse", stale: false }, heading: "orchard · Muse lead" },
    { seat: { conductor: "muse:meadow:harvest", sessionId: "native-muse", stale: true }, heading: "orchard · Muse lead" },
    { seat: { conductor: "muse:meadow:harvest", reason: "terminal-keeper-unverified", stale: false }, heading: "orchard · terminal inconnu · muse:meadow:harvest" },
    { seat: { conductor: null, stale: false }, heading: "orchard · conducteur inconnu" },
    { seat: undefined, heading: "orchard · Pinned lead" },
  ])("shows $heading on the repo line (case %#)", ({ seat, heading }) => {
    const out = new FakeOut();
    out.columns = 180;
    const snapshot = buildRightPanelSnapshot({
      groups: [{
        title: "Garden", members: ["orchard"],
        ...(seat ? { conductorSeats: [{ workspace: "orchard", ...seat }] } : {}),
        pinned: [{ convId: "pin", label: "Pinned lead", project: "orchard", role: "conductor" }],
        sessions: [
          { id: "native-muse", label: "Muse lead", status: "running", project: "orchard", tool: "muse" },
          ...(seat ? [{
            id: "control", label: "Other live control", status: "running" as const, role: "control", project: "orchard",
          }] : []),
          { id: "stopped-worker", label: "Stopped lane", status: "paused", project: "orchard", stoppedByOwner: true },
        ],
      }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", consultationMode: true,
      clickActivates: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const rows = paintedRows(out);
    const head = rowOf(out, heading);
    if (seat) {
      const control = rowOf(out, "Other live control");
      expect(control).toBeGreaterThan(head);
      if (seat.sessionId) expect(rows.get(control)).toContain("conflit de conduite");
      else expect(rows.get(control)).not.toContain("conflit de conduite");
      expect(rows.get(control)).not.toContain("ancienne conversation");
    }
    if (seat?.stale) expect(rows.get(head)).toContain("dernier état connu");
    if (seat?.sessionId) {
      // The footer below the tree also names the selected conversation.
      const footer = rowOf(out, "[Décisions]");
      expect([...rows].filter(([y, row]) => y < footer && row.includes("Muse lead"))).toHaveLength(1);
      expect(panel.handleInput(click(25, head), INPUT).actions).toContainEqual(
        expect.objectContaining({ type: "activate-session", sessionId: "native-muse" }),
      );
      const before = out.chunks.length;
      panel.handleInput(click(3, head), INPUT);
      panel.paint();
      expect(rowOf(out, heading, before)).toBe(head);
      expect([...paintedRows(out, before).values()].some((row) => row.includes("Other live control"))).toBe(false);
    } else if (seat) {
      const pin = rowOf(out, "Pinned lead");
      expect(pin).toBe(head + 1);
      expect(rows.get(pin)).not.toMatch(/conflit de conduite|ancienne conversation/);
      expect(panel.handleInput(click(25, pin), INPUT).actions).toContainEqual(
        expect.objectContaining({ type: "activate-pinned-session", convId: "pin" }),
      );
      expect(panel.handleInput(click(25, head), INPUT).actions).toEqual([
        expect.objectContaining({ type: "select-workspace", workspace: "orchard" }),
      ]);
      expect(rows.get(head)).not.toContain("Pinned lead");
      const before = out.chunks.length;
      expect(panel.handleInput(click(3, head), INPUT).actions).toContainEqual(
        expect.objectContaining({ type: "toggle-workspace", expanded: false }),
      );
      panel.paint();
      expect(rowOf(out, "Pinned lead", before)).toBe(head + 1);
    }
  });

  it.each(["agent:meadow:unbound", null])("keeps the only live conductor when the seat is %s", (conductor) => {
    const out = new FakeOut();
    out.columns = 180;
    const snapshot = buildRightPanelSnapshot({
      groups: [{
        title: "Garden", members: ["orchard"],
        conductorSeats: [{ project: "orchard", workspace: "orchard", conductor, stale: false }],
        pinned: [{ convId: "pin", label: "Pinned lead", role: "conductor", project: "orchard", sessionId: "live" }],
        sessions: [{ id: "live", label: "Live lead", role: "conductor", project: "orchard", status: "running" }],
      }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", consultationMode: true,
      clickActivates: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const head = rowOf(out, conductor ? "orchard · terminal inconnu" : "orchard · conducteur inconnu");
    const pin = rowOf(out, "Pinned lead");
    expect(pin).toBe(head + 1);
    expect(paintedRows(out).get(pin)).not.toMatch(/conflit de conduite|ancienne conversation/);
    expect(panel.handleInput(click(25, pin), INPUT).actions).toContainEqual(
      expect.objectContaining({ type: "activate-pinned-session", convId: "pin", sessionId: "live" }),
    );
  });

  it.each([
    { name: "stopped conductor pin", project: "radar", alias: join(tmpdir(), "panel-fixture", "src/radar/.claude/worktrees/x") },
    { name: "scoped worker lane", project: "h2a", alias: "h2a/tmp/worktrees/y" },
    { name: "same-name member directory", project: "radar", alias: "radar/radar" },
  ])("draws one repository head for a $name", ({ name, project, alias }) => {
    const out = new FakeOut();
    out.columns = 180;
    const seat = { project, workspace: project, conductor: null, stale: false, projectAliases: [alias] };
    const snapshot = buildRightPanelSnapshot({
      groups: [{
        title: "Portfolio", members: name === "same-name member directory" ? [project, alias] : [project],
        conductorSeats: [seat],
        pinned: name === "stopped conductor pin" ? [{
          convId: "old", label: "Stopped lead", role: "conductor", stoppedByOwner: true, project: alias, workspace: project,
        }] : [],
        sessions: name === "scoped worker lane" ? [{
          id: "worker", label: "Worker lane", project: alias, scope: `${alias}/task`, status: "running",
        }] : [],
      }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", consultationMode: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const head = rowOf(out, `${project} · conducteur inconnu`);
    const footer = rowOf(out, "[Décisions]");
    const tree = [...paintedRows(out)].filter(([row]) => row < footer);
    if (name === "stopped conductor pin") {
      expect(rowOf(out, "Stopped lead")).toBe(head + 1);
      expect(tree.some(([, line]) => line.includes("radar · Stopped lead"))).toBe(false);
    } else if (name === "scoped worker lane") {
      expect(rowOf(out, "Worker lane")).toBe(head + 1);
      const before = out.chunks.length;
      expect(panel.handleInput(click(3, head), INPUT).actions).toContainEqual(
        expect.objectContaining({ type: "toggle-workspace", workspace: project, expanded: false }),
      );
      panel.paint();
      expect([...paintedRows(out, before).values()].some(line => line.includes("Worker lane"))).toBe(false);
    } else {
      expect(tree.filter(([, line]) => /\bradar(?: · conducteur inconnu)?\s*$/.test(line)))
        .toEqual([[head, paintedRows(out).get(head)]]);
    }
  });

  it.each([false, true])("keeps a placed pin in its project when its cwd drifts (holds the other seat: %s)", (holdsSeat) => {
    const out = new FakeOut();
    out.columns = 180;
    const snapshot = buildRightPanelSnapshot({
      groups: [{
        title: "Portfolio", members: ["orchard", "garden"],
        conductorSeats: [
          { project: "orchard", workspace: "orchard", conductor: null, stale: false },
          {
            project: "garden", workspace: "garden", stale: false, cwdSessionIds: ["drifted"],
            ...(holdsSeat ? { conductor: "agent:meadow:garden", sessionId: "drifted" } : { conductor: null }),
          },
        ],
        pinned: [{ convId: "pin", label: "Placed pin", project: "orchard", sessionId: "drifted" }],
        sessions: [{
          id: "drifted", label: "Live lane", project: "garden", workspace: "garden", scope: "garden/lane", status: "running",
        }],
      }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", consultationMode: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    expect(rowOf(out, "Placed pin")).toBe(rowOf(out, "orchard · conducteur inconnu") + 1);
    expect(rowOf(out, "Placed pin")).toBeLessThan(rowOf(out, holdsSeat ? "garden · Live lane" : "garden · conducteur inconnu"));
  });

  it("keeps the elected conductor pin under an unknown seat and folds other stopped pins", () => {
    const out = new FakeOut();
    out.columns = 180;
    const snapshot = buildRightPanelSnapshot({
      groups: [{
        title: "Portfolio", members: ["orchard"], managerConvId: "old",
        conductorSeats: [{ project: "orchard", workspace: "orchard", conductor: null, stale: false }],
        workspaceAssignments: [{ targetWorkspaceId: "orchard", agentRef: "lead", assignmentRef: "lead" }],
        pinned: [
          { convId: "old", label: "Older lead", role: "conductor", project: "orchard" },
          { convId: "lead", label: "Assigned lead", role: "conductor", project: "orchard" },
        ],
        sessions: [],
      }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", consultationMode: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    expect(rowOf(out, "Assigned lead")).toBe(rowOf(out, "orchard · conducteur inconnu") + 1);
    expect([...paintedRows(out).values()].join("\n")).not.toContain("Older lead");
    const fold = rowOf(out, "▸ 1 conversation arrêtée");
    panel.handleInput(click(25, fold), INPUT);
    panel.paint();
    expect(rowOf(out, "Older lead")).toBe(fold + 1);
  });

  it("draws and activates both repository holders when their display names collide", () => {
    const out = new FakeOut();
    out.columns = 180;
    const snapshot = buildRightPanelSnapshot({
      groups: [{
        title: "Garden", members: ["a", "a/a"],
        conductorSeats: [
          { project: "a", workspace: "a", conductor: "agent:meadow:parent", sessionId: "parent", stale: false },
          { project: "a/a", workspace: "a", conductor: "agent:meadow:nested", sessionId: "nested", stale: false },
        ],
        sessions: [
          { id: "parent", label: "Parent lead", project: "a", status: "running" },
          { id: "nested", label: "Nested lead", project: "a/a", status: "running" },
        ],
      }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", clickActivates: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    for (const [title, sessionId] of [["a · Parent lead", "parent"], ["a/a · Nested lead", "nested"]] as const) {
      const head = rowOf(out, title);
      expect(panel.handleInput(click(25, head), INPUT).actions).toContainEqual(
        expect.objectContaining({ type: "activate-session", sessionId }),
      );
    }
  });

  it("retains an ordinary holder in an open portfolio when its seat is in a closed portfolio", () => {
    const out = new FakeOut();
    out.columns = 180;
    const holder = { id: "holder", label: "Reachable lead", project: "orchard", status: "running" } as const;
    const snapshot = buildRightPanelSnapshot({
      groups: [
        {
          title: "Closed garden", members: ["orchard"], open: false, sessions: [holder],
          conductorSeats: [{
            project: "orchard", workspace: "orchard", conductor: "agent:meadow:lead", sessionId: holder.id, stale: false,
          }],
        },
        { title: "Open garden", members: ["orchard"], open: true, sessions: [holder] },
      ],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", clickActivates: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const row = rowOf(out, "Reachable lead");
    expect(row).toBeGreaterThan(rowOf(out, "Open garden"));
    expect(panel.handleInput(click(25, row), INPUT).actions).toContainEqual(
      expect.objectContaining({ type: "activate-session", sessionId: holder.id }),
    );
  });

  it.each([false, true])("keeps one workspace owner and distinguishes the other conversations (conflict: %s)", (conflict) => {
    const out = new FakeOut();
    out.columns = 180;
    const snapshot = buildRightPanelSnapshot({
      groups: [{
        title: "Example project", members: ["orchard"],
        pinned: [{
          convId: "retired-lead", label: "Previous lead", project: "orchard", role: "conductor",
          relaunch: { args: ["run", "claude"], env: [], cwd: "/src/orchard" },
        }],
        sessions: [
          ...(conflict ? [{
            id: "competing-lead", label: "Competing lead", project: "orchard",
            role: "conductor", status: "running" as const,
          }] : []),
          { id: "active-lead", label: "Current lead", project: "orchard", role: "conductor", status: "idle" },
          { id: "feature-lane", label: "Feature lane", project: "orchard", scope: "orchard/feature/lane", status: "idle" },
          { id: "feature-lead", label: "Feature lead", project: "orchard", workspace: "orchard/feature", role: "conductor", status: "idle" },
          { id: "root-lane", label: "Root lane", project: "orchard", scope: "orchard/other", status: "idle" },
        ],
        workspaceAssignments: [{
          targetWorkspaceId: "orchard", agentRef: "active-lead", assignmentRef: "example-lead",
        }],
      }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 68, side: "left", consultationMode: true,
      clickActivates: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const fold = rowOf(out, "▸ 1 conversation arrêtée");
    expect([...paintedRows(out).values()].join("\n")).not.toContain("Previous lead");
    expect(panel.handleInput(click(25, fold), INPUT).actions).toEqual([]);
    panel.paint();
    const rows = paintedRows(out);
    const owner = rowOf(out, "orchard · Current lead");
    const previous = rowOf(out, "Previous lead");
    const rootLane = rowOf(out, "Root lane");
    const featureOwner = rowOf(out, "orchard/feature · Feature lead");
    expect([...rows.values()].filter((row) => row.includes("orchard · "))).toEqual([rows.get(owner)]);
    expect(previous).toBeGreaterThan(owner);
    expect(previous).toBeGreaterThan(fold);
    expect(rows.get(previous)).toContain("ancienne conversation");
    expect(rootLane).toBeGreaterThan(owner);
    expect(featureOwner).toBeGreaterThan(rootLane);
    expect(rowOf(out, "Feature lane")).toBe(featureOwner + 1);
    expect(rows.get(owner)?.includes("conflit de conduite")).toBe(conflict);
    if (conflict) {
      const competing = rowOf(out, "Competing lead");
      expect(competing).toBeGreaterThan(owner);
      expect(rows.get(competing)).toContain("conflit de conduite");
    }
    expect(panel.handleInput(click(25, previous), INPUT).actions).toContainEqual(
      expect.objectContaining({ type: "activate-pinned-session", convId: "retired-lead" }),
    );
  });

  it("should put the explicit workspace assignee on the repo row in either pin order", () => {
    const control = { convId: "fixture-control", label: "post control", project: "orchard", role: "CONTROL" };
    const conductor = { convId: "fixture-conductor", label: "project lead", project: "orchard", role: "CONDUCTOR" };
    for (const pinned of [[control, conductor], [conductor, control], [control]]) {
      const out = new FakeOut();
      const snapshot = buildRightPanelSnapshot({
        groups: [{
          title: "Example project", members: ["orchard"], pinned,
          sessions: pinned.includes(conductor) ? [] : [{ ...conductor, id: "s-lead", status: "running" }],
          workspaceAssignments: [{
            targetWorkspaceId: "orchard", agentRef: conductor.convId, assignmentRef: "example-lead",
          }],
        }],
        decisions: [],
      });
      const panel = new RightPanelController({
        stdout: out, snapshot, width: 46, side: "left", consultationMode: true,
        isStatusBarActive: () => false,
      });
      panel.setOpen(true, { focus: true });
      panel.paint();
      const repo = rowOf(out, "orchard · project lead");
      expect(rowOf(out, "post control")).toBe(repo + 1);
    }
  });

  it.each([
    ["CONDUCTOR", "conductor", "lead", "lead"],
    ["CONDUCTOR", "archi", "lead", "lead · archi"],
    ["CONDUCTOR", "builder-generique", "lead", "lead · builder"],
    ["CONDUCTOR", "swarm", "lead", "lead · swarm"],
    ["CONDUCTOR", "swarm", "swarm", "swarm"],
    ["CONDUCTOR", "assistant-activite", "lead", "lead · assistant"],
    ["CONTROL", "controle-poste", "lead", "lead · contrôle poste"],
    ["CONTROL", undefined, "lead", "lead"],
  ])("should use the repo row for a %s with profile %s and name %s", (role, profile, label, title) => {
    const out = new FakeOut();
    const snapshot = buildRightPanelSnapshot({
      currentSessionId: "fixture-lead",
      groups: [{
        title: "Example activity",
        members: ["orchard"],
        sessions: [{
          id: "fixture-lead", label, project: "orchard",
          role, profile, status: "running", tool: "codex",
        }],
      }],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 46, side: "left",
      env: { TERM: "xterm-256color" }, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const repoRow = paintedRows(out).get(rowOf(out, `orchard · ${label}`))!.trim();
    expect(repoRow).toMatch(new RegExp(`^orchard · ${title} +🌀▶$`, "u"));
    // PR 622: the sign keeps two cells of its own, so the mark sits two cells
    // further from it than the mark's own advance (one cell for the space).
    const markColumns = out.text().match(/\x1b\[(\d+)G🌀\x1b\[(\d+)G/u);
    expect(Number(markColumns?.[2]) - Number(markColumns?.[1])).toBe(4);
  });

  it("should nest a project conductor below the activity assistant and fold both with the parent", () => {
    const out = new FakeOut();
    const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const snapshot = buildRightPanelSnapshot({
      currentSessionId: "fixture-assistant",
      groups: [
        {
          title: "Example project", order: 0, parentGroupId: id, isConfiguredGroup: true,
          sessions: [{
            id: "fixture-conductor", label: "project lead", project: "orchard",
            role: "conductor", status: "idle",
          }],
        },
        {
          title: "Example activity", order: 1, groupId: id, isConfiguredGroup: true,
          sessions: [{
            id: "fixture-assistant", label: "activity lead", project: "garden",
            role: "conductor", profile: "assistant-activite", status: "running",
          }],
        },
      ],
      decisions: [],
    });
    const panel = new RightPanelController({
      stdout: out, snapshot, width: 46, side: "left", consultationMode: true,
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const rows = paintedRows(out);
    const parent = rowOf(out, "▾ Example activity");
    const assistant = rowOf(out, "garden · activity lead · assistant");
    const child = rowOf(out, "▾ Example project");
    const conductor = rowOf(out, "orchard · project lead");
    expect([assistant, child, conductor]).toEqual([parent + 1, parent + 2, parent + 3]);
    expect(rows.get(child)).toMatch(/^ {2}▾ Example project/u);
    expect(rows.get(conductor)).toMatch(/^ {6}orchard · project lead/u);

    const beforeFold = out.chunks.length;
    expect(panel.handleInput(click(10, parent), INPUT).actions).toContainEqual({
      type: "toggle-portfolio", tab: "Example activity", open: false,
    });
    const folded = [...paintedRows(out, beforeFold).values()].join("\n");
    expect(folded).toContain("▸ Example activity");
    expect(folded).not.toContain("Example project");
    expect(folded).not.toContain("project lead");
  });
});

describe("L2 — collapsed sub-agents under conductors", () => {
  it("shows conductor sub-agents collapsed with count on the conductor row and activates only when an expanded child is clicked", () => {
    const out = new FakeOut();
    out.columns = 180;
    out.rows = 30;
    const snap = buildRightPanelSnapshot({
      currentSessionId: "h2a-swarm",
      groups: [
        {
          title: "portfolio 1",
          sessions: [
            {
              id: "h2a-swarm",
              label: "swarm",
              role: "conductor",
              status: "running",
              delegatedNames: ["worker-1", "researcher"],
              delegatedChildren: [
                {
                  id: "job-1",
                  label: "worker-1",
                  tool: "claude",
                  state: "running",
                  origin: "cli:h2a-delegate",
                  sessionId: "h2a-worker-1",
                },
                {
                  id: "sub-2",
                  label: "researcher",
                  tool: "claude",
                  state: "running",
                  origin: "h2a-subagent",
                },
              ],
            },
          ],
        },
      ],
      decisions: [],
      degraded: false,
    });

    const panel = new RightPanelController({
      stdout: out,
      snapshot: snap,
      width: 48,
      side: "right",
      clickActivates: true,
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const collapsedLines = [...paintedRows(out, 0).values()].map((l) => l.trimEnd());
    expect(collapsedLines.some((l) => l.includes("▸ swarm (2)"))).toBe(true);
    expect(collapsedLines.some((l) => l.includes("worker-1"))).toBe(false);
    expect(collapsedLines.some((l) => l.includes("researcher"))).toBe(false);

    // Click fold icon (`▸`) on conductor row -> expands child list without activating any child terminal.
    const expandMark = out.chunks.length;
    const swarmRow = rowOf(out, "▸ swarm (2)");
    // indent = "  " (no workspace parent), after the separator column (inc5-4 B).
    const foldX = panel.geometry().panelStartCol + 1 + 2;
    const expandRes = panel.handleInput(click(foldX, swarmRow), INPUT);
    expect(expandRes.actions).toEqual([
      { type: "toggle-delegated-expander", sessionId: "h2a-swarm", expanded: true },
    ]);
    panel.paint();
    const expandedLines = [...paintedRows(out, expandMark).values()].map((l) => l.trimEnd());
    expect(expandedLines.some((l) => l.includes("▾ swarm (2)"))).toBe(true);
    expect(expandedLines.some((l) => l.includes("worker-1"))).toBe(true);
    expect(expandedLines.some((l) => l.includes("researcher"))).toBe(true);

    // Explicit click on child emits activate-delegated-child.
    const clickChild = panel.handleInput(click(150, rowOf(out, "worker-1")), INPUT);
    expect(clickChild.actions).toEqual([
      {
        type: "activate-delegated-child",
        parentSessionId: "h2a-swarm",
        childId: "job-1",
        sessionId: "h2a-worker-1",
      },
    ]);
  });

  it("keeps closed children behind one counter row that lists and hides them", () => {
    const out = new FakeOut();
    out.columns = 180;
    const child = (id: string, label: string, extra: object = {}) =>
      ({ id, label, tool: "claude", state: "done", origin: "claude-subagent", ...extra }) as const;
    const snap = buildRightPanelSnapshot({
      currentSessionId: "h2a-swarm",
      groups: [{
        title: "portfolio 1",
        sessions: [{
          id: "h2a-swarm", label: "swarm", role: "conductor", status: "running",
          delegatedChildren: [
            child("sub-live", "sub · Map the orchard · Explore"),
            child("fold", "▸ 2 closed · latest 12 d", { fold: true }),
            child("sub-old-a", "sub · Prune the hedge · Plan", { folded: true }),
            child("sub-old-b", "sub · Count the apples · Explore", { folded: true }),
          ],
        }],
      }],
      decisions: [],
      degraded: false,
    });
    const panel = new RightPanelController({
      stdout: out, snapshot: snap, width: 48, side: "right", clickActivates: true, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const screen = (): string[] => {
      panel.paint();
      return [...paintedRows(out).values()];
    };
    panel.handleInput(click(panel.geometry().panelStartCol + 1 + 2, rowOf(out, "▸ swarm (1)")), INPUT);
    expect(screen().some((line) => line.includes("Prune the hedge"))).toBe(false);
    const opened = panel.handleInput(click(150, rowOf(out, "▸ 2 closed · latest 12 d")), INPUT);
    expect(opened.actions).toEqual([]);
    expect(screen().filter((line) => /▾ 2 closed|Prune the hedge|Count the apples/.test(line))).toHaveLength(3);
    panel.handleInput(click(150, rowOf(out, "▾ 2 closed · latest 12 d")), INPUT);
    expect(screen().some((line) => line.includes("Prune the hedge"))).toBe(false);
  });
});

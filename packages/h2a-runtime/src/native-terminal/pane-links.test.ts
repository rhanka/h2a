/**
 * Pane link fix — owner report of 2 December 2026: links printed in a session
 * cannot be clicked in pane mode. The station keeps the outer mouse, the
 * right panel breaks the terminal's soft wraps, and the pane repainted rows
 * without their OSC 8 hyperlinks. A Ctrl+click on a URL or an OSC 8 link now
 * opens it (validated, fixed argv), a drag still copies, nothing reaches the
 * session, and repainted rows keep their hyperlinks.
 *
 * Synthetic data only (example.com / example.org URLs); never the live
 * workstation.
 */
import { describe, expect, it } from "vitest";
import xtermMod from "@xterm/headless";

import { condenseCatchUp } from "./catch-up-screen.js";
import { linkOpenerCommand, openLinkTarget, validateLinkTarget, type LinkSpawn } from "./link-opener.js";
import { createNativeStatusBar } from "./op.js";
import { RightPanelController, buildRightPanelSnapshot } from "./right-panel.js";
import {
  HistoryRender,
  ScreenShadow,
  composeScreenPaint,
  plainRow,
} from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";
import { findUrls, linkAt, linkLookupOf, plainUrlAt, wrappedUrlSpans } from "@sentropic/cluster-mesh/workstation/terminal";
import { renderSessionRows } from "./session-selection.js";
import { createSessionView } from "./session-view.js";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;
type Xterm = InstanceType<typeof XtermTerminal>;

const LONG_URL = "https://example.org/a/very/long/path/that/wraps?q=1&r=two#frag";
const OSC8 = (uri: string, text: string, id = ""): string =>
  `\x1b]8;${id ? `id=${id}` : ""};${uri}\x1b\\${text}\x1b]8;;\x1b\\`;

async function term(cols: number, rows: number, data: string, scrollback = 0): Promise<Xterm> {
  const t = new XtermTerminal({ cols, rows, scrollback, allowProposedApi: true });
  await new Promise<void>((resolve) => t.write(data, resolve));
  return t;
}

/** URI of the OSC 8 link of cell (y, x) of the active buffer, as a terminal sees it. */
function cellLink(t: Xterm, y: number, x: number): string | undefined {
  const buf = t.buffer.active;
  const cell = buf.getLine(buf.baseY + y)?.getCell(x) as unknown as {
    hasExtendedAttrs(): number;
    extended: { urlId: number };
  };
  if (!cell || !cell.hasExtendedAttrs() || cell.extended.urlId === 0) return undefined;
  return linkLookupOf(t)?.(cell.extended.urlId)?.uri;
}

describe("link detection on the session screen", () => {
  it("finds plain URLs, trims prose punctuation and stops at frames", () => {
    expect(findUrls("voir https://example.com/x. et (https://example.com/a_(b)) fin").map((m) => m.url)).toEqual([
      "https://example.com/x",
      "https://example.com/a_(b)",
    ]);
    expect(findUrls("│ http://example.com/p│ x").map((m) => m.url)).toEqual(["http://example.com/p"]);
    expect(findUrls("file:///home/demo/rapport.md, ftp://example.com, https://").map((m) => m.url)).toEqual([
      "file:///home/demo/rapport.md",
    ]);
  });

  it("joins the wrapped rows of a URL, wherever the click lands on it", async () => {
    // 24 columns: the URL is cut over three rows.
    const t = await term(24, 6, `lien: ${LONG_URL} ok`);
    const buf = t.buffer.active;
    expect(buf.getLine(1)!.isWrapped).toBe(true);
    expect(plainUrlAt(buf, 0, 10, 24)).toBe(LONG_URL);
    expect(plainUrlAt(buf, 1, 0, 24)).toBe(LONG_URL);
    expect(plainUrlAt(buf, 2, 3, 24)).toBe(LONG_URL);
    // "lien:" and " ok" are not the URL.
    expect(plainUrlAt(buf, 0, 1, 24)).toBeUndefined();
    const spans = wrappedUrlSpans(buf, 0, 5, 24);
    expect(spans.map((s) => [s.row, s.from, s.to])).toEqual([
      [0, 6, 23],
      [1, 0, 23],
      [2, 0, LONG_URL.length - 18 - 24 - 1],
    ]);
  });

  it("gives the OSC 8 target first, whatever the text shows", async () => {
    const t = await term(40, 4, `PR ${OSC8("https://example.com/pull/42", "#42", "pr42")} https://example.org/b`);
    const buf = t.buffer.active;
    const lookup = linkLookupOf(t);
    expect(linkAt(buf, 0, 4, 40, lookup)).toBe("https://example.com/pull/42");
    expect(linkAt(buf, 0, 10, 40, lookup)).toBe("https://example.org/b");
    expect(linkAt(buf, 0, 1, 40, lookup)).toBeUndefined();
  });

  it("refuses partial URLs from logical lines longer than 64 rows", async () => {
    const cols = 32;
    const prefix = "file:///" + "a".repeat(65 * cols - "file:///".length - "/rapport/ann".length);
    const url = prefix + "/rapport/annexe";
    const t = await term(cols, 75, url + "\r\n" + LONG_URL);
    const buf = t.buffer.active;
    for (const row of [0, 32, 64, 65]) {
      expect(plainUrlAt(buf, row, 0, cols)).toBeUndefined();
    }
    const spans = wrappedUrlSpans(buf, 0, 74, cols);
    expect(spans.map(({ row, url }) => [row, url])).toEqual([[66, LONG_URL], [67, LONG_URL]]);
  });
});

describe("OSC 8 survives the pane repaints", () => {
  const SESSION = `avant\r\nPR ${OSC8("https://example.com/pull/42", "#42", "pr42")} et ${OSC8(
    "file:///srv/demo/notes.md",
    "notes",
  )}\r\nprompt> `;

  it("keeps hyperlinks in the screen frame of the pane display", async () => {
    const shadow = new ScreenShadow(await loadHeadlessTerminal(), 40, 6);
    shadow.feed(1, SESSION);
    const frame = await shadow.snapshot();
    shadow.dispose();
    expect(plainRow(frame.normal[1]!)).toBe("PR #42 et notes");
    const outer = await term(40, 6, composeScreenPaint(frame));
    expect(cellLink(outer, 1, 3)).toBe("https://example.com/pull/42");
    expect(cellLink(outer, 1, 5)).toBe("https://example.com/pull/42");
    expect(cellLink(outer, 1, 10)).toBe("file:///srv/demo/notes.md");
    expect(cellLink(outer, 1, 7)).toBeUndefined();
    // The link is closed at the end of its row: the cursor row has none.
    expect(cellLink(outer, 2, 0)).toBeUndefined();
  });

  it("keeps hyperlinks in a condensed catch-up and in history pages", async () => {
    let raw = "";
    for (let i = 0; i < 30; i += 1) raw += `ligne ${i}\r\n`;
    raw += SESSION;
    const condensed = (await condenseCatchUp(raw, 40, 6))!;
    const outer = await term(40, 6, condensed.data, 100);
    const rows = Array.from({ length: 6 }, (_, y) => outer.buffer.active.getLine(outer.buffer.active.baseY + y)!.translateToString(true));
    const y = rows.findIndex((row) => row.startsWith("PR #42"));
    expect(y).toBeGreaterThanOrEqual(0);
    expect(cellLink(outer, y, 4)).toBe("https://example.com/pull/42");

    const history = new HistoryRender(await loadHeadlessTerminal(), 40, 3);
    await history.feed(`${SESSION}\r\n1\r\n2\r\n3\r\n4\r\n`, 1);
    const page = history.page(undefined, 10);
    history.dispose();
    const line = page.lines.find((l) => plainRow(l).startsWith("PR #42"))!;
    expect(line).toContain("\x1b]8;id=pr42;https://example.com/pull/42\x1b\\");
    expect(line).toContain("\x1b]8;;\x1b\\");
  });

  it("keeps hyperlinks when a selection highlight repaints a row", async () => {
    const t = await term(40, 4, SESSION);
    const frame = renderSessionRows(t, { startRow: 1, startCol: 1, cols: 40, rows: 4 }, {
      fromRow: 1,
      toRow: 1,
      selection: { anchor: { row: 1, col: 0 }, head: { row: 1, col: 4 } },
    });
    const outer = await term(40, 4, frame);
    expect(cellLink(outer, 1, 4)).toBe("https://example.com/pull/42");
    expect(cellLink(outer, 1, 10)).toBe("file:///srv/demo/notes.md");
  });

  it("keeps a soft-wrapped line whole through the screen frame and the catch-up", async () => {
    const data = `avant\r\nlien: ${LONG_URL} ok\r\nprompt> `;
    const shadow = new ScreenShadow(await loadHeadlessTerminal(), 24, 8);
    shadow.feed(1, data);
    const frame = await shadow.snapshot();
    shadow.dispose();
    expect(frame.normalWrapped?.slice(0, 5)).toEqual([false, false, true, true, false]);
    const painted = await term(24, 8, `\x1b[2J${composeScreenPaint(frame)}`);
    expect(painted.buffer.active.getLine(2)!.isWrapped).toBe(true);
    expect(plainUrlAt(painted.buffer.active, 3, 2, 24)).toBe(LONG_URL);
    let raw = "";
    for (let i = 0; i < 30; i += 1) raw += `ligne ${i}\r\n`;
    const condensed = (await condenseCatchUp(raw + data, 24, 8))!;
    const caught = await term(24, 8, condensed.data, 100);
    const b = caught.buffer.active;
    const y = Array.from({ length: 8 }, (_, i) => b.getLine(b.baseY + i)!.translateToString(true)).findIndex((r) => r.startsWith("lien: "));
    expect(b.getLine(b.baseY + y + 1)!.isWrapped).toBe(true);
    expect(plainUrlAt(b, b.baseY + y + 2, 1, 24)).toBe(LONG_URL);
    expect(b.getLine(b.baseY + y + 3)!.translateToString(true).trimEnd()).toBe("prompt>");
  });

  it("refuses to write back a URI carrying controls", async () => {
    const t = await term(20, 2, "x");
    // A link service entry with an ESC inside cannot come from the parser,
    // but the writer never trusts it.
    const frame = renderSessionRows(t, { startRow: 1, startCol: 1, cols: 20, rows: 2 }, {
      linkSpans: [{ row: 0, from: 0, to: 0, url: "https://example.com/\x1b]52;c;AAAA\x07" }],
    });
    expect(frame).not.toContain("\x1b]52");
  });
});

describe("link opener: validated URL, fixed argv, never a shell", () => {
  it("rejects controls in decoded local file paths before spawning", () => {
    let spawnCalls = 0;
    const spawn: LinkSpawn = () => {
      spawnCalls += 1;
      throw new Error("unexpected opener");
    };
    for (const escaped of ["%00", "%09", "%1F", "%7F", "%C2%85"]) {
      const url = `file:///srv/demo/notes${escaped}.md`;
      expect(validateLinkTarget(url), url).toBeUndefined();
      expect(openLinkTarget(url, { platform: "linux", spawn })).toBe(false);
    }
    expect(spawnCalls).toBe(0);
    expect(validateLinkTarget("file:///srv/demo/notes%20%C3%A9.md")).toBe("file:///srv/demo/notes%20%C3%A9.md");
  });

  it("accepts http, https and local file URLs only", () => {
    expect(validateLinkTarget("https://example.com/a?b=1&c=2")).toBe("https://example.com/a?b=1&c=2");
    expect(validateLinkTarget("http://example.com")).toBe("http://example.com/");
    expect(validateLinkTarget("file:///srv/demo/notes.md")).toBe("file:///srv/demo/notes.md");
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,x",
      "ssh://example.com",
      "vscode://file/x",
      "https://user:pw@example.com/",
      "file://remote.example.com/share/x",
      "https://example.com/a b",
      "https://example.com/\x07",
      "-oProxyCommand=x",
      `https://example.com/${"a".repeat(9_000)}`,
      "",
    ]) {
      expect(validateLinkTarget(bad), bad).toBeUndefined();
    }
  });

  it("spawns the opener with exactly [url], detached, without a shell", () => {
    const calls: Array<{ command: string; args: readonly string[]; shell: unknown; detached: unknown }> = [];
    const spawn: LinkSpawn = (command, args, options) => {
      calls.push({ command, args: [...args], shell: options.shell, detached: options.detached });
      return { on: () => undefined as never, unref: () => undefined } as unknown as ReturnType<LinkSpawn>;
    };
    expect(openLinkTarget("https://example.com/a?x=1;y=$(id)", { platform: "linux", spawn })).toBe(true);
    expect(calls).toEqual([
      { command: "xdg-open", args: ["https://example.com/a?x=1;y=$(id)"], shell: false, detached: true },
    ]);
    expect(openLinkTarget("javascript:alert(1)", { platform: "linux", spawn })).toBe(false);
    expect(calls).toHaveLength(1);
    expect(linkOpenerCommand("darwin", "https://example.com/")).toEqual({ command: "open", args: ["https://example.com/"] });
  });
});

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
  async settle(): Promise<void> {
    const t = this.term!;
    await new Promise<void>((resolve) => t.write("", resolve));
  }
}

function leftPanel(out: TtyOut, width = 30): RightPanelController {
  const panel = new RightPanelController({
    stdout: out,
    side: "left",
    width,
    resizable: true,
    clickActivates: true,
    snapshot: buildRightPanelSnapshot({
      currentSessionId: "s-alpha",
      groups: [
        {
          title: "Démo",
          open: true,
          sessions: [{ id: "s-alpha", label: "alpha", workspace: "alpha", role: "builder", status: "running" as const }],
        },
      ],
      decisions: [],
    }),
    isStatusBarActive: () => false,
  });
  panel.setOpen(true);
  panel.paint();
  return panel;
}

describe("session zone: Ctrl+click is a link gesture, a drag still selects", () => {
  it("marks a Ctrl press as a link candidate and leaves the plain press a selection", () => {
    const out = new TtyOut(120, 40);
    const panel = leftPanel(out);
    expect(panel.handleInput(SGR(16, 41, 5), NO_CLI).actions).toEqual([
      { type: "session-select", phase: "start", row: 4, col: 10, ctrl: true },
    ]);
    expect(panel.handleInput(SGR(16, 41, 5, true), NO_CLI).actions).toEqual([
      { type: "session-select", phase: "end", row: 4, col: 10 },
    ]);
    expect(panel.handleInput(SGR(0, 41, 5), NO_CLI).actions).toEqual([
      { type: "session-select", phase: "start", row: 4, col: 10 },
    ]);
  });

  it("opens a tracked Ctrl+click on release, cancels drag and forwards the wheel", () => {
    const out = new TtyOut(120, 40);
    const panel = leftPanel(out);
    const cli = {
      cliMouseEnabled: true,
      cliMouseMode: 1002 as const,
      cliMouseEncoding: "sgr" as const,
      sessionLinkAt: (row: number, col: number) => row === 4 && col >= 10 && col < 30,
    };
    const press = panel.handleInput(SGR(16, 41, 5), cli);
    expect(press.actions).toEqual([]);
    expect(press.forwardBytes).toBeUndefined();
    const release = panel.handleInput(SGR(16, 41, 5, true), cli);
    expect(release.actions).toEqual([{ type: "session-link", row: 4, col: 10 }]);
    expect(release.forwardBytes).toBeUndefined();

    // A drag out and back cannot open a link, and its events stay local.
    panel.handleInput(SGR(16, 41, 5), cli);
    for (const x of [42, 41]) {
      const motion = panel.handleInput(SGR(48, x, 5), cli);
      expect(motion.actions).toEqual([]);
      expect(motion.forwardBytes).toBeUndefined();
    }
    const dragEnd = panel.handleInput(SGR(16, 41, 5, true), cli);
    expect(dragEnd.actions).toEqual([]);
    expect(dragEnd.forwardBytes).toBeUndefined();

    // A different release cell also cancels the click without a motion report.
    panel.handleInput(SGR(16, 41, 5), cli);
    expect(panel.handleInput(SGR(16, 42, 5, true), cli).actions).toEqual([]);

    const normalMouse = { ...cli, cliMouseMode: 1000 as const };
    const mark = out.chunks.length;
    panel.handleInput(SGR(16, 41, 5), normalMouse);
    expect(out.since(mark)).toContain("\x1b[?1002h");
    // A wheel event still reaches the child if the release was lost.
    expect(panel.handleInput(SGR(64, 41, 5), normalMouse).forwardBytes?.toString()).toBe(SGR(64, 11, 5));
    expect(out.since(mark)).toContain("\x1b[?1002l\x1b[?1000h");
    // A Ctrl+click away from a link, and a plain click on it, go to the session.
    expect(panel.handleInput(SGR(16, 41, 9), cli).forwardBytes?.toString()).toBe(SGR(16, 11, 9));
    expect(panel.handleInput(SGR(16, 41, 9, true), cli).forwardBytes?.toString()).toBe(SGR(16, 11, 9, true));
    expect(panel.handleInput(SGR(0, 41, 5), cli).forwardBytes?.toString()).toBe(SGR(0, 11, 5));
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

describe("live session beside the panel", () => {
  it("keeps large non-hyperlink OSC sequences in the relay", async () => {
    const { out, view } = await liveView();
    const clipboard = `\x1b]52;c;${"YWFh".repeat(4_000)}`;
    const mark = out.chunks.length;
    view.relayOutput(clipboard);
    view.relayOutput("\x07");
    expect(out.since(mark).includes(clipboard + "\x07")).toBe(true);
  });

  it("validates OSC 8 links and keeps only a bounded id in relay and repaint", async () => {
    const { out, view, childStart } = await liveView();
    const url = "https://example.org/report";
    const local = "file:///srv/demo/notes.md";
    const denied = ["data:text/plain,example", "file://example.org/report", "file:///srv/demo/bad%00.md"];
    const oversizedParam = "x".repeat(10_000);
    const raw = `\x1b]8;id=report:extra=${oversizedParam};${url}\x07a`;
    let mark = out.chunks.length;
    view.relayOutput(raw);
    const canonical = `\x1b]8;id=report;${url}\x1b\\`;
    expect(out.since(mark)).toContain(canonical);
    expect(out.since(mark)).not.toContain("extra=");
    expect(out.since(mark)).not.toContain(oversizedParam);
    mark = out.chunks.length;
    view.relayOutput("b");
    expect(out.since(mark).startsWith(canonical)).toBe(true);
    mark = out.chunks.length;
    view.relayOutput(`\x9d8;id=local;${local}\x9cc`);
    denied.forEach((uri) => view.relayOutput(OSC8(uri, "d", "denied")));
    view.relayOutput(`\x1b]0\x008;;${denied[0]}\x07e`);
    const oversizedId = "y".repeat(65);
    view.relayOutput(OSC8(url, "f", oversizedId));
    view.relayOutput(`\x1b]8;extra=${"z".repeat(20_000)}`);
    view.relayOutput(`;${denied[1]}\x1b`);
    view.relayOutput("\\g");
    const relay = out.since(mark);
    denied.forEach((uri) => expect(relay).not.toContain(uri));
    expect(relay).not.toContain(oversizedId);
    expect(relay).not.toContain("extra=");
    await out.settle();
    expect(out.term!.buffer.active.getLine(0)!.translateToString(true).slice(childStart - 1)).toBe("abcdddefg");
    expect(Array.from({ length: 9 }, (_, x) => cellLink(out.term!, 0, childStart - 1 + x))).toEqual([
      url, url, local, undefined, undefined, undefined, undefined, url, undefined,
    ]);

    const input = denied.map((uri) => OSC8(uri, "d", "denied")).join("") + raw + OSC8(local, "c", "local");
    const t = await term(70, 2, input);
    const frame = renderSessionRows(t, { startRow: 1, startCol: 1, cols: 70, rows: 2 });
    const painted = await term(70, 2, frame);
    expect([0, 1, 2, 3, 4].map((x) => cellLink(painted, 0, x))).toEqual([
      undefined, undefined, undefined, url, local,
    ]);
    expect(frame).toContain(`\x1b]8;id=report;${url}\x1b\\`);

    const standalone = new TtyOut(80, 20);
    const uncontained = createNativeStatusBar("s-alpha", standalone as unknown as NodeJS.WriteStream, () => 0, {
      enabled: false,
    });
    expect(uncontained.transformChildOutput("\x1b")).toBe("");
    expect(uncontained.flushPendingSequence()).toBe("");
    const relayed = uncontained.transformChildOutput(`]8;;${denied[0]}\x07h` + OSC8(local, "i", "local"));
    expect(relayed).not.toContain(denied[0]);
    const terminal = await term(80, 2, relayed);
    expect(cellLink(terminal, 0, 0)).toBeUndefined();
    expect(cellLink(terminal, 0, 1)).toBe(local);

    expect(uncontained.transformChildOutput("\x1b]52;c;YQ==\x1b")).toBe("\x1b]52;c;YQ==");
    expect(uncontained.transformChildOutput(`]8;;${denied[0]}\x07j`)).toBe("\x1b]8;;\x1b\\j");
  });

  it("reads links from the mirror of the live screen, wrapped rows joined", async () => {
    // 70 session columns: the URL (with its 12-column prefix) is cut over two rows.
    const { bar, view } = await liveView();
    const url = `https://example.org/${"segment/".repeat(8)}fin`;
    view.relayOutput(`premier: ${url}\r\n${OSC8("https://example.com/pull/42", "PR #42")}\r\n`);
    expect(bar.linkAt!({ row: 0, col: 12 })).toBe(url);
    expect(bar.linkAt!({ row: 1, col: 3 })).toBe(url);
    expect(bar.linkAt!({ row: 2, col: 1 })).toBe("https://example.com/pull/42");
    expect(bar.linkAt!({ row: 0, col: 2 })).toBeUndefined();
  });

  it("reads a wrapped URL after a screen-first repaint of the session", async () => {
    const { bar, view } = await liveView();
    const url = `https://example.org/${"segment/".repeat(8)}fin`;
    const shadow = new ScreenShadow(await loadHeadlessTerminal(), 70, 20);
    shadow.feed(1, `premier: ${url}\r\nprompt> `);
    const frame = await shadow.snapshot();
    shadow.dispose();
    view.paintFrame(frame);
    expect(bar.linkAt!({ row: 1, col: 3 })).toBe(url);
    expect(bar.linkAt!({ row: 0, col: 12 })).toBe(url);
  });

  it("closes a hyperlink at the end of a chunk and reopens it with the next one", async () => {
    const { out, view, childStart } = await liveView();
    let mark = out.chunks.length;
    view.relayOutput("voir \x1b]8;id=k;https://example.com/k\x1b\\deb");
    expect(out.since(mark).endsWith("\x1b]8;;\x1b\\")).toBe(true);
    // The panel painted between two chunks is never part of the link.
    mark = out.chunks.length;
    view.relayOutput("ut\x1b]8;;\x1b\\ fin");
    expect(out.since(mark).startsWith("\x1b]8;id=k;https://example.com/k\x1b\\")).toBe(true);
    await out.settle();
    for (let x = 5; x < 10; x += 1) expect(cellLink(out.term!, 0, childStart - 1 + x)).toBe("https://example.com/k");
    expect(cellLink(out.term!, 0, childStart - 1 + 11)).toBeUndefined();
    expect(cellLink(out.term!, 0, 2)).toBeUndefined();
  });

  it("links a wrapped plain URL for the terminal once the station allows it", async () => {
    const { out, bar, view, childStart } = await liveView();
    const url = `https://example.org/${"segment/".repeat(8)}fin`;
    view.relayOutput(`premier: ${url}\r\nprompt> `);
    // Without the station's gate, nothing is repainted.
    expect(bar.linkifyWrappedUrls!()).toBe("");
    let allowed = true;
    bar.setLinkifyGate!(() => allowed);
    const frame = bar.linkifyWrappedUrls!();
    expect(frame).toContain(`;${url}\x1b\\`);
    out.write(frame);
    await out.settle();
    // Both rows carry the whole URL; the panel columns and the prompt none.
    expect(cellLink(out.term!, 0, childStart - 1 + 9)).toBe(url);
    expect(cellLink(out.term!, 1, childStart - 1 + 0)).toBe(url);
    expect(cellLink(out.term!, 0, 2)).toBeUndefined();
    expect(cellLink(out.term!, 2, childStart - 1 + 1)).toBeUndefined();
    // The repaint changes no text.
    const text = (y: number) => out.term!.buffer.active.getLine(y)!.translateToString(true).slice(childStart - 1);
    expect(text(0)).toBe(`premier: ${url}`.slice(0, 70));
    expect(text(2).trimEnd()).toBe("prompt>");
    allowed = false;
    expect(bar.linkifyWrappedUrls!()).toBe("");
    bar.setLinkifyGate!(undefined);
  });
});

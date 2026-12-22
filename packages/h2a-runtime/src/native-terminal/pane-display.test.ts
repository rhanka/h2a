/**
 * Pane display (owner choices of 1 December 2026):
 *
 *  2. « Écran seul, passé à la demande » — a click on a session shows its
 *     current screen only, in one paint, with no line scrolling; the last
 *     known image first, never a blank screen; the history only when the
 *     owner scrolls up, page by page, in the pane; an explicit command pours
 *     it into the terminal.
 *  3. « 1 mais après 5 s il s'affiche en direct » — a starting CLI shows a
 *     card (name, elapsed time, last lines), then its current screen at once
 *     when it settles, live after 5 s at the latest, or when the owner asks.
 *
 * Synthetic data only (fake agents, throwaway directories); never the live
 * workstation.
 */
// @ts-ignore Shared JS test isolation helper.
import { createPrivateTestDirectory, setupNativeTestEnvironment } from "../../../h2a/test/helpers/native-isolation.js";
setupNativeTestEnvironment(afterAll);
import { join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";
import xtermMod from "@xterm/headless";

import type { PtyHandle, PtySpawner } from "../pty.js";
import { NativeTerminalHost } from "./host.js";
import {
  HistoryRender,
  ScreenShadow,
  activeRows,
  composeScreenPaint,
  frameFromRetained,
  plainRow,
  splitUnfinishedSequence,
} from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";
import {
  completeCutUrl,
  historyViewportFrame,
  lastTextLines,
  launchCardFrame,
  opensHistoryViewport,
  parseHistoryViewportInput,
} from "./history-viewport.js";

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;
type Xterm = InstanceType<typeof XtermTerminal>;

const write = (term: Xterm, data: string): Promise<void> =>
  new Promise((resolve) => term.write(data, resolve));
const rowText = (term: Xterm, y: number): string =>
  term.buffer.active.getLine(y)?.translateToString(true) ?? "";
const viewport = (term: Xterm): string[] => {
  const b = term.buffer.active;
  return Array.from({ length: term.rows }, (_, y) => rowText(term, b.viewportY + y));
};

/** The fake agent of the acceptance tests: 2000 coloured lines, then a prompt. */
function fakeAgentOutput(tag: string, lines = 2000): string {
  let s = "";
  for (let i = 1; i <= lines; i += 1) {
    s += `\x1b[3${(i % 7) + 1}m${tag}\x1b[0m ligne ${String(i).padStart(4, "0")} — historique du faux agent\r\n`;
  }
  return `${s}${tag} PRÊT> `;
}

/** TUI-style redraws: the same block repainted in place, cursor moves. */
function tuiRedraws(frames: number): string {
  let s = "";
  for (let f = 0; f < frames; f += 1) {
    s += `\x1b[s\x1b[3;1H\x1b[2K\x1b[1;36m◐ réflexion ${f}\x1b[0m\x1b[4;1H\x1b[2Kétape ${f % 13}\x1b[u`;
  }
  return s;
}

async function shadowOf(data: string, cols: number, rows: number, chunk = 4096): Promise<ScreenShadow> {
  const shadow = new ScreenShadow(await loadHeadlessTerminal(), cols, rows);
  let seq = 0;
  for (let at = 0; at < data.length; at += chunk) shadow.feed(++seq, data.slice(at, at + chunk));
  return shadow;
}

describe("subject 2 — the current screen, painted in place", () => {
  it.each([
    { cols: 120, rows: 45 },
    { cols: 200, rows: 50 },
  ])("repaints exactly the screen over another image, 0 line feed, 0 erase, one row content each ($cols×$rows)", async ({ cols, rows }) => {
    const raw = fakeAgentOutput("A") + tuiRedraws(400);
    const shadow = await shadowOf(raw, cols, rows);
    const frame = await shadow.snapshot();
    shadow.dispose();
    const paint = composeScreenPaint(frame);
    expect(paint.split("\n").length - 1).toBe(0);
    expect(paint).not.toContain("\x1b[2J");
    expect(paint).not.toContain("\x1b[3J");
    expect(paint.startsWith("\x1b[?2026h")).toBe(true);
    expect(Buffer.byteLength(paint)).toBeLessThanOrEqual(64 * 1024);

    const reference = new XtermTerminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    const outer = new XtermTerminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    try {
      await write(reference, raw);
      // The outer terminal shows another session (B) before the paint.
      await write(outer, fakeAgentOutput("B", 300));
      const scrollbackBefore = outer.buffer.active.baseY;
      const full = (y: number): string =>
        outer.buffer.active.getLine(outer.buffer.active.viewportY + y)?.translateToString(false) ?? "";
      const before = Array.from({ length: rows }, (_, y) => full(y));
      const seen = Array.from({ length: rows }, () => new Set<string>());
      for (let i = 0; i < paint.length; i += 256) {
        await write(outer, paint.slice(i, i + 256));
        for (let y = 0; y < rows; y += 1) seen[y]!.add(full(y));
      }
      expect(viewport(outer)).toEqual(viewport(reference));
      expect(outer.buffer.active.cursorX).toBe(reference.buffer.active.cursorX);
      expect(outer.buffer.active.cursorY).toBe(reference.buffer.active.cursorY);
      // Nothing was added to the outer scrollback, nothing scrolled.
      expect(outer.buffer.active.baseY).toBe(scrollbackBefore);
      // Every intermediate state of a row is its new content written over
      // its old one, left to right: no other row's content ever passes
      // through it (nothing scrolls) and it is never blanked first.
      for (let y = 0; y < rows; y += 1) {
        const final = full(y);
        const old = before[y]!;
        for (const text of seen[y]!) {
          let k = 0;
          while (k < text.length && text[k] === final[k]) k += 1;
          const overwrite = text.slice(k) === old.slice(k) || text.slice(k).trim() === "" && final.slice(k).trim() === "";
          expect(overwrite, `row ${y + 1}: ${JSON.stringify(text.trim())}`).toBe(true);
          if (old.trim() !== "" && final.trim() !== "") expect(text.trim(), `row ${y + 1} blank`).not.toBe("");
        }
      }
    } finally {
      reference.dispose();
      outer.dispose();
    }
  });

  it("keeps an unfinished sequence for the live stream to complete", async () => {
    expect(splitUnfinishedSequence("abc\x1b[3")).toEqual({ complete: "abc", tail: "\x1b[3" });
    const shadow = await shadowOf("hello \x1b[3", 40, 5);
    const frame = await shadow.snapshot();
    expect(frame.tail).toBe("\x1b[3");
    expect(plainRow(frame.normal[0]!)).toBe("hello");
    shadow.feed(2, "1mrouge");
    const next = await shadow.snapshot();
    expect(plainRow(next.normal[0]!)).toBe("hello rouge");
    expect(next.normal[0]).toContain("\x1b[0;31m");
    shadow.dispose();
  });

  it("applies a resize between the chunks it separates", async () => {
    const shadow = new ScreenShadow(await loadHeadlessTerminal(), 80, 10);
    const reference = new XtermTerminal({ cols: 80, rows: 10, scrollback: 0, allowProposedApi: true });
    try {
      shadow.feed(1, "a".repeat(70) + "\r\n");
      shadow.resize(40, 10);
      shadow.feed(2, "b".repeat(50) + "\r\n");
      await write(reference, "a".repeat(70) + "\r\n");
      reference.resize(40, 10);
      await write(reference, "b".repeat(50) + "\r\n");
      const frame = await shadow.snapshot();
      expect(frame.cols).toBe(40);
      expect(frame.normal.map(plainRow)).toEqual(viewport(reference).map((row) => row.replace(/\s+$/u, "")));
    } finally {
      shadow.dispose();
      reference.dispose();
    }
  });

  it("restores the alternate screen and the normal screen under it", async () => {
    const raw = "normal 1\r\nnormal 2\r\n\x1b[?1049h\x1b[H\x1b[2Jplein écran\x1b[5;3Hcurseur";
    const shadow = await shadowOf(raw, 40, 8);
    const frame = await shadow.snapshot();
    shadow.dispose();
    expect(frame.alternate).toBeDefined();
    expect(activeRows(frame).map(plainRow)[0]).toBe("plein écran");
    const reference = new XtermTerminal({ cols: 40, rows: 8, scrollback: 0, allowProposedApi: true });
    const outer = new XtermTerminal({ cols: 40, rows: 8, scrollback: 0, allowProposedApi: true });
    try {
      await write(reference, raw);
      await write(outer, "ancienne image\r\n");
      await write(outer, composeScreenPaint(frame));
      expect(outer.buffer.active.type).toBe("alternate");
      expect(viewport(outer)).toEqual(viewport(reference));
      expect([outer.buffer.active.cursorX, outer.buffer.active.cursorY]).toEqual([
        reference.buffer.active.cursorX,
        reference.buffer.active.cursorY,
      ]);
      await write(reference, "\x1b[?1049l");
      await write(outer, "\x1b[?1049l");
      expect(viewport(outer)).toEqual(viewport(reference));
    } finally {
      reference.dispose();
      outer.dispose();
    }
  });

  it("rebuilds the same frame from retained bytes for a host without snapshot", async () => {
    const raw = fakeAgentOutput("C", 500) + tuiRedraws(50);
    const shadow = await shadowOf(raw, 100, 30);
    const live = await shadow.snapshot();
    shadow.dispose();
    const rebuilt = await frameFromRetained(raw, 77, 100, 30, undefined, await loadHeadlessTerminal());
    expect(rebuilt).toBeDefined();
    expect(rebuilt!.seq).toBe(77);
    expect(rebuilt!.normal).toEqual(live.normal);
    expect(rebuilt!.cursor).toEqual(live.cursor);
  });
});

describe("subject 2 — history on demand, page by page", () => {
  it("serves lines 0001 to 2000 by pages, oldest first, without shifting a page being read", async () => {
    const render = new HistoryRender(await loadHeadlessTerminal(), 120, 45);
    try {
      await render.feed(fakeAgentOutput("A"), 9);
      expect(render.seq).toBe(9);
      const total = render.total();
      // 2000 lines and the prompt row: everything above the 45-row screen.
      expect(total).toBe(2000 - 45 + 1);
      const last = render.page(undefined, 44);
      expect(last.from).toBe(total - 44);
      expect(plainRow(last.lines.at(-1)!)).toContain(`ligne ${String(total).padStart(4, "0")}`);
      const first = render.page(44, 44);
      expect(first.from).toBe(0);
      expect(plainRow(first.lines[0]!)).toBe("A ligne 0001 — historique du faux agent");
      expect(first.lines[0]).toContain("\x1b[0;32m");
    } finally {
      render.dispose();
    }
  });

  it("reads the viewport keys: wheel, PgUp/PgDn, arrows, Home/End, Esc, q and v", () => {
    expect(parseHistoryViewportInput("\x1b[<64;50;10M")).toEqual([{ kind: "scroll", lines: -3 }]);
    expect(parseHistoryViewportInput("\x1b[<65;50;10M\x1b[<65;50;10M")).toEqual([
      { kind: "scroll", lines: 3 },
      { kind: "scroll", lines: 3 },
    ]);
    expect(parseHistoryViewportInput("\x1b[5~")).toEqual([{ kind: "page", pages: -1 }]);
    expect(parseHistoryViewportInput("\x1b[6~")).toEqual([{ kind: "page", pages: 1 }]);
    expect(parseHistoryViewportInput("\x1b[A")).toEqual([{ kind: "scroll", lines: -1 }]);
    expect(parseHistoryViewportInput("\x1b[H")).toEqual([{ kind: "top" }]);
    expect(parseHistoryViewportInput("\x1b[F")).toEqual([{ kind: "close" }]);
    expect(parseHistoryViewportInput("\x1b")).toEqual([{ kind: "close" }]);
    expect(parseHistoryViewportInput("q")).toEqual([{ kind: "close" }]);
    expect(parseHistoryViewportInput("v")).toEqual([{ kind: "pour" }]);
    expect(parseHistoryViewportInput("\x1b[<0;3;4M")).toEqual([
      { kind: "mouse", raw: "\x1b[<0;3;4M", button: 0, x: 3, y: 4, release: false },
    ]);
    // Changing window is not a key: a focus report never ends the parsing.
    expect(parseHistoryViewportInput("\x1b[O\x1b[I\x1b[A")).toEqual([
      { kind: "focus", raw: "\x1b[O" },
      { kind: "focus", raw: "\x1b[I" },
      { kind: "scroll", lines: -1 },
    ]);
    expect(parseHistoryViewportInput("ls\r")).toEqual([{ kind: "other", raw: "ls\r" }]);
    expect(opensHistoryViewport("\x1b[5~", false)).toBe(true);
    expect(opensHistoryViewport("\x1b[5;2~", true)).toBe(true);
    expect(opensHistoryViewport("\x1b[5~", true)).toBe(false);
  });

  it("paints the viewport in place, footer on the last row, 0 line feed", () => {
    const frame = historyViewportFrame({
      lines: ["un\x1b[K", undefined, "trois\x1b[K"],
      rows: 4,
      cols: 30,
      footer: "Historique · lignes 1–3 sur 9",
      loading: "chargement…",
    });
    expect(frame).not.toContain("\n");
    expect(frame).toContain("\x1b[2;1H\x1b[2mchargement…");
    expect(frame).toContain("\x1b[4;1H\x1b[0;7mHistorique · lignes 1–3 sur 9 ");
  });
});

describe("subject 2 — a plain URL cut by the width stays one link in the history", () => {
  const view = ["voir https://a.io/12", "34/fin et la suite\x1b[K"];

  it("wraps the row that continues a URL and positions every other row", () => {
    const paint = (lines: string[]): string =>
      historyViewportFrame({ lines, rows: 3, cols: 20, footer: "f", loading: "l" });
    expect(paint(view)).toContain("https://a.io/1234/fin et la suite");
    // A full row without a URL at its end says nothing about the next one.
    expect(paint(["─".repeat(20), "texte\x1b[K"])).toContain("\x1b[2;1Htexte");
    expect(paint(["voir https://a.io/1\x1b[K", "texte\x1b[K"])).toContain("\x1b[2;1Htexte");
  });

  it("completes only the URL that the bottom of the view cuts", () => {
    expect(completeCutUrl("https://a.io/12", view.slice(0, 1), view.slice(1), 20)).toBe("https://a.io/1234/fin");
    expect(completeCutUrl("https://b.io/", view.slice(0, 1), view.slice(1), 20)).toBe("https://b.io/");
    expect(completeCutUrl("https://a.io/12", view.slice(0, 1), [undefined], 20)).toBe("https://a.io/12");
  });
});

describe("subject 3 — launch card", () => {
  it("shows the name, the elapsed time and the last lines in plain text, in place", () => {
    const preview = lastTextLines(["\x1b[1mBienvenue\x1b[0m\x1b[K", "", "\x1b[32mchargement des outils\x1b[0m\x1b[K", "\x1b[K"], 5);
    expect(preview).toEqual(["Bienvenue", "chargement des outils"]);
    const card = launchCardFrame({
      rows: 12,
      cols: 60,
      elapsedMs: 1830,
      preview,
      locale: "fr",
      labels: {
        title: "alpha démarre",
        lastLines: "Dernières lignes",
        hint: "Entrée : afficher en direct maintenant",
        empty: "rien d'affiché pour l'instant",
      },
    });
    expect(card).not.toContain("\n");
    expect(card).not.toContain("\x1b[2J");
    expect(card).toContain("alpha démarre");
    expect(card).toContain("1,8 s");
    expect(card).toContain("│\x1b[0m Bienvenue");
    expect(card).toContain("Entrée : afficher en direct maintenant");
    // Every row of the session area is overwritten.
    for (let r = 1; r <= 12; r += 1) expect(card).toContain(`\x1b[${r};1H`);
  });
});

// ---------------------------------------------------------------------------
// Host: one live screen per session, read only.
// ---------------------------------------------------------------------------

class StubPty implements PtyHandle {
  static #nextPid = 61000;
  readonly pid = StubPty.#nextPid++;
  readonly pgid = this.pid;
  readonly cols = 80;
  readonly rows = 24;
  readonly #data = new Set<(chunk: string) => void>();
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly kill = vi.fn();
  onData(handler: (chunk: string) => void): { dispose(): void } {
    this.#data.add(handler);
    return { dispose: () => this.#data.delete(handler) };
  }
  onExit(): { dispose(): void } {
    return { dispose: () => undefined };
  }
  emit(chunk: string): void {
    for (const handler of this.#data) handler(chunk);
  }
}

function stubHost(replayBytes = 4 * 1024 * 1024) {
  const ptys = new Map<string, StubPty>();
  const spawner: PtySpawner = (options) => {
    const pty = new StubPty();
    ptys.set(options.command, pty);
    return pty;
  };
  const host = new NativeTerminalHost({
    generation: "pane-display",
    spawner,
    registryPath: join(createPrivateTestDirectory("pane-display"), "registry.json"),
    replayBytesPerSession: replayBytes,
    readLeaderStartTime: () => 1,
  });
  const create = (id: string, cols = 120, rows = 45) => {
    host.create({ id, command: id, args: [], cwd: `/workspace/${id}`, env: {}, cols, rows });
    return ptys.get(id)!;
  };
  return { host, create };
}

describe("host — snapshot and read-history", () => {
  it("serves the current screen at the sequence the live stream resumes from, without writing to the session", async () => {
    await loadHeadlessTerminal();
    const { host, create } = stubHost();
    const pty = create("alpha");
    const text = fakeAgentOutput("A");
    for (let at = 0; at < text.length; at += 3000) pty.emit(text.slice(at, at + 3000));
    pty.emit(tuiRedraws(200));
    const latest = host.state("alpha").latestSeq;
    const snapshot = await host.snapshot("alpha");
    expect(snapshot.frame.seq).toBe(latest);
    expect(snapshot.latestSeq).toBe(latest);
    expect(snapshot.ageMs).toBeGreaterThanOrEqual(0);
    expect(snapshot.ageMs).toBeLessThan(60_000);
    expect(host.state("alpha").startedAt).toBeTypeOf("number");
    const reference = new XtermTerminal({ cols: 120, rows: 45, scrollback: 0, allowProposedApi: true });
    try {
      await write(reference, text + tuiRedraws(200));
      expect(snapshot.frame.normal.map(plainRow)).toEqual(viewport(reference).map((row) => row.replace(/\s+$/u, "")));
    } finally {
      reference.dispose();
    }
    // Live output after the snapshot is read from its sequence on.
    pty.emit("suite\r\n");
    expect(host.readOutput("alpha", snapshot.frame.seq).chunks.map((c) => c.data)).toEqual(["suite\r\n"]);
    expect(pty.write).not.toHaveBeenCalled();
    host.stopAll();
  });

  it("pages the history without shifting while a reader holds its rendering", async () => {
    const { host, create } = stubHost();
    const pty = create("beta");
    pty.emit(fakeAgentOutput("B"));
    const last = await host.readHistory("beta", { count: 44 });
    expect(last.total).toBe(2000 - 45 + 1);
    expect(plainRow(last.lines.at(-1)!)).toContain(`ligne ${String(last.total).padStart(4, "0")}`);
    // New output arrives while the reader pages with its rendering: same lines.
    pty.emit("nouvelle ligne\r\n".repeat(30));
    const first = await host.readHistory("beta", { beforeLine: 44, count: 44, atSeq: last.seq });
    expect(first.seq).toBe(last.seq);
    expect(first.from).toBe(0);
    expect(plainRow(first.lines[0]!)).toBe("B ligne 0001 — historique du faux agent");
    // Without atSeq the rendering moves on to the new output.
    const fresh = await host.readHistory("beta", { count: 10 });
    expect(fresh.seq).toBeGreaterThan(last.seq);
    expect(fresh.total).toBe(last.total + 30);
    expect(pty.write).not.toHaveBeenCalled();
    host.stopAll();
  });

  it("measures the snapshot of a full 4 MiB buffer of TUI redraws (O(screen))", async () => {
    const { host, create } = stubHost();
    const pty = create("gamma", 200, 50);
    const chunk = tuiRedraws(300) + fakeAgentOutput("G", 40);
    let written = 0;
    while (written < 4 * 1024 * 1024) {
      pty.emit(chunk);
      written += chunk.length;
    }
    await host.snapshot("gamma");
    const samples: number[] = [];
    for (let i = 0; i < 50; i += 1) {
      pty.emit(`\x1b[50;1Hlive ${i}`);
      const t0 = performance.now();
      const snapshot = await host.snapshot("gamma");
      samples.push(performance.now() - t0);
      expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(64 * 1024);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
    expect(p95).toBeLessThan(120);
    host.stopAll();
  }, 60_000);
});

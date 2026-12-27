import { beforeAll, describe, expect, it } from "vitest";

import { CliQuestionWatcher } from "@sentropic/cluster-mesh/workstation/terminal";
import { loadHeadlessTerminal } from "./headless-terminal.js";

beforeAll(async () => {
  await loadHeadlessTerminal();
});
import type { NativeTerminalReplay, NativeTerminalSessionState } from "./host.js";
import {
  RightPanelController,
  buildRightPanelSnapshot,
  stateSign,
  iconizeRowTags,
  formatStatusRow,
  panelDisplayColumns,
  resolveDecisionLevel,
  type RightPanelDecision,
  type RightPanelGlyphWidthOracle,
  type RightPanelSnapshot,
} from "./right-panel.js";
import { readCliQuestionDecisions } from "./right-panel-snapshot.js";

// Synthetic portfolio, sessions and decisions only (public repository).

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
  text(from = 0): string {
    return this.chunks.slice(from).join("");
  }
}

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

function paintedRows(out: FakeTtyOut, from = 0, raw = false): Map<number, string> {
  const rows = new Map<number, string>();
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  const text = out.text(from);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) rows.set(Number(m[1]), raw ? m[3]! : stripAnsi(m[3]!));
  return rows;
}

function rowWith(out: FakeTtyOut, needle: string, from = 0, raw = false): string {
  const plain = paintedRows(out, from);
  for (const [row, text] of plain) {
    if (text.includes(needle)) return raw ? (paintedRows(out, from, true).get(row) ?? "") : text;
  }
  throw new Error(`no painted row contains ${JSON.stringify(needle)}`);
}

const rowGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function paintCells(text: string, startCol: number, nonAsciiMarks: ReadonlySet<string>, advance: number): string[] {
  const cells: string[] = [];
  let col = startCol;
  for (const token of text.match(/\x1b\[[0-9;?]*[ -/]*[@-~]|[^\x1b]+/g) ?? []) {
    if (token.startsWith("\x1b")) {
      if (token.endsWith("G")) col = Number(token.slice(2, -1));
      continue;
    }
    for (const { segment } of rowGraphemes.segment(token)) {
      cells[col] = segment;
      if (nonAsciiMarks.has(segment)) {
        cells[col + 1] = segment;
        col += advance;
      } else {
        col += panelDisplayColumns(segment);
      }
    }
  }
  return cells;
}

const NO_CLI = { cliMouseEnabled: false } as const;

const RED: RightPanelDecision = {
  id: "cli-question:h2a-sub-one",
  title: "Claude Code · Which way do we go?",
  kind: "question",
  outcome: "pending",
  level: "red",
  source: "cli-question",
  sessionId: "sub-one",
};
const ORANGE: RightPanelDecision = {
  id: "dec-orange",
  title: "Pick the storage schema",
  kind: "decision",
  outcome: "pending",
  blocking: true,
  blockingState: "blocking",
  source: "track",
  project: "ws-one",
  workspace: "ws-one",
  sessionId: "s-two",
};
const YELLOW: RightPanelDecision = {
  id: "dec-yellow",
  title: "Choose the index layout",
  kind: "decision",
  outcome: "pending",
  blocking: false,
  blockingState: "awaited",
  source: "track",
  project: "ws-one",
  workspace: "ws-one",
  sessionId: "s-three",
};

function snapshot(open = true, decisions: readonly RightPanelDecision[] = [RED, ORANGE, YELLOW]): RightPanelSnapshot {
  return buildRightPanelSnapshot({
    currentSessionId: "s-lead",
    groups: [
      {
        title: "Alpha",
        groupKey: "id:01ARZ3NDEKTSV4RRFFQ69G5A01",
        order: 0,
        open,
        members: ["ws-one", "ws-two", "ws-three"],
        sessions: [
          {
            id: "s-lead",
            label: "lead",
            role: "conductor",
            tool: "claude",
            project: "ws-one",
            workspace: "ws-one",
            status: "running",
            displayedHere: true,
            compatGuard: true,
            delegatedChildren: [
              { id: "sub-one", label: "helper", tool: "codex", role: "builder", state: "running", origin: "cli:h2a-delegate" },
            ],
          },
          {
            id: "s-two",
            label: "second",
            role: "agent",
            tool: "muse",
            project: "ws-one",
            workspace: "ws-one",
            status: "idle",
          },
          { id: "s-three", label: "third", tool: "agy", project: "ws-one", status: "running" },
          { id: "s-four", label: "fourth", tool: "vibe", project: "ws-two", status: "idle", unmanaged: true },
        ],
        pinned: [{ convId: "stop-one", label: "ws-three", project: "ws-three", role: "conductor", stoppedByOwner: true }],
      },
    ],
    decisions,
  });
}

function panel(out: FakeTtyOut, snap: RightPanelSnapshot, opts: {
  emoji?: boolean;
  monochrome?: boolean;
  env?: NodeJS.ProcessEnv;
  glyphWidthOracle?: RightPanelGlyphWidthOracle;
  side?: "left" | "right";
  consultationMode?: boolean;
} = {}): RightPanelController {
  const p = new RightPanelController({
    stdout: out as unknown as NodeJS.WriteStream,
    snapshot: snap,
    width: 48,
    side: opts.side ?? "left",
    showPortfolios: true,
    monochrome: opts.monochrome ?? false,
    ...(opts.emoji !== undefined ? { emoji: opts.emoji } : {}),
    consultationMode: opts.consultationMode ?? false,
    ...(opts.glyphWidthOracle ? { glyphWidthOracle: opts.glyphWidthOracle } : {}),
    env: opts.env ?? { TERM: "xterm-256color" },
    isStatusBarActive: () => false,
  });
  p.setOpen(true, { focus: true });
  p.paint();
  return p;
}

describe("inc5-6 — three decision levels", () => {
  it("maps the sources: CLI question red, blocking Track orange, awaited or deferred yellow", () => {
    expect(resolveDecisionLevel(RED)).toBe("red");
    expect(resolveDecisionLevel(ORANGE)).toBe("orange");
    expect(resolveDecisionLevel(YELLOW)).toBe("yellow");
    expect(resolveDecisionLevel({ ...ORANGE, outcome: "deferred" })).toBe("yellow");
    // Indeterminate impact (no Blocker graph): an awaited decision.
    expect(resolveDecisionLevel({ id: "x", title: "x", kind: "decision", outcome: "pending" })).toBe("yellow");
  });

  it("draws a one-cell ANSI sign even when emoji are enabled", () => {
    const emoji = { emoji: true, monochrome: false, colors256: true };
    expect(stateSign("red", emoji).plain).toBe("●");
    expect(stateSign("orange", emoji).plain).toBe("●");
    expect(stateSign("yellow", emoji).plain).toBe("●");
    const dot256 = { emoji: false, monochrome: false, colors256: true };
    expect(stateSign("red", dot256).styled).toBe("\x1b[31m●\x1b[0m");
    expect(stateSign("orange", dot256).styled).toBe("\x1b[38;5;208m●\x1b[0m");
    expect(stateSign("yellow", dot256).styled).toBe("\x1b[33m●\x1b[0m");
    expect(stateSign("orange", { ...dot256, colors256: false }).styled).toBe("\x1b[93m●\x1b[0m");
  });

  it("labels every level in the Décisions zone", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot());
    // Select the portfolio row: its scope lists every decision.
    for (let i = 0; i < 4; i += 1) p.handleInput("\x1b[A", NO_CLI);
    const text = [...paintedRows(out).values()].join("\n");
    expect(text).toMatch(/Tout bloqué · Claude Code · Which way do.*●$/mu);
    expect(text).toMatch(/Partielle · Pick the storage schema +●$/mu);
    expect(text).toMatch(/Attendue · Choose the index layout +●$/mu);
    expect(text).not.toContain("✖");
  });

  it("ANSI fallback in the Décisions zone when the terminal has no emoji", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot(), { emoji: false, env: { TERM: "xterm-256color" } });
    for (let i = 0; i < 4; i += 1) p.handleInput("\x1b[A", NO_CLI);
    const raw = out.text();
    expect(rowWith(out, "Tout bloqué", 0, true)).toMatch(/Tout bloqué · Claude Code.*\x1b\[47G\x1b\[31m●\x1b\[0m/u);
    expect(rowWith(out, "Partielle", 0, true)).toMatch(/Partielle · Pick the storage schema +\x1b\[47G\x1b\[38;5;208m●\x1b\[0m/u);
    expect(rowWith(out, "Attendue", 0, true)).toMatch(/Attendue · Choose the index layout +\x1b\[47G\x1b\[33m●\x1b\[0m/u);
    expect(raw).not.toMatch(/🔴|🟠|🟡/);
  });
});

describe("single tree state sign", () => {
  it.each(["blocked", "question"] as const)("renders a %s session in red without a Track decision", (status) => {
    const out = new FakeTtyOut(120, 32);
    panel(out, buildRightPanelSnapshot({
      currentSessionId: "",
      groups: [{ title: "Workshop", sessions: [{ id: "waiting", label: "terrace", status }] }],
      decisions: [],
    }));
    expect(rowWith(out, "terrace")).toMatch(/terrace\s+●$/u);
  });

  it("displays every sign at the far right and leaves expanded group and plain repo rows blank", () => {
    const out = new FakeTtyOut(120, 32);
    panel(out, snapshot());
    for (const [name, sign] of [
      ["ws-one · lead", "▶"],
      ["helper", "●"],
      ["second", "●"],
      ["third", "●"],
      ["fourth", "○"],
      ["ws-three", "■"],
    ]) {
      const row = rowWith(out, name!);
      const signs = row.match(/[●■○▶]/gu);
      expect(signs, row).toEqual([sign]);
      expect(row.endsWith(sign!), row).toBe(true);
      expect(rowWith(out, name!, 0, true)).toContain("\x1b[47G");
    }
    expect(rowWith(out, "fourth")).not.toContain("[non géré]");
    expect(rowWith(out, "Alpha").trim()).toBe("▾ Alpha");
    expect(rowWith(out, "▾ ws-two").trim()).toBe("▾ ws-two");
    expect([...paintedRows(out).values()].join("\n")).not.toContain("conductor · lead");
    expect(rowWith(out, "ws-one", 0, true)).toContain("\x1b[32m▶\x1b[0m");
    expect(out.text()).not.toContain("\x1b[32m●");
  });

  it.each([
    [[RED, ORANGE, YELLOW], "●"],
    [[ORANGE, YELLOW], "●"],
    [[YELLOW], "●"],
    [[], "■"],
  ] as const)("a folded portfolio inherits the most severe descendant sign (%s)", (decisions, sign) => {
    const out = new FakeTtyOut(120, 32);
    panel(out, snapshot(false, decisions));
    expect(rowWith(out, "Alpha")).toMatch(new RegExp(sign + "$", "u"));
    expect([...paintedRows(out).values()].join("\n")).not.toContain("ws-one");
  });

  it("uses the repo chevron to fold its children and the name to open the conductor", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot());
    const row = [...paintedRows(out)].find(([, text]) => text.includes("ws-one"))![0];
    const click = (x: number) => p.handleInput(
      "\x1b[<0;" + x + ";" + row + "M\x1b[<0;" + x + ";" + row + "m",
      NO_CLI,
    ).actions;
    const mark = out.chunks.length;
    expect(click(3)).toEqual([{
      type: "toggle-workspace", groupKey: "id:01ARZ3NDEKTSV4RRFFQ69G5A01", workspace: "ws-one", expanded: false,
    }]);
    expect(rowWith(out, "ws-one", mark)).toMatch(/▸ ws-one · lead\s+✴️●$/u);
    expect([...paintedRows(out, mark).values()].join("\n")).not.toMatch(/helper|second/);
    expect(click(9)).toEqual([{ type: "activate-session", index: 0, sessionId: "s-lead" }]);
    expect(p.handleInput("\r", NO_CLI).actions).toEqual([{ type: "activate-session", index: 0, sessionId: "s-lead" }]);
    p.handleInput("\x1b[C", NO_CLI);
    expect(rowWith(out, "ws-one · lead")).toMatch(/▾ ws-one · lead\s+✴️▶$/u);
  });

  it("a plain repo inherits only when folded, with a non-running child ahead of a running one", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot());
    const row = [...paintedRows(out)].find(([, text]) => text.includes("▾ ws-two"))![0];
    p.handleInput("\x1b[<0;3;" + row + "M", NO_CLI);
    expect(rowWith(out, "▸ ws-two")).toMatch(/▸ ws-two\s+○$/u);

    const folded = new FakeTtyOut(120, 32);
    const snap = snapshot(false, []);
    panel(folded, { ...snap, workspaces: snap.workspaces.map((ws) => ({ ...ws, pinned: [] })) });
    expect(rowWith(folded, "Alpha")).toMatch(/▸ Alpha\s+○$/u);
  });

  it("keeps the displayed conductor highlighted when the tree cursor moves, with no display badge", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot());
    p.handleInput("\x1b[A", NO_CLI);
    expect(rowWith(out, "ws-one", 0, true)).toContain("\x1b[7m  ▾ ws-one");
    expect(rowWith(out, "ws-one · lead", 0, true)).toContain("\x1b[0m\x1b[43G✴️\x1b[47G\x1b[32m▶\x1b[0m");
    expect(rowWith(out, "Alpha", 0, true)).toContain("\x1b[4m▾ Alpha");
    expect(rowWith(out, "ws-one")).not.toContain("[ici]");
    const { icons, labels } = iconizeRowTags(
      ["ici", "gardée", "arrêt manuel", "custom note"],
      { emoji: false, monochrome: false, colors256: false },
    );
    expect(icons).toEqual([]);
    expect(labels).toEqual(["custom note"]);
  });

  it("keeps a displayed child highlighted in consultation when the cursor moves to its conductor", () => {
    const out = new FakeTtyOut(120, 32);
    const snap = snapshot();
    const p = panel(out, buildRightPanelSnapshot({
      currentSessionId: "s-helper",
      groups: snap.workspaces.map((ws) => ({
        ...ws,
        sessions: ws.sessions.map((session) => session.id === "s-lead" ? {
          ...session,
          displayedHere: false,
          delegatedChildren: session.delegatedChildren?.map((child) => ({ ...child, sessionId: "s-helper" })),
        } : session),
      })),
      decisions: [],
    }), { consultationMode: true });
    p.handleInput("\x1b[B", NO_CLI);
    expect(p.selectedScope()?.sessionId).toBe("s-helper");
    const before = out.chunks.length;
    p.handleInput("\x1b[A", NO_CLI);
    expect(p.selectedScope()?.sessionId).toBe("s-lead");
    expect(rowWith(out, "helper", before, true)).toMatch(/\x1b\[7m[^\x1b]*helper/u);
    expect(rowWith(out, "ws-one · lead", before, true)).toMatch(/\x1b\[4m[^\x1b]*ws-one · lead/u);
  });

  it("includes a repo blocker without an assigned agent on the conductor and folded branches", () => {
    const blocker: RightPanelDecision = {
      id: "repository-blocker", title: "Approve repository schema", kind: "decision",
      project: "ws-one", outcome: "pending", blockingState: "blocking",
    };
    for (const role of ["conductor", "agent"]) {
      const snap = buildRightPanelSnapshot({
        groups: [{ title: "Alpha", open: true, members: ["ws-one"], sessions: [
          { id: "s-lead", label: "lead", project: "ws-one", role, status: "running" },
          { id: "s-peer", label: "peer", project: "ws-one", status: "running" },
        ] }],
        decisions: [blocker],
      });
      const out = new FakeTtyOut(120, 32);
      const p = panel(out, snap);
      if (role === "conductor") {
        expect(rowWith(out, blocker.title)).toContain(blocker.title);
      }
      const repoRow = [...paintedRows(out)].find(([, row]) => row.includes("▾ ws-one"))![0];
      p.handleInput(`\x1b[<0;3;${repoRow}M`, NO_CLI);
      expect(rowWith(out, "▸ ws-one", 0, true)).toContain("\x1b[31m●\x1b[0m");

      const folded = new FakeTtyOut(120, 32);
      panel(folded, { ...snap, workspaces: snap.workspaces.map((ws) => ({ ...ws, open: false })) });
      expect(rowWith(folded, "▸ Alpha", 0, true)).toContain("\x1b[31m●\x1b[0m");
    }
  });

  it("should show the most severe descendant sign when the activity is folded", () => {
    const activityId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const childId = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    for (const blockedByDecision of [false, true]) {
      const snapshot = buildRightPanelSnapshot({
        groups: [
          {
            title: "Example activity", groupId: activityId, open: false,
            sessions: [{ id: "s-assistant", label: "assistant", status: "running" }],
          },
          { title: "Example project", groupId: childId, parentGroupId: activityId, sessions: [] },
          {
            title: "Example subproject", groupKey: "title:Example subproject", parentGroupId: childId,
            members: ["orchard"], sessions: blockedByDecision ? [] : [
              { id: "s-builder", label: "builder", project: "orchard", status: "blocked" },
            ],
          },
        ],
        decisions: blockedByDecision ? [{
          id: "orchard-blocker", title: "Approve the orchard design", kind: "decision",
          project: "orchard", portfolioKey: "title:Example subproject", blockingState: "blocking",
        }] : [],
      });
      const out = new FakeTtyOut(120, 32);
      panel(out, snapshot);
      expect(rowWith(out, "▸ Example activity", 0, true)).toContain("\x1b[31m●\x1b[0m");
    }
  });

  it("counts all CLI marks as two cells and all state signs as one", () => {
    for (const glyph of ["✴️", "Ⓜ️", "🌀", "🐱", "✨"]) {
      expect(panelDisplayColumns(glyph), glyph).toBe(2);
    }
    for (const sign of ["▶", "○", "■", "●", "◐", "◔"]) {
      expect(panelDisplayColumns(sign), sign).toBe(1);
    }
  });

  it.each(["left", "right"] as const)("places all CLI marks and signs in fixed columns on the %s", (side) => {
    const signCol = side === "left" ? 47 : 120;
    // The row always keeps two cells free for the sign, so a mark drawn two
    // cells wide never reaches the sign column.
    for (const vs16Width of [1, 2]) {
      const out = new FakeTtyOut(120, 32);
      panel(out, snapshot(), {
        side,
        glyphWidthOracle: (glyph) => glyph.endsWith("\ufe0f") ? vs16Width : panelDisplayColumns(glyph),
      });
      for (const [mission, mark, sign] of [
        ["ws-one · lead", "✴️", "▶"],
        ["helper", "🌀", "●"],
        ["second", "Ⓜ️", "●"],
        ["third", "✨", "●"],
        ["fourth", "🐱", "○"],
        ["ws-three", "", "■"],
      ] as const) {
        const raw = rowWith(out, mission, 0, true);
        const signMove = `\x1b[${signCol}G`;
        if (mark) expect(raw).toContain(`\x1b[${signCol - 4}G${mark}${signMove}`);
        expect(stripAnsi(raw.split(signMove)[1] ?? ""), raw).toBe(sign);
      }
    }
  });

  it.each([1, 2])("keeps every right-hand mark clear of the next glyph with cursor advance %i", (advance) => {
    const base = snapshot();
    const ws = base.workspaces[0]!;
    const snap: RightPanelSnapshot = {
      ...base,
      workspaces: [{
        ...ws,
        sessions: [
          ...ws.sessions.map((session) => session.id === "s-lead" ? {
            ...session,
            delegatedChildren: [
              ...session.delegatedChildren!,
              { id: "unavailable", label: "Unavailable lane", tool: "gemini", state: "unavailable", origin: "mcp:h2a_run" },
              { id: "suspended", label: "Suspended lane", tool: "claude", state: "registered", origin: "h2a-subagent", activationSuspended: true },
            ],
          } : session),
          {
            id: "elsewhere", label: "Elsewhere session", project: "ws-two", status: "running",
            tool: "vibe", controlledElsewhere: true, extraBadges: ["ailleurs", "shell (CLI exited)"],
          },
          {
            id: "draft", label: "Draft session", project: "ws-two", status: "idle",
            draftRecovery: "saved-for-recovery", draftCapability: "refused-no-draft-adapter",
          },
          ...["DeepSeek", "GLM", "Fable"].map((model) => ({
            id: model, label: `${model} session`, project: "ws-two", status: "idle" as const,
            tool: "claude", identityDetails: [{ id: "identity", text: `claude · ${model}`, whenSelected: true }],
          })),
        ],
        pinned: [
          ...ws.pinned!,
          { convId: "unknown-stop", label: "Unknown stop", project: "ws-two", stoppedByOwner: true, stopOutcome: "effect.unknown" },
        ],
      }],
    };
    const cases = [
      ["▾ Alpha", [], [], " "],
      ["▾ ws-two", [], [], " "],
      ["▾ ws-one · lead", ["✴️"], [], "▶"],
      ["helper", ["🌀"], [], "●"],
      ["second", ["Ⓜ️"], [], "●"],
      ["third", ["✨"], [], "●"],
      ["fourth", ["🐱"], [], "○"],
      ["Unavailable lane", ["⚠", "✨"], ["!"], "○"],
      ["Suspended lane", ["⏸", "✴️"], ["="], "○"],
      ["Elsewhere session", ["↗", "$", "🐱"], ["^", "$"], "▶"],
      ["Draft session", ["✎", "⊘"], ["d", "-"], "○"],
      ["Unknown stop", ["⚠"], ["!"], "■"],
      ["DeepSeek session", ["✴️"], [], "○"],
      ["GLM session", ["✴️"], [], "○"],
      ["Fable session", ["✴️"], [], "○"],
    ] as const;
    const nonAsciiMarks = new Set(cases.flatMap(([, marks]) => [...marks]).filter((mark) => mark !== "$"));

    for (const side of ["left", "right"] as const) {
      for (const emoji of [true, false]) {
        const out = new FakeTtyOut(120, 40);
        const p = panel(out, snap, { side, emoji });
        const signCol = side === "left" ? 47 : 120;
        const startCol = signCol - 46;
        const check = (name: string, marks: readonly string[], sign: string) => {
          const raw = rowWith(out, name, 0, true);
          const cells = paintCells(raw, startCol, nonAsciiMarks, advance);
          expect(cells[signCol] ?? " ", name).toBe(sign);
          expect(cells[signCol + 1], name).toBeUndefined();
          if (marks.length === 0) return;
          // Each mark owns two cells and one spare cell separates it from the
          // sign, so the two reserved sign cells stay free.
          const slots = marks.flatMap((mark) => nonAsciiMarks.has(mark) ? [mark, mark] : [mark]);
          expect(Array.from(cells.slice(signCol - slots.length - 2, signCol), (cell) => cell ?? " "), name)
            .toEqual([...slots, " ", " "]);
        };

        // Selecting the fold scopes the decisions to its repository.
        check("Tout bloqué · Claude Code", [], "●");
        const stoppedFold = [...paintedRows(out)].find(([, text]) => text.includes("▸ 1 conversation arrêtée"))![0];
        p.handleInput(`\x1b[<0;${startCol + 2};${stoppedFold}M\x1b[<0;${startCol + 2};${stoppedFold}m`, NO_CLI);
        p.paint();
        for (const [name, marks, ascii, sign] of cases) check(name, emoji ? marks : ascii, sign);
        for (const [name, marks, sign] of [
          ["ws-one · lead", ["✴️"], "●"],
          ["ws-two", [], "■"],
        ] as const) {
          const row = [...paintedRows(out)].find(([, text]) => text.includes(`▾ ${name}`))![0];
          p.handleInput(`\x1b[<0;${startCol + 2};${row}M\x1b[<0;${startCol + 2};${row}m`, NO_CLI);
          check(`▸ ${name}`, emoji ? marks : [], sign);
        }
        p.setSnapshot({ ...snap, workspaces: [{ ...snap.workspaces[0]!, open: false }] });
        check("▸ Alpha", [], "●");
      }
    }
  });

  it.each([1, 2])("fits one ZWJ grapheme in a two-cell slot with cursor advance %i", (advance) => {
    const cliMark = "👩‍💻";
    const { text } = formatStatusRow({
      panelStartCol: 10, width: 20, indent: "", title: "x".repeat(30), cliMark, tags: [],
      rowSgr: "", sign: { plain: "●", styled: "●" },
      glyphStyle: { emoji: true, monochrome: true, colors256: false },
    });
    const cells = paintCells(text, 10, new Set([cliMark]), advance);
    expect(Array.from(cells.slice(24, 30), (cell) => cell ?? " "))
      .toEqual([" ", cliMark, cliMark, " ", " ", "●"]);
  });

  it("keeps the sign in the last column with CLI emoji disabled by the environment", () => {
    for (const side of ["left", "right"] as const) {
      const out = new FakeTtyOut(120, 32);
      panel(out, snapshot(), { side, env: { TERM: "xterm-256color", H2A_PANEL_EMOJI: "0" } });
      const signCol = side === "left" ? 47 : 120;
      for (const [label, sign] of [
        ["ws-one · lead", "▶"], ["helper", "●"], ["second", "●"], ["third", "●"], ["fourth", "○"],
      ]) {
        const raw = rowWith(out, label!, 0, true);
        expect(raw).not.toMatch(/✴️|🌀|Ⓜ️|✨|🐱/u);
        expect(stripAnsi(raw.split(`\x1b[${signCol}G`)[1] ?? "")).toBe(sign);
      }
    }
  });

  it("truncates a long mission label before the full CLI and sign slot", () => {
    const out = new FakeTtyOut(120, 32);
    const mission = "Calibrate " + "x".repeat(80);
    panel(out, buildRightPanelSnapshot({
      groups: [{ title: "Workshop", open: true, sessions: [{ id: "long", label: mission, tool: "claude", status: "idle" }] }],
      decisions: [],
    }));
    const raw = rowWith(out, "Calibrate", 0, true);
    const [before, marks] = raw.split("\x1b[43G");
    const fitted = stripAnsi(before!);
    expect(fitted).toMatch(/Calibrate x+… $/u);
    // The title stops one cell short of the mark: the sign keeps two cells.
    expect(panelDisplayColumns(fitted)).toBe(41);
    expect(stripAnsi(marks ?? "")).toBe("✴️○");
  });

  it("renders a standalone agent even when every display field is missing", () => {
    const out = new FakeTtyOut(120, 32);
    panel(out, buildRightPanelSnapshot({
      currentSessionId: "",
      groups: [{ title: "Workshop", open: true, sessions: [{
        id: "unmanaged:5555", label: "", status: "unknown", unmanaged: true,
      }] }],
      decisions: [],
    }));
    expect(rowWith(out, "Mission inconnue")).toMatch(/Mission inconnue\s+○$/u);
    expect(out.text()).not.toMatch(/5555|non géré/u);
  });

  it("preserves the far-right column when the terminal mismeasures orange and the stop square", () => {
    const out = new FakeTtyOut(120, 32);
    panel(out, snapshot(), {
      glyphWidthOracle: (glyph) => glyph === "●" || glyph === "■" ? 2 : panelDisplayColumns(glyph),
    });
    for (const [name, sign] of [["second", ":"], ["ws-three", "#"]]) {
      const row = rowWith(out, name!);
      expect(row.endsWith(sign!)).toBe(true);
      expect(rowWith(out, name!, 0, true)).toContain("\x1b[47G");
    }
  });
});

/** Fake native host: read-only output; any write or lease throws. */
function fakeInventory(screen: () => string) {
  let seq = 0;
  const chunks: Array<{ seq: number; data: string }> = [];
  const writes: string[] = [];
  const state = (): NativeTerminalSessionState & { socketPath: string } => ({
    id: "h2a-ask",
    generation: "g1",
    incarnation: "i1",
    pid: 4242,
    cols: 100,
    rows: 30,
    status: "running",
    latestSeq: seq,
    exit: null,
    stopSignal: null,
    controlled: false,
    socketPath: "/fake/socket",
  });
  const client = {
    list: async () => [state()],
    close: () => {},
    readOutput: async (_id: string, afterSeq: number): Promise<NativeTerminalReplay> => ({
      generation: "g1",
      incarnation: "i1",
      chunks: chunks.filter((c) => c.seq > afterSeq),
      gap: null,
      latestSeq: seq,
    }),
    write: async (_lease: unknown, data: string) => {
      writes.push(data);
      throw new Error("a question watcher must never write");
    },
    acquireController: async () => {
      throw new Error("a question watcher must never take a lease");
    },
  };
  let opened = 0;
  let closed = 0;
  return {
    writes,
    counts: () => ({ opened, closed }),
    open: async (socketPath: string) => {
      expect(socketPath).toBe("/fake/socket");
      opened += 1;
      return { readOutput: client.readOutput, close: () => { closed += 1; } };
    },
    draw(): void {
      chunks.push({ seq: ++seq, data: `\x1b[2J\x1b[H${screen().replace(/\n/g, "\r\n")}` });
    },
    inventory: () => ({
      complete: true,
      sessions: [state()],
      hosts: [{ socketPath: "/fake/socket", client }],
    }),
  };
}

describe("inc5-6 — CLI questions become red decisions of their session", () => {
  it("reads the screen without writing, flags the session, and lifts the flag", async () => {
    let screen = [
      "Which deployment target do we use?",
      "",
      "❯ 1. Staging",
      "  2. Production",
      "  3. Type something.",
      "  4. Chat about this",
      "",
      "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
    ].join("\n");
    const host = fakeInventory(() => screen);
    host.draw();
    const watcher = new CliQuestionWatcher();
    const registryEntries = [
      { id: "h2a-ask", tool: "claude" },
    ] as unknown as Parameters<typeof readCliQuestionDecisions>[0]["registryEntries"];
    const read = () =>
      readCliQuestionDecisions({ watcher, inventory: host.inventory(), registryEntries, open: host.open });
    // Non-blocking: the first call only schedules the background read.
    let decisions = read();
    expect(decisions).toEqual([]);
    await watcher.idle();
    decisions = read();
    await watcher.idle();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      sessionId: "h2a-ask",
      level: "red",
      source: "cli-question",
      title: "Claude Code · Which deployment target do we use?",
    });
    expect(host.writes).toEqual([]);

    // The pane shows the agent red.
    const out = new FakeTtyOut(120, 24);
    panel(
      out,
      buildRightPanelSnapshot({
        currentSessionId: "",
        groups: [{ title: "Beta", open: true, members: ["ws-b"], sessions: [{
          id: "h2a-ask", label: "asker", role: "agent", project: "ws-b", workspace: "ws-b", status: "running",
        }] }],
        decisions,
      }),
    );
    expect(rowWith(out, "asker")).toMatch(/asker\s+●$/u);

    // Answered: the screen no longer shows the question.
    screen = "● Deploying to staging\n\n✻ Working… (2s · esc to interrupt)";
    host.draw();
    read();
    await watcher.idle();
    decisions = read();
    await watcher.idle();
    expect(decisions).toEqual([]);
    expect(host.writes).toEqual([]);
    // Each background read opens a reader and closes it.
    expect(host.counts().opened).toBe(host.counts().closed);
    watcher.dispose();
  });
});

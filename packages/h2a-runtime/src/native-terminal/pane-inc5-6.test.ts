import { describe, expect, it } from "vitest";

import { CliQuestionWatcher } from "./cli-question.js";
import type { NativeTerminalReplay, NativeTerminalSessionState } from "./host.js";
import {
  RightPanelController,
  buildRightPanelSnapshot,
  decisionLevelPill,
  iconizeRowTags,
  resolveDecisionLevel,
  type RightPanelDecision,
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
        members: ["ws-one"],
        sessions: [
          {
            id: "s-lead",
            label: "lead",
            role: "conductor",
            project: "ws-one",
            workspace: "ws-one",
            status: "running",
            displayedHere: true,
            compatGuard: true,
            delegatedChildren: [
              { id: "sub-one", label: "helper", role: "builder", state: "running", origin: "cli:h2a-delegate" },
            ],
          },
          {
            id: "s-two",
            label: "second",
            role: "agent",
            project: "ws-one",
            workspace: "ws-one",
            status: "idle",
          },
        ],
      },
    ],
    decisions,
  });
}

function panel(out: FakeTtyOut, snap: RightPanelSnapshot, opts: { emoji?: boolean; monochrome?: boolean; env?: NodeJS.ProcessEnv } = {}): RightPanelController {
  const p = new RightPanelController({
    stdout: out as unknown as NodeJS.WriteStream,
    snapshot: snap,
    width: 48,
    side: "left",
    showPortfolios: true,
    monochrome: opts.monochrome ?? false,
    emoji: opts.emoji ?? true,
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

  it("draws a colored emoji pill, or a ● in ANSI red / orange 208 / bright yellow / yellow", () => {
    const emoji = { emoji: true, monochrome: false, colors256: true };
    expect(decisionLevelPill("red", emoji).plain).toBe("🔴");
    expect(decisionLevelPill("orange", emoji).plain).toBe("🟠");
    expect(decisionLevelPill("yellow", emoji).plain).toBe("🟡");
    const dot256 = { emoji: false, monochrome: false, colors256: true };
    expect(decisionLevelPill("red", dot256).styled).toBe("\x1b[31m●\x1b[0m");
    expect(decisionLevelPill("orange", dot256).styled).toBe("\x1b[38;5;208m●\x1b[0m");
    expect(decisionLevelPill("yellow", dot256).styled).toBe("\x1b[33m●\x1b[0m");
    expect(decisionLevelPill("orange", { ...dot256, colors256: false }).styled).toBe("\x1b[93m●\x1b[0m");
  });

  it("the Décisions zone carries the same pill on each line, no 'Bloquante' text nor cross", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot());
    // Select the portfolio row: its scope lists every decision.
    for (let i = 0; i < 4; i += 1) p.handleInput("\x1b[A", NO_CLI);
    const text = [...paintedRows(out).values()].join("\n");
    expect(text).toContain("🔴 Claude Code · Which way do we go?");
    expect(text).toContain("🟠 Pick the storage schema");
    expect(text).toContain("🟡 Choose the index layout");
    expect(text).not.toContain("Bloquante");
    expect(text).not.toContain("Attendue");
    expect(text).not.toContain("✖");
  });

  it("ANSI fallback in the Décisions zone when the terminal has no emoji", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot(), { emoji: false, env: { TERM: "xterm-256color" } });
    for (let i = 0; i < 4; i += 1) p.handleInput("\x1b[A", NO_CLI);
    const raw = out.text();
    expect(raw).toContain("\x1b[31m●\x1b[0m Claude Code");
    expect(raw).toContain("\x1b[38;5;208m●\x1b[0m Pick the storage schema");
    expect(raw).toContain("\x1b[33m●\x1b[0m Choose the index layout");
    expect(raw).not.toMatch(/🔴|🟠|🟡/);
  });
});

describe("inc5-6 — inheritance of the most severe level, only when folded", () => {
  it("a folded conductor shows its sub-agent's red; unfolded, each row shows its own level", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot());
    const lead = rowWith(out, "conductor · lead");
    expect(lead).toContain("▸");
    expect(lead).toMatch(/conductor · lead \(1\) 🔴/);
    expect(rowWith(out, "agent · second")).toMatch(/second 🟠/);
    // Unfolded workspace: only its own (unattributed) decision.
    expect(rowWith(out, "ws-one")).toMatch(/▾ ws-one 🟡/);
    // Unfolded portfolio: no pill of its own.
    expect(rowWith(out, "Alpha")).not.toMatch(/🔴|🟠|🟡/);

    const mark = out.chunks.length;
    p.handleInput(" ", NO_CLI); // unfold the conductor
    expect(rowWith(out, "conductor · lead", mark)).not.toMatch(/🔴|🟠|🟡/);
    expect(rowWith(out, "helper", mark)).toMatch(/helper 🔴/);
  });

  it("a folded workspace and a folded portfolio show the red of a descendant", () => {
    const out = new FakeTtyOut(120, 32);
    const p = panel(out, snapshot());
    p.handleInput("\x1b[A", NO_CLI); // workspace row
    let mark = out.chunks.length;
    p.handleInput("\x1b[D", NO_CLI); // fold it
    expect(rowWith(out, "ws-one", mark)).toMatch(/▸ ws-one 🔴/);
    expect([...paintedRows(out, mark).values()].join("\n")).not.toContain("agent · second");

    const folded = new FakeTtyOut(120, 32);
    panel(folded, snapshot(false));
    expect(rowWith(folded, "Alpha")).toMatch(/▸ Alpha 🔴/);

    // Without the CLI question, the folded portfolio inherits the orange.
    const orangeOnly = new FakeTtyOut(120, 32);
    panel(orangeOnly, snapshot(false, [ORANGE, YELLOW]));
    expect(rowWith(orangeOnly, "Alpha")).toMatch(/▸ Alpha 🟠/);
    mark = out.chunks.length;
  });

  it("the level pill follows the name; the state dot stays at the end of the row", () => {
    const out = new FakeTtyOut(120, 32);
    panel(out, snapshot());
    const row = rowWith(out, "agent · second").trimEnd();
    expect(row).toMatch(/second 🟠\s+○$/);
  });
});

describe("inc5-6 — icons instead of bracketed state labels", () => {
  it("▶ (green) for the session shown here and 📌 for a guarded one, next to the state dot", () => {
    const out = new FakeTtyOut(120, 32);
    panel(out, snapshot(true, []));
    const row = rowWith(out, "conductor · lead");
    expect(row).not.toContain("[ici]");
    expect(row).not.toContain("[gardée]");
    expect(row.trimEnd()).toMatch(/▶📌 ●$/);
    const raw = rowWith(out, "conductor · lead", 0, true);
    expect(raw).toContain("\x1b[32m▶\x1b[0m");
  });

  it("ASCII fallback without emoji: > (green) and #", () => {
    const style = { emoji: false, monochrome: false, colors256: false };
    const { icons, labels } = iconizeRowTags(["ici", "gardée", "arrêt manuel", "custom note"], style);
    expect(icons.map((i) => i.plain)).toEqual([">", "#"]);
    expect(icons[0]!.styled).toBe("\x1b[32m>\x1b[0m");
    // The owner stop is already the ⏸ state dot; an unknown label keeps its text.
    expect(labels).toEqual(["custom note"]);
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
    expect(rowWith(out, "agent · asker")).toMatch(/asker 🔴/);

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

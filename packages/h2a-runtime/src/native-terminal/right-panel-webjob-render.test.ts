/**
 * Increment 9 red-first suite: native pane `SUBCONTRACTED` row formatter,
 * status/exit badges and non-interactive selection guard (RULING QA-4 row 9,
 * QA-5 §2, DESIGN r1 §4, DELTA r2 §4.1).
 *
 * The pane is narrow (fixed 32, automatic 44–64): the formatter must fit the
 * existing row-width budget by dropping whole tokens, never by overflowing.
 * A web-job row has no PTY, so selecting it still, and activating it never,
 * emits an attach action.
 */
import { describe, expect, it, vi } from "vitest";

import {
  PaneWebjobSweeper,
  formatSubcontractedRow,
  formatWebjobDuration,
  webjobIsActive,
  webjobMappedState,
  webjobStatusBadge,
  type WebjobRowChild,
} from "./right-panel-webjobs.js";
import {
  RIGHT_PANEL_DEFAULT_WIDTH,
  buildRightPanelSnapshot,
  panelDisplayColumns,
  type RightPanelDelegatedChild,
  type RightPanelSnapshot,
} from "./right-panel.js";
import { RightPanelController } from "./right-panel.js";

const runningWebjob: WebjobRowChild = {
  label: "carbon-review",
  conductor: "opus-main",
  model: "gemini-carbon",
  order: "11.87",
  externalState: "running",
  durationMs: 74_000,
};

describe("status and exit badges (r2 §4.1)", () => {
  it("should render the ruling status token for every external state", () => {
    expect(webjobStatusBadge("queued")).toBe("queued");
    expect(webjobStatusBadge("running")).toBe("running");
    expect(webjobStatusBadge("done")).toBe("done");
    expect(webjobStatusBadge("incomplete")).toBe("incomplete");
    expect(webjobStatusBadge("failed")).toBe("failed");
    expect(webjobStatusBadge("stale")).toBe("stale");
  });

  it("should append the exit code to the coded terminal badges", () => {
    expect(webjobStatusBadge("quota", 75)).toBe("quota (75)");
    expect(webjobStatusBadge("no-browser", 69)).toBe("no-browser (69)");
    expect(webjobStatusBadge("signin", 77)).toBe("signin (77)");
    expect(webjobStatusBadge("quota")).toBe("quota");
    expect(webjobStatusBadge("done", 0)).toBe("done");
  });

  it("should map external states onto the delegated-child state union", () => {
    expect(webjobMappedState("queued")).toBe("pending");
    expect(webjobMappedState("running")).toBe("running");
    expect(webjobMappedState("done")).toBe("done");
    expect(webjobMappedState("quota")).toBe("failed");
    expect(webjobMappedState("no-browser")).toBe("unavailable");
    expect(webjobMappedState("signin")).toBe("failed");
    expect(webjobMappedState("incomplete")).toBe("failed");
    expect(webjobMappedState("failed")).toBe("failed");
    expect(webjobMappedState("stale")).toBe("unavailable");
  });

  it("should derive activity from the external state alone, quota included", () => {
    expect(webjobIsActive("queued")).toBe(true);
    expect(webjobIsActive("running")).toBe(true);
    expect(webjobIsActive("quota")).toBe(false);
    expect(webjobIsActive("done")).toBe(false);
    expect(webjobIsActive("stale")).toBe(false);
  });
});

describe("duration formatting (r1 row layout)", () => {
  it("should format mmss durations like the ruling examples", () => {
    expect(formatWebjobDuration(0)).toBe("00m00s");
    expect(formatWebjobDuration(4_000)).toBe("00m04s");
    expect(formatWebjobDuration(74_000)).toBe("01m14s");
    expect(formatWebjobDuration(-5)).toBe("00m00s");
    expect(formatWebjobDuration(Number.NaN)).toBe("00m00s");
  });
});

describe("the SUBCONTRACTED row formatter", () => {
  it("should render every ruling token when the budget allows", () => {
    expect(formatSubcontractedRow(runningWebjob, 200)).toBe(
      "SUBCONTRACTED #11.87 carbon-review from:opus-main gemini-carbon running 01m14s",
    );
  });

  it("should render the quota exit badge inside the row", () => {
    const row = formatSubcontractedRow({ ...runningWebjob, externalState: "quota", exitCode: 75 }, 200);
    expect(row).toContain("quota (75)");
  });

  it("should omit absent order, conductor and duration instead of printing blanks", () => {
    expect(formatSubcontractedRow({ label: "mesh-call", model: "gemini-carbon", externalState: "failed", durationMs: 4_000 }, 200))
      .toBe("SUBCONTRACTED mesh-call gemini-carbon failed 00m04s");
  });

  it("should fit the narrow pane budget by dropping tokens whole", () => {
    const narrow = formatSubcontractedRow(runningWebjob, RIGHT_PANEL_DEFAULT_WIDTH - 8);
    expect(panelDisplayColumns(narrow)).toBeLessThanOrEqual(RIGHT_PANEL_DEFAULT_WIDTH - 8);
    expect(narrow).toContain("#11.87");
    expect(narrow).toContain("running");
    expect(narrow).toContain("carbon-re");
    for (let budget = 0; budget <= 90; budget += 1) {
      const row = formatSubcontractedRow(runningWebjob, budget);
      expect(panelDisplayColumns(row), `budget ${budget}`).toBeLessThanOrEqual(budget);
    }
    expect(formatSubcontractedRow(runningWebjob, 0)).toBe("");
  });

  it("should keep terminal badges whole at widths 20 and 32, truncating only the label", () => {
    const quota: WebjobRowChild = { ...runningWebjob, externalState: "quota", exitCode: 75 };
    for (const budget of [20, 32]) {
      const row = formatSubcontractedRow(quota, budget);
      expect(panelDisplayColumns(row), `budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(row, `budget ${budget}`).toContain("quota (75)");
      expect(row, `budget ${budget}`).toContain("#11.87");
      expect(row, `budget ${budget}`).not.toMatch(/#11(?!\.87)/);
    }
    expect(formatSubcontractedRow(quota, 20)).toBe("#11.87 ca quota (75)");
    expect(formatSubcontractedRow(quota, 32)).toBe("#11.87 carbon-review quota (75)");
    expect(formatSubcontractedRow(quota, 32)).not.toContain("SUBCONTRACTED");
  });

  it("should fit an ideographic label to 32 display columns, keeping order and badge whole", () => {
    const wide: WebjobRowChild = { ...runningWebjob, label: "中文中文中文中文中文中文中文中文中文中文", externalState: "quota", exitCode: 75 };
    const row = formatSubcontractedRow(wide, 32);
    expect(panelDisplayColumns(row)).toBeLessThanOrEqual(32);
    expect(row).toBe("#11.87 中文中文中文中 quota (75)");
    const accented = formatSubcontractedRow({ ...wide, label: "a\u0301".repeat(20) }, 32);
    expect(panelDisplayColumns(accented)).toBeLessThanOrEqual(32);
    expect(accented).toBe(`#11.87 ${"a\u0301".repeat(14)} quota (75)`);
  });

  it("should drop a badge wider than the whole budget whole, keeping the other tokens", () => {
    const noBrowser: WebjobRowChild = { ...runningWebjob, externalState: "no-browser", exitCode: 69 };
    const row = formatSubcontractedRow(noBrowser, 14);
    expect(row).not.toBe("");
    expect(panelDisplayColumns(row)).toBeLessThanOrEqual(14);
    expect(row).not.toContain("no-browser");
    expect(row).toBe("#11.87 carbon-");
  });

  it("should keep the label when order and badge each exceed the budget alone (REVIEW-q-779c)", () => {
    const child: WebjobRowChild = { ...runningWebjob, order: "12345678.12345678", externalState: "no-browser", exitCode: 69 };
    const row = formatSubcontractedRow(child, 14);
    expect(row).toBe("carbon-review");
    expect(panelDisplayColumns(row)).toBeLessThanOrEqual(14);
  });

  it("should give the freed columns back to the label when the loop drops the order (REVIEW-q-779d)", () => {
    const quota: WebjobRowChild = { ...runningWebjob, externalState: "quota", exitCode: 75 };
    expect(formatSubcontractedRow(quota, 14)).toBe("car quota (75)");
  });

  it("should fall back in total order when the label alone cannot fill the row", () => {
    /* Total order: label alone, then ellipsized order, then ellipsized badge, then "…". */
    const noLabel: WebjobRowChild = { label: "", order: "12345678.12345678", externalState: "no-browser", exitCode: 69 };
    expect(formatSubcontractedRow(noLabel, 13)).toBe("#12345678.12\u2026");
    expect(formatSubcontractedRow(noLabel, 1)).toBe("\u2026");
    expect(formatSubcontractedRow({ label: "", externalState: "no-browser", exitCode: 69 }, 13)).toBe("no-browser (\u2026");
    expect(formatSubcontractedRow({ label: "中文中文" }, 1)).toBe("\u2026");
    expect(formatSubcontractedRow({ label: "" }, 1)).toBe("\u2026");
  });

  it("should never return an empty row for budgets 1..40 with long tokens", () => {
    const children: WebjobRowChild[] = [
      { ...runningWebjob, order: "12345678.12345678", externalState: "no-browser", exitCode: 69 },
      { label: "x".repeat(80), conductor: "c".repeat(40), model: "m".repeat(40), order: "9".repeat(40), externalState: "quota", exitCode: 75, durationMs: 74_000 },
      { label: "中文".repeat(20), order: "12345678.12345678", externalState: "no-browser", exitCode: 69 },
      { label: "", order: "12345678.12345678", externalState: "no-browser", exitCode: 69 },
      { label: "", externalState: "signin", exitCode: 77 },
      { label: "中文".repeat(20) },
      { label: "" },
    ];
    for (const child of children) {
      for (let budget = 1; budget <= 40; budget += 1) {
        const row = formatSubcontractedRow(child, budget);
        expect(row, `budget ${budget}`).not.toBe("");
        expect(row.trim(), `budget ${budget}`).not.toBe("");
        expect(panelDisplayColumns(row), `budget ${budget}`).toBeLessThanOrEqual(budget);
      }
    }
    expect(formatSubcontractedRow(children[0]!, 0)).toBe("");
  });
});

class FakeOut {
  columns = 200;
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

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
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

const webChild: RightPanelDelegatedChild = {
  id: "extjob:0123456789abcdef01234567",
  label: "carbon-review",
  tool: "gemini-carbon",
  state: "running",
  origin: "web-queue",
  // A forged binding must not make the row attachable: the guard ignores it.
  sessionId: "forged-session",
  conductor: "opus-main",
  model: "gemini-carbon",
  order: "11.87",
  externalState: "running",
  durationMs: 74_000,
};

function panelWith(
  width: number,
  children: readonly RightPanelDelegatedChild[],
  opts: { onSweep?: () => void } = {},
): { out: FakeOut; panel: RightPanelController } {
  const out = new FakeOut();
  const snapshot: RightPanelSnapshot = buildRightPanelSnapshot({
    currentSessionId: "s-1",
    groups: [{
      title: "core",
      sessions: [{
        id: "s-1", label: "alpha", status: "running",
        delegatedNames: children.map((c) => c.label),
        delegatedChildren: [...children],
      }],
    }],
    decisions: [],
    degraded: false,
  });
  const panel = new RightPanelController({
    stdout: out as never, snapshot, width, side: "right",
    clickActivates: true, isStatusBarActive: () => false,
    ...(opts.onSweep === undefined ? {} : {
      webjobsRoot: "nowhere-fixture",
      sweepWebjobs: () => ({ code: 0, stale: 0 }),
      onWebjobSweep: opts.onSweep,
    }),
  });
  panel.setOpen(true, { focus: true });
  panel.paint();
  return { out, panel };
}

function expand(out: FakeOut, panel: RightPanelController): void {
  const mark = out.chunks.length;
  panel.handleInput(click(panel.geometry().panelStartCol + 1 + 2, rowOf(out, "alpha")), INPUT);
  panel.paint();
  /* `#order` survives at every width; the marker is the first token dropped when narrow. */
  expect([...paintedRows(out, mark).values()].join("\n")).toContain("#11.87");
}

describe("the rendered web-job row", () => {
  it("should display the SUBCONTRACTED row with order, label, badge and duration", () => {
    const { out, panel } = panelWith(120, [webChild]);
    expand(out, panel);
    const lines = [...paintedRows(out).values()];
    const row = lines.find((line) => line.includes("SUBCONTRACTED"));
    expect(row, "a SUBCONTRACTED row must be painted").toBeDefined();
    expect(row).toContain("#11.87");
    expect(row).toContain("carbon-review");
    expect(row).toContain("from:opus-main");
    expect(row).toContain("gemini-carbon");
    expect(row).toContain("running");
    expect(row).toContain("01m14s");
    panel.dispose();
  });

  it("should fit a narrow panel without overflowing its row budget", () => {
    const { out, panel } = panelWith(RIGHT_PANEL_DEFAULT_WIDTH, [webChild]);
    expand(out, panel);
    for (const line of paintedRows(out).values()) {
      expect(panelDisplayColumns(line.trimEnd()), line).toBeLessThanOrEqual(RIGHT_PANEL_DEFAULT_WIDTH);
    }
    expect([...paintedRows(out).values()].join("\n")).toContain("#11.87");
    panel.dispose();
  });

  it("should keep the quota badge whole at panel width 32", () => {
    const quotaChild: RightPanelDelegatedChild = { ...webChild, externalState: "quota", exitCode: 75 };
    const { out, panel } = panelWith(RIGHT_PANEL_DEFAULT_WIDTH, [quotaChild]);
    expand(out, panel);
    const joined = [...paintedRows(out).values()].join("\n");
    expect(joined).toContain("quota (75)");
    expect(joined).toContain("#11.87");
    for (const line of paintedRows(out).values()) {
      expect(panelDisplayColumns(line.trimEnd()), line).toBeLessThanOrEqual(RIGHT_PANEL_DEFAULT_WIDTH);
    }
    panel.dispose();
  });

  it("should keep the quota badge whole at panel width 20 without slicing the order", () => {
    const quotaChild: RightPanelDelegatedChild = { ...webChild, externalState: "quota", exitCode: 75 };
    const { out, panel } = panelWith(20, [quotaChild]);
    /* Expand without the helper: at width 20 the order token drops whole. */
    panel.handleInput(click(panel.geometry().panelStartCol + 1 + 2, rowOf(out, "alpha")), INPUT);
    panel.paint();
    const joined = [...paintedRows(out).values()].join("\n");
    expect(joined).toContain("quota (75)");
    expect(joined).not.toMatch(/#11(?!\.87)/);
    for (const line of paintedRows(out).values()) {
      expect(panelDisplayColumns(line.trimEnd()), line).toBeLessThanOrEqual(20);
    }
    panel.dispose();
  });

  it("should skip external rows on keyboard navigation for both origins, with no action for them", () => {
    for (const origin of ["web-queue", "llm-mesh"] as const) {
      const ordinary: RightPanelDelegatedChild = {
        id: "job-1", label: "worker-1", tool: "claude", state: "running",
        origin: "cli:h2a-delegate", sessionId: "h2a-worker-1",
      };
      const { out, panel } = panelWith(120, [{ ...webChild, origin }, ordinary]);
      expand(out, panel);
      const actions = [
        ...panel.handleInput("\x1b[B", INPUT).actions,
        ...panel.handleInput("\x1b[B", INPUT).actions,
        ...panel.handleInput("\x1b[B", INPUT).actions,
      ];
      /* Down must skip the external row and land on the ordinary child:
         a select for job-1 proves the skip, and no action may name the
         external child or its forged session. */
      expect(actions.filter((a) => a.type === "select-delegated-child"), origin).toEqual([
        expect.objectContaining({ childId: "job-1" }),
      ]);
      expect(actions.some((a) => "childId" in a && a.childId === webChild.id), origin).toBe(false);
      expect(actions.some((a) => "sessionId" in a && a.sessionId === "forged-session"), origin).toBe(false);
      panel.dispose();

      const solo = panelWith(120, [{ ...webChild, origin }]);
      expand(solo.out, solo.panel);
      const soloActions = [
        ...solo.panel.handleInput("\x1b[B", INPUT).actions,
        ...solo.panel.handleInput("\x1b[B", INPUT).actions,
      ];
      expect(soloActions, origin).toEqual([]);
      solo.panel.dispose();
    }
  });

  it("should emit no activation on click for a web-queue row", () => {
    const { out, panel } = panelWith(120, [webChild]);
    expand(out, panel);
    const res = panel.handleInput(click(150, rowOf(out, "SUBCONTRACTED")), INPUT);
    expect(res.actions.filter((a) => a.type === "activate-delegated-child")).toEqual([]);
    panel.dispose();
  });

  it("should still activate an ordinary delegated child beside a web-job row", () => {
    const ordinary: RightPanelDelegatedChild = {
      id: "job-1", label: "worker-1", tool: "claude", state: "running",
      origin: "cli:h2a-delegate", sessionId: "h2a-worker-1",
    };
    const { out, panel } = panelWith(120, [webChild, ordinary]);
    expand(out, panel);
    const res = panel.handleInput(click(150, rowOf(out, "worker-1")), INPUT);
    expect(res.actions).toContainEqual({
      type: "activate-delegated-child", parentSessionId: "s-1", childId: "job-1", sessionId: "h2a-worker-1",
    });
    panel.dispose();
  });
});

describe("QA-5 §2 sweep teardown binding", () => {
  it("should clear the sweep interval on dispose, twice without throwing", () => {
    vi.useFakeTimers();
    try {
      const sweeper = new PaneWebjobSweeper({
        root: "nowhere-fixture", nowMs: () => 0, sweep: () => ({ code: 0, stale: 0 }),
      });
      expect(vi.getTimerCount()).toBe(1);
      sweeper.dispose();
      expect(vi.getTimerCount()).toBe(0);
      expect(() => sweeper.dispose()).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("should stop the sweep on setOpen(false) and restart it on setOpen(true) after close()", async () => {
    vi.useFakeTimers();
    try {
      const swept: number[] = [];
      const { panel } = panelWith(120, [webChild], { onSweep: () => swept.push(1) });
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      panel.setOpen(false);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(swept).toEqual([]);

      panel.setOpen(true);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(swept).toHaveLength(1);

      panel.close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(swept).toHaveLength(1);

      panel.setOpen(true);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(swept).toHaveLength(2);

      panel.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

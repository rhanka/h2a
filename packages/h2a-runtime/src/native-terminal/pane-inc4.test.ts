import { execFile as execFileCb } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import xtermMod from "@xterm/headless";

import type { RemoteCliConfig } from "../config.js";
import { formatPortfolioDisplayTitle, normalizeLayoutConfig } from "../config.js";
import type { RegistryEntry } from "../registry.js";
import { createNativeStatusBar } from "./op.js";
import type { NativeTerminalSessionState } from "./host.js";
import {
  RIGHT_PANEL_TOGGLE_SEQUENCE,
  RightPanelController,
  buildRightPanelSnapshot,
  formatWorkspaceRepoName,
  panelDisplayColumns,
  type RightPanelSnapshot,
} from "./right-panel.js";
import {
  RightPanelSnapshotRefresher,
  TrackJournalCache,
  buildLiveRightPanelSnapshot,
  buildManagerRoleMaps,
  resolvePanelLayout,
  resolvePinnedRowsForGroup,
} from "./right-panel-snapshot.js";
import { runStation, type StationEvent, type StationHostClient } from "./station.js";
import { checkSubagentRevocationFresh } from "./subagent-projection.js";
import { OWNER_PORTFOLIOS_JSON } from "../l5-acceptance-fixtures.js";

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));
const TRACK_BIN = resolve(HERE, "../../../track/dist/cli/bin.js");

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
  const base = join(process.cwd(), ".tmp", "inc4-tests");
  mkdirSync(base, { recursive: true });
  const dir = join(base, `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

class FakeInput extends EventEmitter {
  readonly isTTY = false;
  resume(): void {}
  pause(): void {}
  setRawMode(): void {}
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

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

function paintedRows(out: FakeTtyOut, fromChunk = 0): Map<number, string> {
  const rows = new Map<number, string>();
  const text = out.chunks.slice(fromChunk).join("");
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    rows.set(Number(match[1]), stripAnsi(match[3]!));
  }
  return rows;
}

function rowOf(out: FakeTtyOut, needle: string, fromChunk = 0): number {
  for (const [row, text] of paintedRows(out, fromChunk)) {
    if (text.includes(needle)) return row;
  }
  throw new Error(`no painted row contains ${JSON.stringify(needle)}`);
}

async function renderToXtermLines(raw: string, cols: number, rows: number, startCol0: number, width: number): Promise<string[]> {
  const term = new XtermTerminal({ cols, rows, scrollback: 0, allowProposedApi: true });
  try {
    await new Promise<void>((r) => term.write(raw, r));
    const lines: string[] = [];
    for (let y = 0; y < rows; y += 1) {
      lines.push(term.buffer.active.getLine(y)?.translateToString(false, startCol0, startCol0 + width) ?? "");
    }
    return lines;
  } finally {
    term.dispose();
  }
}

const ULID_A = "01ARZ3NDEKTSV4RRFFQ69G5F01";
const ULID_B = "01ARZ3NDEKTSV4RRFFQ69G5F02";
const ULID_C = "01ARZ3NDEKTSV4RRFFQ69G5F03";
const ULID_H1 = "01ARZ3NDEKTSV4RRFFQ69G5H01";
const ULID_H2 = "01ARZ3NDEKTSV4RRFFQ69G5H02";

describe("Incrément 4 (§3 r4) — Presentation contract", () => {
  it("keeps the mission and state sign within the minimum width", () => {
    const out = new FakeTtyOut(120, 24);
    const panel = new RightPanelController({
      stdout: out,
      side: "left",
      width: 20,
      showPortfolios: true,
      monochrome: true,
      snapshot: buildRightPanelSnapshot({
        currentSessionId: "",
        groups: [{ title: "Workshop", open: true, sessions: [{
          id: "agent-id", label: "long-runner-name", project: "toolbox",
          role: "builder", status: "running",
        }] }],
        decisions: [{
          id: "decision-id", title: "Décision urgente", kind: "decision",
          outcome: "pending", blocking: true, sessionId: "agent-id",
        }],
      }),
    });
    panel.setOpen(true);
    panel.paint();
    // Inc5-4 (B): the vertical separator takes one of the 20 columns.
    // The blocking Track decision uses the far-right state column; PR 622
    // reserves the two cells before it for a sign a terminal may draw wide.
    const row = paintedRows(out).get(rowOf(out, "long-run")) ?? "";
    expect(row).toMatch(/long-run.*◐$/u);
    expect(row).not.toContain("✖");
  });

  it.each([32, 44, 60])("keeps provenance below the tree and fits mission labels at %i columns", (width) => {
    const out = new FakeTtyOut(200, 24);
    const reason = "registre sans lien parent";
    const panel = new RightPanelController({
      stdout: out,
      side: "left",
      width,
      showPortfolios: true,
      monochrome: false,
      snapshot: {
        ...buildRightPanelSnapshot({
          currentSessionId: "",
          groups: [{
            title: "Orchard",
            open: true,
            sessions: [{
              id: "parent",
              label: "forecast",
              project: "terrace",
              role: "conductor",
              status: "running",
              controlledElsewhere: true,
              delegatedDegraded: true,
              delegatedDegradedReason: reason,
              delegatedChildren: [
                { id: "one", label: "review-of-the-long-forecast-plan", role: "reviewer",
                  tool: "codex", state: "registered", origin: "mcp:h2a_run" },
                { id: "two", label: "worker-plain", role: "agent",
                  tool: "codex", state: "registered", origin: "mcp:h2a_run" },
              ],
            }],
          }],
          decisions: [],
        }),
        degraded: true,
      },
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const foldRow = rowOf(out, "terrace · forecast");
    panel.handleInput("\x1b[D", { cliMouseEnabled: false });
    expect(paintedRows(out).get(1)?.trim()).toBe("Portefeuilles");
    expect([...paintedRows(out)].find(([, line]) => line.includes(reason))?.[0]).toBeGreaterThan(panel.viewFooterRow()!);
    expect(out.text()).toContain("\x1b[2m" + (width <= 34 ? " " : "  ") + "▸ terrace · forecast");

    panel.handleInput(`\x1b[<0;${width <= 34 ? 2 : 3};${foldRow}M`, { cliMouseEnabled: false });
    const rows = paintedRows(out);
    expect(rows.get(foldRow)).toMatch(/▾ terrace · forecast\s+▶$/u);
    const modeRow = panel.viewFooterRow()!;
    expect([...rows].find(([, line]) => line.includes(reason))?.[0]).toBeGreaterThan(modeRow);
    expect(rows.get(foldRow + 1)).toContain("review-of-the-long");
    if (width === 32) expect(rows.get(foldRow + 1)).toContain("…");
    expect(rows.get(foldRow + 2)?.trimStart()).toMatch(/^worker-plain\s/);
    expect([...rows.values()].join("\n")).not.toMatch(/deleg \?|\(\?\)|\+\?\)|\[ailleurs\]/);
  });

  it("keeps full labels aligned and anchors a clicked chevron after scrolling", () => {
    const out = new FakeTtyOut(120, 18);
    const groups = Array.from({ length: 16 }, (_, index) => ({
      title: `P${index}`,
      open: true,
      sessions: [{
        id: `s${index}`,
        label: index === 14 ? "Orchard" : index === 15 ? "forecast" : `s${index}`,
        workspace: `workspace-${index}`,
        role: "conductor",
        status: "running" as const,
        controlledElsewhere: true,
        ...(index === 15 ? {
          delegatedChildren: [{
            id: "worker",
            label: "worker-from-MCP",
            tool: "codex",
            state: "registered" as const,
            origin: "mcp:h2a_run" as const,
            role: "builder",
          }],
        } : {}),
      }],
    }));
    const panel = new RightPanelController({
      stdout: out,
      snapshot: buildRightPanelSnapshot({ currentSessionId: "s0", groups, decisions: [] }),
      autoWidth: true,
      showPortfolios: true,
      monochrome: true,
      emoji: true,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    for (let index = 0; index < 20; index++) panel.handleInput("\x1b[<65;4;6M", { cliMouseEnabled: false });
    expect(panel.reservedCols()).toBe(44);
    const row = rowOf(out, "workspace-15");
    const expanded = paintedRows(out).get(row)!;
    const leaf = paintedRows(out).get(rowOf(out, "workspace-14"))!;
    expect(leaf.indexOf("workspace-14")).toBe(expanded.indexOf("workspace-15"));
    expect(expanded).toContain("forecast");
    expect(expanded).not.toContain("ailleurs");
    expect(leaf).not.toContain("ailleurs");
    const foldCol = panel.geometry().panelStartCol + expanded.indexOf("▾") + (panel.side() === "right" ? 1 : 0);
    const click = panel.handleInput(`\x1b[<0;${foldCol};${row}M\x1b[<0;${foldCol};${row}m`, { cliMouseEnabled: false });
    expect(click.actions).toEqual([expect.objectContaining({ type: "toggle-workspace", expanded: false })]);
    expect(paintedRows(out).get(rowOf(out, "workspace-15"))).toContain("▸");
    panel.handleInput("\x1b[C", { cliMouseEnabled: false });
    for (let index = 0; index < 2; index++) panel.handleInput("\x1b[<65;4;6M", { cliMouseEnabled: false });
    expect(paintedRows(out).get(rowOf(out, "worker-from-MCP"))).toMatch(/worker-from-MCP\s+🌀○$/u);
  });

  it("folds the legacy Inactifs entry locally and preserves a keyed homonym", async () => {
    const home = makeScratchDir("inactive-filter");
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }));
    const config: RemoteCliConfig = { layout: {
      groups: [
        { title: "Autres", open: false, projects: [] },
        { title: "Inactifs", open: false, projects: ["legacy-inactive"] },
        { id: ULID_A, title: "Inactifs", open: false, projects: [] },
      ],
      inactiveProjects: ["already-inactive"],
    } };
    const before = JSON.stringify(config);
    expect(resolvePanelLayout(config).groups.map((group) => group.id)).toEqual([undefined, ULID_A]);
    const snapshot = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      consultationMode: true,
      home,
      registryPath,
      config,
      trackSources: [],
      collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
    });
    const filter = snapshot.workspaces.find((workspace) => workspace.groupKey === "view:inactifs");
    expect(filter).toMatchObject({
      isConfiguredGroup: false,
      members: ["already-inactive", "legacy-inactive"],
      open: false,
    });
    const out = new FakeTtyOut(120, 45);
    const panel = new RightPanelController({ stdout: out, snapshot, consultationMode: true });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const row = [...paintedRows(out)].filter(([, line]) => line.includes("▸ Inactifs")).at(-1)![0];
    expect(panel.handleInput(`\x1b[<0;1;${row}M\x1b[<0;1;${row}m`, { cliMouseEnabled: false }).actions).toEqual([]);
    expect(rowOf(out, "legacy-inactive")).toBeGreaterThan(row);
    expect(JSON.stringify(config)).toBe(before);
  });

  it("Test 1: renders portfolio titles without prefix/(N), respects uint order, keeps empty open portfolios, folds closed ones, and isolates ULID homonyms", () => {
    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-k8s",
      groups: [
        {
          title: "P2 · Portfolio infra",
          groupKey: `id:${ULID_C}`,
          groupId: ULID_C,
          order: 2,
          isConfiguredGroup: true,
          open: true,
          members: ["p08-ab"],
          sessions: [{ id: "s-p08-ab", label: "a06-abcde", role: "conductor", project: "p08-ab", workspace: "p08-ab", status: "running" }],
        },
        {
          title: "P0 · Transverse",
          groupKey: `id:${ULID_A}`,
          groupId: ULID_A,
          permanent: true,
          order: 0,
          isConfiguredGroup: true,
          open: true,
          members: ["p46-abc"],
          sessions: [{ id: "s-k8s", label: "K8s", role: "agent", project: "p46-abc", workspace: "p46-abc", status: "running" }],
        },
        {
          title: "Empty Open Portfolio",
          groupKey: `id:${ULID_B}`,
          groupId: ULID_B,
          order: 1,
          isConfiguredGroup: true,
          open: true,
          sessions: [],
        },
        {
          title: "infra",
          groupKey: `id:${ULID_H1}`,
          groupId: ULID_H1,
          order: 3,
          isConfiguredGroup: true,
          open: true,
          sessions: [{ id: "s-h1", label: "api-1", project: "a1", workspace: "a1", status: "running" }],
        },
        {
          title: "infra",
          groupKey: `id:${ULID_H2}`,
          groupId: ULID_H2,
          order: 4,
          isConfiguredGroup: true,
          open: false,
          sessions: [{ id: "s-h2", label: "hidden-homonym", project: "a2", workspace: "a2", status: "running" }],
        },
        {
          title: "Inactifs",
          order: 5,
          isConfiguredGroup: false,
          open: false,
          sessions: [{ id: "s-inactive", label: "hidden-inactifs", status: "idle" }],
        },
      ],
      decisions: [],
    });

    const out = new FakeTtyOut(120, 40);
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: snap,
      autoWidth: true,
      side: "left",
      consultationMode: true,
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();

    const lines = [...paintedRows(out).values()].map((l) => l.trimEnd());
    const joined = lines.join("\n");

    // Prefixless titles, order sorted, no (N) counts on portfolios.
    expect(lines[0]).toBe("Portefeuilles");
    expect(joined).toContain("▾ Transverse");
    expect(joined).toContain("▾ Empty Open Portfolio");
    expect(joined).toContain("(vide)");
    expect(joined).toContain("▾ Portfolio infra");
    expect(joined).toContain("▸ Inactifs");
    expect(joined).not.toContain("P0 ·");
    expect(joined).not.toContain("P2 ·");
    expect(joined).not.toContain("Transverse (");
    expect(joined).not.toContain("hidden-inactifs");
    expect(joined).not.toContain("hidden-homonym");

    // Verify ascending `order`: Transverse (0) < Empty Open Portfolio (1) < Portfolio infra (2) < infra (3) < infra (4) < Inactifs (5)
    expect(joined.indexOf("▾ Transverse")).toBeLessThan(joined.indexOf("▾ Empty Open Portfolio"));
    expect(joined.indexOf("▾ Empty Open Portfolio")).toBeLessThan(joined.indexOf("▾ Portfolio infra"));

    // Toggle closed ULID homonym independently without disturbing open homonym `id:ULID_H1`.
    const yClosedHomonym = rowOf(out, "▸ infra");
    const mark = out.chunks.length;
    const toggleRes = panel.handleInput(`\x1b[<0;5;${yClosedHomonym}M`, { cliMouseEnabled: false });
    expect(toggleRes.actions).toEqual([
      { type: "toggle-portfolio", tab: "infra", groupKey: `id:${ULID_H2}`, open: true },
    ]);
    const afterToggle = [...paintedRows(out, mark).values()].join("\n");
    expect(afterToggle).toContain("hidden-homonym");
    expect(afterToggle).toContain("api-1");
  });

  it("Test 2: renders the conductor on its repo, fits agent missions, and folds without launching subagents", async () => {
    expect(formatWorkspaceRepoName("p12-abcdefghijkl/.lanes/architect")).toBe("p12-abcdefghijkl");
    expect(formatWorkspaceRepoName("/home/owner/src/p13/.worktrees/feature-1")).toBe("p13");
    expect(formatWorkspaceRepoName("p18-abc/p18-abc")).toBe("p18-abc");
    expect(formatWorkspaceRepoName("notes-perso")).toBe("notes-perso");

    const longTitle = "Refactor-authentication-session-pipeline-with-extended-diagnostic-metrics-v99-long";
    expect(longTitle.length).toBeGreaterThanOrEqual(80);

    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-cond",
      groups: [
        {
          title: "Portfolio infra",
          groupKey: `id:${ULID_C}`,
          order: 0,
          open: true,
          members: ["p08-ab", "notes-perso"],
          sessions: [
            {
              id: "s-cond",
              label: longTitle,
              role: "conductor",
              project: "p08-ab",
              workspace: formatWorkspaceRepoName("p08-ab/.lanes/conductor"),
              status: "running",
              delegatedNames: ["b1", "a1"],
              delegatedChildren: [
                {
                  id: "sub-b1",
                  label: longTitle,
                  role: "builder",
                  tool: "codex",
                  state: "running",
                  origin: "cli:h2a-delegate",
                },
                {
                  id: "sub-a1",
                  label: "unannotated-worker",
                  tool: "claude",
                  state: "pending",
                  origin: "h2a-subagent",
                },
              ],
            },
            {
              id: "s-notes",
              label: "note-watcher",
              // Omit role -> must fallback to "agent"
              project: "notes-perso",
              workspace: formatWorkspaceRepoName("notes-perso"),
              status: "idle",
            },
          ],
        },
      ],
      decisions: [],
    });

    // Render across 80, 120, and 200 columns!
    for (const totalCols of [80, 120, 200] as const) {
      const out = new FakeTtyOut(totalCols, 30);
      const panel = new RightPanelController({
        stdout: out as unknown as NodeJS.WriteStream,
        snapshot: snap,
        ...(totalCols === 80 ? { width: 32 } : { autoWidth: true }),
        side: "left",
        isStatusBarActive: () => false,
      });
      panel.setOpen(true, { focus: true });
      panel.paint();

      const g = panel.geometry();
      expect(g.childCols).toBeGreaterThanOrEqual(40);
      const expectedPanelWidth = totalCols === 80 ? 32 : totalCols === 120 ? 44 : 60;
      expect(g.reservedCols).toBe(expectedPanelWidth);

      const xLines = await renderToXtermLines(out.text(), totalCols, 30, 0, expectedPanelWidth);
      expect(xLines.slice(0, 29).every((line) => /[│┤]$/u.test(line))).toBe(true);

      const panelText = xLines.join("\n");
      // The conductor is the repo row, with its children initially visible.
      expect(panelText).toContain("▾ Portfolio infra");
      expect(panelText).toContain("▾ p08-ab");
      expect(panelText).toContain("▾ notes-perso");
      expect(panelText).toContain("unannotated-worker");
      expect(panelText).toContain("[Décisions]");
      expect(panelText).toContain("Suivi");

      // Fold and unfold the repo with Space (read-only toggle: ZERO launches).
      expect(panel.handleInput(" ", { cliMouseEnabled: false }).actions).toEqual([
        expect.objectContaining({ type: "toggle-workspace", workspace: "p08-ab", expanded: false }),
      ]);
      const mark = out.chunks.length;
      const expandRes = panel.handleInput(" ", { cliMouseEnabled: false });
      expect(expandRes.actions).toEqual([
        expect.objectContaining({ type: "toggle-workspace", workspace: "p08-ab", expanded: true }),
      ]);
      const expandedLines = [...paintedRows(out, mark).values()].map((l) => l.trimEnd());
      const expandedText = expandedLines.join("\n");
      expect(expandedText).toContain("▾ p08-ab");
      expect(expandedText).toContain("unannotated-worker");
      // Every expanded line stays strictly inside panel width even with 80-char long titles
      for (const line of expandedLines) {
        expect(panelDisplayColumns(line)).toBeLessThanOrEqual(expectedPanelWidth);
      }
      if (totalCols === 80) {
        expect(expandedText).toContain("…");
      }
    }
  });

  it("Test 3 & 4: scopes Décisions and Tracking across Portfolio/Workspace/Agent/Subagent, qualifies Blocking (red) vs Awaited (yellow) & monochrome, preserves tree selection on /d <-> /t, and distinguishes empty vs Indisponible", () => {
    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-cond",
      groups: [
        {
          title: "Portfolio infra",
          groupKey: `id:${ULID_C}`,
          order: 0,
          open: true,
          members: ["p08-ab", "p06-a", "ws-only-track"],
          sessions: [
            {
              id: "s-cond",
              label: "a06-abcde",
              role: "conductor",
              project: "p08-ab",
              workspace: "p08-ab",
              status: "blocked",
              delegatedChildren: [
                { id: "sub-1", label: "schema-migrator", role: "builder", state: "running", origin: "cli:h2a-delegate" },
              ],
            },
            {
              id: "s-p06-a",
              label: "p06-a-worker",
              role: "archi",
              project: "p06-a",
              workspace: "p06-a",
              status: "failed", // failed agent WITHOUT open decision -> no level pill!
            },
          ],
        },
        {
          title: "Client",
          groupKey: `id:${ULID_A}`,
          order: 1,
          open: true,
          members: ["p20-abcdefghijklm"],
          sessions: [
            {
              id: "s-client",
              label: "a12-abcdefgh",
              role: "agent",
              project: "p20-abcdefghijklm",
              workspace: "p20-abcdefghijklm",
              status: "running",
            },
          ],
        },
      ],
      decisions: [
        {
          id: "dec-block",
          title: "Valider schéma Postgres",
          kind: "decision",
          outcome: "pending",
          blocking: true,
          blockingState: "blocking",
          project: "p08-ab",
          workspace: "p08-ab",
          sessionId: "s-cond",
        },
        {
          id: "dec-await",
          title: "Choisir index B-tree",
          kind: "decision",
          outcome: "pending",
          blocking: false,
          blockingState: "awaited",
          project: "p08-ab",
          workspace: "p08-ab",
          sessionId: "sub-1",
        },
        {
          id: "dec-other-tenant",
          title: "Secret Client Decision",
          kind: "decision",
          outcome: "pending",
          blocking: true,
          blockingState: "blocking",
          project: "p20-abcdefghijklm",
          workspace: "p20-abcdefghijklm",
          sessionId: "s-client",
        },
      ],
      decisionsDegraded: [{ project: "broken-repo", trackDir: "/nonexistent/.track", reason: "ENOENT" }],
      trackItems: [
        {
          id: "itm-p08-ab",
          title: "Migration SQL v2",
          status: "active",
          realization: "in-progress",
          stage: "L1",
          project: "p08-ab",
          workspace: "p08-ab",
          actorIds: ["s-cond"],
        },
        {
          id: "itm-ws-only",
          title: "Audit Track seul",
          status: "open",
          realization: "planned",
          stage: "L0",
          project: "ws-only-track",
          workspace: "ws-only-track",
        },
        {
          id: "itm-client",
          title: "Client Secret Item",
          status: "blocked",
          realization: "blocked",
          stage: "L3",
          project: "p20-abcdefghijklm",
          workspace: "p20-abcdefghijklm",
          actorIds: ["s-client"],
        },
      ],
      trackDegraded: [{ project: "p06-a", trackDir: "/broken/.track", reason: "corrupt" }],
    });

    const out = new FakeTtyOut(120, 32);
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: snap,
      width: 44,
      side: "left",
      monochrome: false,
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();

    const firstRaw = out.text();
    const firstPlain = [...paintedRows(out).values()].join("\n");

    // Color ANSI present: red for blocking, yellow for awaited; Client decision strictly excluded by tenant scope!
    // A blocking Track decision is orange, an awaited one yellow.
    expect(firstPlain).toMatch(/Partielle · Valider schéma Postgres +●/u);
    expect(firstPlain).toMatch(/Attendue · .* +●/u);
    expect(firstPlain).toContain("Valider schéma Postgres");
    expect(firstPlain).not.toContain("Secret Client Decision");
    expect(firstPlain).not.toContain("Indisponible (broken-repo)"); // belongs to neither Portfolio infra nor p08-ab!

    // Failed agent WITHOUT decision (`p06-a-worker`) must NOT be decorated as Bloquante/Attendue
    const p06Row = [...paintedRows(out).values()].find((r) => r.includes("p06-a-worker")) ?? "";
    expect(p06Row).toContain("p06-a-worker");
    expect(p06Row).toMatch(/○$/u);

    // Workspace WITH Track item and 0 agents (`ws-only-track`) appears under Portfolio infra!
    expect(firstPlain).toContain("▾ ws-only-track");

    // Toggle /d <-> /t via keyboard AND click while preserving tree selection on `a06-abcde` (`s-cond`).
    expect(panel.selectedScope()?.id).toBe("s-cond");
    let mark = out.chunks.length;
    panel.handleInput("/t", { cliMouseEnabled: false });
    expect(panel.selectedScope()?.id).toBe("s-cond");
    const trkAgentText = [...paintedRows(out, mark).values()].join("\n");
    expect(trkAgentText).toContain("Migration SQL v2");
    expect(trkAgentText).not.toContain("Client Secret Item");

    // Click workspace `ws-only-track` -> Tracking shows its Track item & 0 Client leakage!
    const wsOnlyRow = rowOf(out, "▾ ws-only-track");
    mark = out.chunks.length;
    panel.handleInput(`\x1b[<0;12;${wsOnlyRow}M`, { cliMouseEnabled: false });
    expect(panel.selectedScope()?.kind).toBe("workspace");
    const wsOnlyText = [...paintedRows(out, mark).values()].join("\n");
    expect(wsOnlyText).toContain("Audit Track seul");
    expect(wsOnlyText).not.toContain("Migration SQL v2");

    // Switch back to Decisions via click on footer/mode bar -> ws-only-track has 0 decisions & 0 degraded -> shows "Aucune décision" (distinct from degraded!)
    const decSpan = panel.viewHitSpans().find((s) => s.view === "decisions")!;
    mark = out.chunks.length;
    panel.handleInput(`\x1b[<0;${decSpan.startCol + 1};${panel.viewFooterRow()!}M`, { cliMouseEnabled: false });
    expect(panel.selectedScope()?.workspace).toBe("ws-only-track");
    const wsOnlyDecText = [...paintedRows(out, mark).values()].join("\n");
    expect(wsOnlyDecText).toContain("Aucune décision");
    expect(wsOnlyDecText).not.toContain("Indisponible");

    // Click `p06-a` workspace -> trackDegraded says `Indisponible (p06-a)` on Tracking!
    const p06WsRow = rowOf(out, "▾ p06-a");
    panel.handleInput(`\x1b[<0;12;${p06WsRow}M`, { cliMouseEnabled: false });
    mark = out.chunks.length;
    panel.handleInput("/t", { cliMouseEnabled: false });
    const p06TrackText = [...paintedRows(out, mark).values()].join("\n");
    expect(p06TrackText).toContain("Indisponible (p06-a)");

    // Monochrome mode: the colored emoji carry the level, zero red/yellow SGR.
    const monoOut = new FakeTtyOut(120, 32);
    const monoPanel = new RightPanelController({
      stdout: monoOut as unknown as NodeJS.WriteStream,
      snapshot: snap,
      width: 44,
      side: "left",
      monochrome: true,
      isStatusBarActive: () => false,
    });
    monoPanel.setOpen(true, { focus: true });
    monoPanel.paint();
    expect(monoOut.text()).not.toContain("\x1b[31m");
    expect(monoOut.text()).not.toContain("\x1b[33m");
    expect(stripAnsi(monoOut.text())).toMatch(/Partielle · Valider schéma Postgres +◐/u);
    expect(stripAnsi(monoOut.text())).not.toContain("Bloquante");
  });

  it("Test 4b: Track real journal (decisions + Blocker graph + track item ls), zero writes (size/mtime unchanged), and late async resolution guard (A -> B)", async () => {
    const root = makeScratchDir("inc4-track-real");
    const home = join(root, "home");
    const repoA = join(home, "src", "alpha");
    const repoB = join(home, "src", "beta");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    const trackDirA = join(repoA, ".track");
    const trackDirB = join(repoB, ".track");
    const envTrack = { ...process.env, TRACK_ACTOR: "human:owner" };
    const runTrack = async (cwd: string, td: string, args: string[]) => {
      const { stdout } = await execFile(process.execPath, [TRACK_BIN, ...args, "--track-dir", td], {
        cwd,
        env: envTrack,
        timeout: 15_000,
      });
      return stdout.trim();
    };

    await runTrack(repoA, trackDirA, ["init"]);
    const itemA = (await runTrack(repoA, trackDirA, ["item", "new", "--kind", "feature", "--title", "Feature A", "--workspace", "alpha"])).match(/[0-9A-HJKMNP-TV-Z]{26}/)![0]!;
    const decBlockOut = await runTrack(repoA, trackDirA, [
      "decision", "new", "--kind", "orientation", "--title", "Blocking A decision",
      "--workspace", "alpha", "--targets", itemA, "--context", "ctx",
      "--options-json", JSON.stringify([{ id: "o1", title: "O1", summary: "S1" }, { id: "o2", title: "O2", summary: "S2" }]),
      "--recommendation", "o1", "--rationale", "rat",
    ]);
    const decBlockId = decBlockOut.match(/[0-9A-HJKMNP-TV-Z]{26}/)![0]!;
    await runTrack(repoA, trackDirA, ["blocker", "raise", "--target", itemA, "--kind", "decision", "--ref", decBlockId, "--reason", "Needs choice"]);
    const decAwaitId = "01M8N6AW000000000000000001";
    const trackPkg = await import(new URL("../../../track/dist/index.js", import.meta.url).href) as {
      EventStore: new (path: string, opts: { actor: string }) => {
        appendCommand: (inputs: readonly Record<string, unknown>[]) => unknown;
      };
    };
    const storeA = new trackPkg.EventStore(join(trackDirA, "events.jsonl"), { actor: "human:owner" });
    storeA.appendCommand([{
      id: "01M8N6AW000000000000000002",
      at: new Date().toISOString(),
      by: "human:owner",
      aggregate: "decision",
      aggregateId: decAwaitId,
      type: "decision.created",
      payload: {
        decisionKind: "orientation",
        title: "Awaited A decision",
        workspace: "alpha",
        targets: [itemA],
        dossier: {
          context: "ctx",
          options: [{ id: "o1", title: "O1", summary: "S1" }, { id: "o2", title: "O2", summary: "S2" }],
          qa: [],
          recommendation: { optionId: "o1", rationale: "rat" },
        },
      },
    }]);
    await runTrack(repoA, trackDirA, ["validate"]);

    await runTrack(repoB, trackDirB, ["init"]);
    await runTrack(repoB, trackDirB, ["item", "new", "--kind", "feature", "--title", "Feature B", "--workspace", "beta"]);

    const statABefore = statSync(join(trackDirA, "events.jsonl"));
    const statBBefore = statSync(join(trackDirB, "events.jsonl"));

    const cache = new TrackJournalCache();
    const resA = await cache.readDecisions({ project: "alpha", workspace: "alpha", repoRoot: repoA, trackDir: trackDirA });
    const itemsA = await cache.readTrackingItems({ project: "alpha", workspace: "alpha", repoRoot: repoA, trackDir: trackDirA });
    const itemsB = await cache.readTrackingItems({ project: "beta", workspace: "beta", repoRoot: repoB, trackDir: trackDirB });

    expect(resA.degraded).toBe(false);
    const blkDec = resA.decisions.find((d) => d.id === decBlockId);
    const awDec = resA.decisions.find((d) => d.id === decAwaitId);
    expect(blkDec?.blocking).toBe(true);
    expect(blkDec?.blockingState).toBe("blocking");
    expect(awDec?.blocking).toBe(false);
    expect(awDec?.blockingState).toBe("awaited");
    expect(itemsA.items.some((i) => i.title === "Feature A")).toBe(true);
    expect(itemsB.items.some((i) => i.title === "Feature B")).toBe(true);

    // Zero writes on local Track journals!
    expect(statSync(join(trackDirA, "events.jsonl")).size).toBe(statABefore.size);
    expect(statSync(join(trackDirA, "events.jsonl")).mtimeMs).toBe(statABefore.mtimeMs);
    expect(statSync(join(trackDirB, "events.jsonl")).size).toBe(statBBefore.size);
    expect(statSync(join(trackDirB, "events.jsonl")).mtimeMs).toBe(statBBefore.mtimeMs);

    // Late async response guard: selection A -> B while Track A resolves late must NOT replace B!
    const initSnap = buildRightPanelSnapshot({
      currentSessionId: "",
      groups: [
        { title: "PortA", groupKey: `id:${ULID_A}`, order: 0, open: true, members: ["alpha"], sessions: [] },
        { title: "PortB", groupKey: `id:${ULID_B}`, order: 1, open: true, members: ["beta"], sessions: [] },
      ],
      decisions: [],
    });
    let resolveSlow!: (v: RightPanelSnapshot) => void;
    const out = new FakeTtyOut(120, 30);
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: initSnap,
      width: 40,
      side: "left",
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    let loadCount = 0;
    const refresher = new RightPanelSnapshotRefresher({
      initialSnapshot: initSnap,
      now: () => Date.now(),
      minIntervalMs: 0,
      load: () => {
        loadCount += 1;
        return new Promise<RightPanelSnapshot>((res) => {
          resolveSlow = res;
        });
      },
      onUpdate: (s) => panel.setSnapshot(s),
    });
    const staleRefresh = refresher.maybeRefresh(true);
    // Owner switches cleanly A -> B while request #1 is in flight, then refresher updates + resolves late!
    panel.handleInput("\t", { cliMouseEnabled: false });
    expect(panel.selectedScope()?.label).toBe("PortB");
    const snapMerged = buildRightPanelSnapshot({
      currentSessionId: "",
      groups: [
        { title: "PortA", groupKey: `id:${ULID_A}`, order: 0, open: true, members: ["alpha"], sessions: [] },
        { title: "PortB", groupKey: `id:${ULID_B}`, order: 1, open: true, members: ["beta"], sessions: [] },
      ],
      decisions: [
        { id: decBlockId, title: "Blocking A decision", kind: "decision", blocking: true, blockingState: "blocking", project: "alpha", workspace: "alpha" },
        { id: "dec-b", title: "Fresh B decision", kind: "decision", blocking: false, blockingState: "awaited", project: "beta", workspace: "beta" },
      ],
    });
    resolveSlow(snapMerged);
    await staleRefresh;
    expect(loadCount).toBe(1);
    expect(panel.selectedScope()?.label).toBe("PortB");
    const bView = [...paintedRows(out).values()].join("\n");
    expect(bView).toContain("Fresh B decision");
    expect(bView).not.toContain("Blocking A decision");
    // Stale late completion AFTER dispose must be completely ignored (`RightPanelSnapshotRefresher` gen guard).
    refresher.dispose();
    const afterDispose = refresher.maybeRefresh(true);
    expect(afterDispose).toBeUndefined();
  }, 20_000);

  it("Test 5 & Benchmark: renders adapted real config layout (prefixless + uint order, 37 projects, 23 pins), keeps <= 1s clickable with 0 Track calls before paint, <= 500ms Ctrl-\\, and keeps 1.1/2/3.1 guards intact", async () => {
    // Adapted from real config-snapshot.json: strip P<n> · prefixes and add `order` fields (input shuffled to verify `order` sort).
    const benchGroups = [
      {
        title: formatPortfolioDisplayTitle("P3 · Portfolio activités"),
        order: 3,
        open: true,
        projects: [
          "p12-abcdefghijkl",
          ...["architect", "conductor", "extraction", "infra", "infra-cdsha", "infra-job38", "infra-runjobfix", "infra-tls", "infra-uisha", "recette", "vues"].map((l) => `p12-abcdefghijkl/.lanes/${l}`),
          "p13",
          ...["archi", "jointures", "lot", "pv", "qa", "reglement", "socle", "zones"].map((l) => `p13/.lanes/${l}`),
          "p14", "p16-abc", "p17-abcde", "p18-abc/p18-abc", "pj",
        ],
        pinned: [
          { convId: "f0000000-0000-4000-8000-000000000480", label: "a09x" },
          { convId: "f0000000-0000-4000-8000-000000000485", label: "a10-abcd" },
          { convId: "f0000000-0000-4000-8000-000000000093", label: "p14" },
          { convId: "f0000000-0000-4000-8000-000000000549", label: "p16-abc" },
          { convId: "f0000000-0000-4000-8000-000000000686", label: "p17-abcde" },
          { convId: "f0000000-0000-4000-8000-000000000666", label: "a11-abc" },
          { convId: "f0000000-0000-4000-8000-000000000652", label: "pj" },
        ],
      },
      {
        title: formatPortfolioDisplayTitle("P0 · Transverse"),
        order: 0,
        permanent: true,
        open: true,
        projects: ["p46-abc", "ubuntu"],
        managerConvId: "f0000000-0000-4000-8000-000000000931",
        pinned: [
          { convId: "f0000000-0000-4000-8000-000000001074", label: "K8s" },
          { convId: "f0000000-0000-4000-8000-000000000931", label: "swarm" },
        ],
      },
      {
        title: formatPortfolioDisplayTitle("P4 · Client"),
        order: 4,
        open: true,
        projects: ["p20-abcdefghijklm"],
        pinned: [{ convId: "f0000000-0000-4000-8000-000000000291", label: "a12-abcdefgh" }],
      },
      {
        title: formatPortfolioDisplayTitle("P1 · Sentropic"),
        order: 1,
        open: true,
        projects: ["sentropic", "p01-abcdefghij", "h2a", "p02-abcdefghijklmnopqrs", "p03-abcd", "p04-abcd"],
        pinned: [
          { convId: "f0000000-0000-4000-8000-000000000149", label: "Sentropic" },
          { convId: "f0000000-0000-4000-8000-000000000821", label: "a01-abcd" },
          { convId: "f0000000-0000-4000-8000-000000000609", label: "h2a" },
          { convId: "f0000000-0000-4000-8000-000000001077", label: "a3" },
          { convId: "f0000000-0000-4000-8000-000000000279", label: "a04-ab" },
          { convId: "f0000000-0000-4000-8000-000000000367", label: "p04-abcd" },
        ],
      },
      {
        title: formatPortfolioDisplayTitle("P2 · Portfolio infra"),
        order: 2,
        open: true,
        projects: ["p05-abcdefghijklmno", "p06-a", "p07-abc", "p08-ab", "p09-abc", "p10-abcdefghi", "p11-abcd"],
        pinned: [
          { convId: "f0000000-0000-4000-8000-000000000505", label: "a05-abcdefgh" },
          { convId: "f0000000-0000-4000-8000-000000000937", label: "p06-a" },
          { convId: "f0000000-0000-4000-8000-000000000475", label: "p07-abc" },
          { convId: "f0000000-0000-4000-8000-000000000739", label: "a06-abcde" },
          { convId: "f0000000-0000-4000-8000-000000000405", label: "p09-abc" },
          { convId: "f0000000-0000-4000-8000-000000000208", label: "a07-abc" },
          { convId: "f0000000-0000-4000-8000-000000001005", label: "p11-abcd" },
        ],
      },
      {
        title: "Autres",
        order: 5,
        open: false,
        projects: ["p37-ab", "p38-a", "p39-abcdefg", "p40-abc", "p41-abcdefghijkl", "p42-abcdefgh"],
        pinned: [],
      },
      {
        title: "Inactifs",
        order: 6,
        open: false,
        projects: ["p15-a", "p21-abc", "p22-abcdefghi", "p23-abcdefghijklm", "p31-abcdefg", "p34", "p43-abcdefghi", "p44-abcdefghijk"],
      },
    ];

    const root = makeScratchDir("inc4-real-bench");
    const home = join(root, "home");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });
    writeFileSync(join(h2aRoot, "registry", "subagents.jsonl"), JSON.stringify({
      id: "claude:swarm:01~Arch",
      parentInstance: "claude:swarm:01",
      name: "architect",
      role: "archi",
      createdAt: new Date().toISOString(),
    }) + "\n");
    const nowIso = new Date().toISOString();
    const k8sConvId = "f0000000-0000-4000-8000-000000001074";
    const swarmConvId = "f0000000-0000-4000-8000-000000000931";
    mkdirSync(join(home, "src", "p46-abc"), { recursive: true });
    mkdirSync(join(home, "src", "ubuntu"), { recursive: true });
    writeFileSync(join(h2aRoot, "presence", "swarm.json"), JSON.stringify({
      sessionId: "swarm-live",
      instance: "claude:swarm:01",
      host: "claude",
      pid: process.pid,
      role: "conductor",
      startedAt: nowIso,
      heartbeatAt: nowIso,
      state: "live",
      launchContext: { nativePty: { session: "h2a-swarm" } },
    }));
    const regEntries: RegistryEntry[] = [
      {
        id: "h2a-K8s",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "p46-abc"),
        tmuxSession: "h2a-K8s",
        label: "K8s",
        convId: k8sConvId,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
        restorePolicy: "manual", // 3.1 stopped-by-owner preserved!
        restorePolicyUpdatedAt: nowIso,
      },
      {
        id: "h2a-swarm",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "ubuntu"),
        tmuxSession: "h2a-swarm",
        label: "swarm",
        convId: swarmConvId,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
    ];
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: regEntries }, null, 2));

    const normalizedLayout = normalizeLayoutConfig({
      panelSide: "left",
      maxAgeHours: 240,
      maxPerWindow: 30,
      sharedWindows: 2,
      multiSessionDefault: 1,
      groups: benchGroups as never,
    });
    const cfgObj: RemoteCliConfig = { layout: normalizedLayout as never };

    let trackCallsBeforePaint = 0;
    let firstPaintMs: number | undefined;
    let clickableMs: number | undefined;
    let detachSentMs: number | undefined;
    const execCalls: string[][] = [];
    const cards: string[] = [];
    const outer = new XtermTerminal({ cols: 120, rows: 90, scrollback: 0, allowProposedApi: true });
    const stdin = new FakeInput();
    const t0 = performance.now();
    const chunks: string[] = [];

    let renderedLive = "";
    let renderedTracking = "";
    // #793/R6: readiness observer registered before any activation is
    // requested (the station cannot run before `runStation` below).
    type InputReady = Extract<StationEvent, { type: "input-ready" }>;
    const inputReadyEvents: InputReady[] = [];
    const inputReadyWaiters: Array<{ afterEpoch: number; resolve: (event: InputReady) => void }> = [];
    const nextInputReady = (afterEpoch: number): Promise<InputReady> =>
      new Promise((resolve, reject) => {
        const found = inputReadyEvents.find((event) => event.epoch > afterEpoch);
        if (found) {
          resolve(found);
          return;
        }
        const timer = setTimeout(() => reject(new Error(`no input-ready event after epoch ${afterEpoch}`)), 5_000);
        inputReadyWaiters.push({
          afterEpoch,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        });
      });
    let resolveSuivi: (() => void) | undefined;
    let suiviResolved = false;
    let suiviArmed = false;
    const suiviRendered = new Promise<void>((resolve) => {
      resolveSuivi = resolve;
    });
    const captureFrame = (): Promise<string> =>
      new Promise<string>((r) => {
        outer.write("", () => {
          r(
            Array.from({ length: 90 }, (_, y) =>
              outer.buffer.active.getLine(y)?.translateToString(false, 0, 36) ?? "",
            ).join("\n"),
          );
        });
      });

    const stdout = {
      columns: 120,
      rows: 90,
      isTTY: true,
      write(chunk: string) {
        const str = String(chunk);
        chunks.push(str);
        outer.write(str);
        const plain = stripAnsi(str);
        if (suiviArmed && !suiviResolved && plain.includes("[Suivi]")) {
          suiviResolved = true;
          resolveSuivi?.();
        }
        if (firstPaintMs === undefined && plain.includes("Transverse") && plain.includes("Inactifs")) {
          firstPaintMs = performance.now() - t0;
          expect(trackCallsBeforePaint).toBe(0);
          expect(execCalls).toEqual([]);
          // Click K8s (stopped-by-owner -> card, 0 launch) & toggle Tracking/Décisions -> clickable <= 1s!
          setImmediate(() => {
            void (async () => {
              renderedLive = await captureFrame();
              const k8sIdx = renderedLive.split("\n").findIndex((l) => l.includes("K8s"));
              expect(k8sIdx).toBeGreaterThanOrEqual(0);
              const k8sRow = k8sIdx + 1;
              const epochBeforeClick = inputReadyEvents.at(-1)?.epoch ?? 0;
              stdin.emit("data", Buffer.from(`\x1b[<0;12;${k8sRow}M\x1b[<0;12;${k8sRow}m`));
              clickableMs = performance.now() - t0;
              // #793/R6: await readiness for this activation epoch (never a
              // sleep, never a retry), then verify the expected selected
              // view — the stopped-by-owner card for the clicked row.
              const ready = await nextInputReady(epochBeforeClick);
              expect(ready.epoch).toBeGreaterThan(epochBeforeClick);
              expect(cards.some((c) => c.includes("K8s") && c.includes("arrêt manuel"))).toBe(true);
              suiviArmed = true;
              stdin.emit("data", Buffer.from("\r"));
              stdin.emit("data", Buffer.from("/t"));
              await suiviRendered;
              renderedTracking = await captureFrame();
              stdin.emit("data", Buffer.from("/d"));
              detachSentMs = performance.now() - t0;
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
        panel: {
          side: "left",
          // 35 columns of content plus the vertical separator (inc5-4 B).
          width: 37,
          progressive: true,
          snapshotOptions: {
            home,
            config: cfgObj,
            registryPath,
            h2aRoot,
            env: {},
            trackCache: {
              readDecisions: async () => {
                if (firstPaintMs === undefined) trackCallsBeforePaint += 1;
                return { degraded: false, decisions: [], attributions: [] };
              },
              readTrackingItems: async () => {
                if (firstPaintMs === undefined) trackCallsBeforePaint += 1;
                return { degraded: false, items: [] };
              },
            } as never,
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () =>
            Math.round(performance.now() - t0),
          ),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "card") cards.push(ev.text);
          if (ev.type === "input-ready") {
            inputReadyEvents.push(ev);
            for (const waiter of inputReadyWaiters.splice(0)) {
              if (ev.epoch > waiter.afterEpoch) waiter.resolve(ev);
            }
          }
        },
      },
    );
    const totalMs = performance.now() - t0;
    const ctrlBackslashMs = detachSentMs !== undefined ? totalMs - detachSentMs : 9999;

    expect(exitCode).toBe(0);
    expect(firstPaintMs).toBeDefined();
    expect(firstPaintMs!).toBeLessThanOrEqual(1_000);
    expect(clickableMs).toBeDefined();
    expect(clickableMs!).toBeLessThanOrEqual(1_000);
    expect(ctrlBackslashMs).toBeLessThanOrEqual(500);
    expect(trackCallsBeforePaint).toBe(0);
    expect(execCalls).toEqual([]);

    outer.dispose();

    expect(renderedLive).toContain("Transverse");
    expect(renderedLive).toContain("Sentropic");
    expect(renderedLive).toContain("Portfolio infra");
    expect(renderedLive).toContain("Inactifs");
    expect(renderedLive).not.toContain("P0 ·");
    expect(renderedLive).not.toContain("P1 ·");
    expect(renderedLive).toContain("p46-abc");
    // The stopped conductor appears on the repo row with a white square.
    expect(renderedLive).toMatch(/^\s+[^\n]+■ *$/mu);
    expect(renderedLive).not.toContain("[arrêt manuel]");
    expect(renderedLive).toContain("ubuntu");
    expect(renderedTracking).toContain("[Suivi]");
    expect(cards.some((c) => c.includes("K8s") && c.includes("arrêt manuel"))).toBe(true);
    expect(checkSubagentRevocationFresh).toBeTypeOf("function");
  }, 15_000);

  it("Test 6 (Neon a/b/c): hierarchy under workspace, roles from managers/portfolios.json (h2a/a02-ab), no ellipsis at 120 cols", async () => {
    // Frozen in-repo snapshot of the owner portfolios.json (never the live file).
    const portfoliosPath = OWNER_PORTFOLIOS_JSON;
    const portfoliosRaw = readFileSync(portfoliosPath, "utf8");
    const portfolios = JSON.parse(portfoliosRaw) as {
      portfolios: Array<{ workspaces: Array<{ project: string; conductor: string; convId?: string }> }>;
    };
    let h2aConductor: string | undefined;
    let h2aConvId: string | undefined;
    for (const pf of portfolios.portfolios) {
      for (const w of pf.workspaces ?? []) {
        if (w.project === "h2a") {
          h2aConductor = w.conductor;
          h2aConvId = w.convId;
        }
      }
    }
    expect(h2aConductor).toBe("a02-ab");
    expect(h2aConvId).toBe("f0000000-0000-4000-8000-000000000609");

    const root = makeScratchDir("inc4-neon-abc");
    const home = join(root, "home");
    mkdirSync(join(home, "src"), { recursive: true });
    // The conductor roles come from <home>/src/ubuntu/portfolios/portfolios.json.
    mkdirSync(join(home, "src", "ubuntu", "portfolios"), { recursive: true });
    writeFileSync(join(home, "src", "ubuntu", "portfolios", "portfolios.json"), portfoliosRaw);

    const group = {
      title: "Sentropic",
      order: 1,
      open: true,
      projects: ["sentropic", "p01-abcdefghij", "h2a", "p02-abcdefghijklmnopqrs", "p03-abcd", "p04-abcd"],
      managers: [
        {
          tenantId: "t",
          agentRef: h2aConvId,
          roleRef: "conductor",
          assignmentRef: "assign-h2a",
          targetWorkspaceId: "h2a",
          pinned: true,
          restoreTarget: { workspaceId: "h2a", scopeRef: "scope-h2a" },
        },
        {
          tenantId: "t",
          agentRef: "builder-conv",
          roleRef: "builder",
          assignmentRef: "assign-builder",
          targetWorkspaceId: "sentropic",
          pinned: true,
          restoreTarget: { workspaceId: "sentropic", scopeRef: "scope-sentropic" },
        },
      ],
      pinned: [
        { convId: h2aConvId, label: "h2a" },
        { convId: "builder-conv", label: "Sentropic" },
        { convId: "f0000000-0000-4000-8000-000000000149", label: "Sentropic-2" },
      ],
    };

    const roles = buildManagerRoleMaps([group] as never);
    expect(roles.roleByConvId.get(h2aConvId!)).toBe("conductor");
    expect(roles.roleByConvId.get("builder-conv")).toBe("builder");

    const { pinned } = resolvePinnedRowsForGroup({
      group: group as never,
      home,
      registryEntries: [],
      ...roles,
    });
    expect(pinned.length).toBe(3);
    const h2aPin = pinned.find((p) => p.convId === h2aConvId)!;
    expect(h2aPin.project).toBe("h2a");
    expect(h2aPin.workspace).toBe("h2a");
    expect(h2aPin.role).toBe("conductor");
    const builderPin = pinned.find((p) => p.convId === "builder-conv")!;
    expect(builderPin.role).toBe("builder");
    expect(builderPin.project).toBe("sentropic");
    expect(builderPin.workspace).toBe("sentropic");

    const multiGroup = {
      title: "Portfolio infra",
      order: 2,
      open: true,
      projects: ["p05-abcdefghijklmno", "p06-a", "p07-abc", "p08-ab", "p09-abc", "p10-abcdefghi", "p11-abcd"],
      pinned: [
        { convId: "f0000000-0000-4000-8000-000000000505", label: "a05-abcdefgh" },
        { convId: "f0000000-0000-4000-8000-000000000937", label: "p06-a" },
        { convId: "f0000000-0000-4000-8000-000000000475", label: "p07-abc" },
        { convId: "f0000000-0000-4000-8000-000000000739", label: "a06-abcde" },
      ],
    };
    const { pinned: multiPinned } = resolvePinnedRowsForGroup({
      group: multiGroup as never,
      home,
      registryEntries: [],
    });
    for (const pin of multiPinned) {
      expect(pin.project).toBeDefined();
      expect(pin.workspace).toBeDefined();
      expect(pin.role).toBe("conductor");
    }
    expect(multiPinned.find((p) => p.label === "a06-abcde")?.project).toBe("p08-ab");
    expect(multiPinned.find((p) => p.label === "a06-abcde")?.workspace).toBe("p08-ab");

    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-p08-ab",
      groups: [
        {
          title: "Portfolio infra",
          groupKey: `id:${ULID_C}`,
          order: 0,
          open: true,
          members: ["p08-ab", "p06-a"],
          sessions: [],
          pinned: multiPinned
            .filter((p) => p.project === "p08-ab" || p.project === "p06-a")
            .map((p) => ({
              convId: p.convId,
              label: p.label,
              ...(p.role ? { role: p.role } : {}),
              ...(p.project ? { project: p.project } : {}),
              ...(p.workspace ? { workspace: p.workspace } : {}),
            })),
        },
      ],
      decisions: [
        {
          id: "dec-block",
          title: "Valider migration",
          kind: "decision",
          outcome: "pending",
          blocking: true,
          blockingState: "blocking",
          project: "p08-ab",
          workspace: "p08-ab",
          sessionId: "f0000000-0000-4000-8000-000000000739",
        },
      ],
    });
    const out120 = new FakeTtyOut(120, 30);
    const panel120 = new RightPanelController({
      stdout: out120 as unknown as NodeJS.WriteStream,
      snapshot: snap,
      autoWidth: true,
      side: "left",
      consultationMode: true,
      isStatusBarActive: () => false,
    });
    panel120.setOpen(true, { focus: true });
    panel120.paint();
    const text120 = [...paintedRows(out120).values()].join("\n");
    expect(text120).toContain("p08-ab");
    expect(text120).not.toContain("conductor ·");
    expect(text120).toContain("a06-abcde");
    expect(text120).not.toContain("o…");
    expect(text120).toContain("p06-a");
    const treeAgentLines = text120
      .split("\n")
      .filter((l) => l.includes("p08-ab") || l.includes("p06-a") || l.includes("schema-migrator"));
    expect(treeAgentLines.length).toBeGreaterThan(0);
    for (const line of treeAgentLines) {
      expect(line.startsWith(" ") || line.startsWith("▾") || line.trimStart().startsWith("▸")).toBe(true);
      expect(line.startsWith("[")).toBe(false);
    }
  });
});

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
  buildManagerRoleByConvId,
  resolvePanelLayout,
  resolvePinnedRowsForGroup,
} from "./right-panel-snapshot.js";
import { runStation, type StationHostClient } from "./station.js";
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
  it("keeps the role separator at minimum width with a monochrome decision marker", () => {
    const out = new FakeTtyOut(120, 24);
    const panel = new RightPanelController({
      stdout: out,
      side: "left",
      width: 20,
      showPortfolios: true,
      monochrome: true,
      snapshot: buildRightPanelSnapshot({
        currentSessionId: "",
        groups: [{ title: "Sentropic", open: true, sessions: [{
          id: "agent-id", label: "sentropic-apps", project: "sentropic-apps",
          role: "conductor", status: "running",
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
    expect(paintedRows(out).get(rowOf(out, "conductor · "))).toContain("✖");
  });

  it.each([32, 44, 60])("keeps provenance below the tree and spaces role labels at %i columns", (width) => {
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
            title: "Sentropic",
            open: true,
            sessions: [{
              id: "parent",
              label: "stp-apps",
              project: "sentropic-apps",
              role: "conductor",
              status: "running",
              controlledElsewhere: true,
              delegatedDegraded: true,
              delegatedDegradedReason: reason,
              delegatedChildren: [
                { id: "one", label: "fable-plan-review-with-a-long-name", role: "reviewer",
                  tool: "codex", state: "registered", origin: "mcp:h2a_run" },
                { id: "two", label: "sol-v0-final", role: "agent",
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
    const start = out.chunks.length;
    panel.handleInput("\x1b[<0;9;3M", { cliMouseEnabled: false });
    const foldRow = rowOf(out, "conductor · stp-apps");
    expect(paintedRows(out).get(1)?.trim()).toBe("Portefeuilles");
    expect(out.chunks.slice(start).join("")).not.toContain(reason);
    expect(out.text()).toContain("\x1b[2m" + (width <= 34 ? "  " : "    ") + "▸ conductor · stp-apps");

    panel.handleInput(`\x1b[<0;${width <= 34 ? 3 : 5};${foldRow}M`, { cliMouseEnabled: false });
    const rows = paintedRows(out);
    expect(rows.get(foldRow)).toMatch(/▾ conductor · stp-apps\s+●/);
    const modeRow = panel.viewFooterRow()!;
    expect([...rows].find(([, line]) => line.includes(reason))?.[0]).toBeGreaterThan(modeRow);
    expect(rows.get(foldRow + 1)).toContain("reviewer · fable");
    if (width <= 44) expect(rows.get(foldRow + 1)).toContain("…");
    expect(rows.get(foldRow + 2)?.trimStart()).toMatch(/^sol-v0-final\s/);
    expect([...rows.values()].join("\n")).not.toMatch(/deleg \?|\(\?\)|\+\?\)|\[ailleurs\]/);
  });

  it("keeps full labels aligned and anchors a clicked chevron after scrolling", () => {
    const out = new FakeTtyOut(120, 18);
    const groups = Array.from({ length: 16 }, (_, index) => ({
      title: `P${index}`,
      open: true,
      sessions: [{
        id: `s${index}`,
        label: index === 14 ? "Sentropic" : index === 15 ? "stp-apps" : `s${index}`,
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
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    for (let index = 0; index < 20; index++) panel.handleInput("\x1b[<65;4;6M", { cliMouseEnabled: false });
    expect(panel.reservedCols()).toBe(44);
    const row = rowOf(out, "conductor · stp-apps");
    const folded = paintedRows(out).get(row)!;
    const leaf = paintedRows(out).get(rowOf(out, "conductor · Sentropic"))!;
    expect(leaf.indexOf("conductor")).toBe(folded.indexOf("conductor"));
    expect(folded).toContain("stp-apps (1)");
    expect(folded).not.toContain("ailleurs");
    expect(leaf).not.toContain("ailleurs");
    expect(out.text()).not.toContain("worker-from-MCP");
    const click = panel.handleInput(`\x1b[<0;5;${row}M\x1b[<0;5;${row}m`, { cliMouseEnabled: false });
    expect(click.actions).toEqual([expect.objectContaining({ type: "toggle-delegated-expander" })]);
    expect(paintedRows(out).get(rowOf(out, "conductor · stp-apps"))).toContain("▾");
    for (let index = 0; index < 2; index++) panel.handleInput("\x1b[<65;4;6M", { cliMouseEnabled: false });
    expect(paintedRows(out).get(rowOf(out, "worker-from-MCP"))).toContain("builder");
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
          title: "P2 · SENT-tech infra",
          groupKey: `id:${ULID_C}`,
          groupId: ULID_C,
          order: 2,
          isConfiguredGroup: true,
          open: true,
          members: ["opendb"],
          sessions: [{ id: "s-opendb", label: "opendb-d1", role: "conductor", project: "opendb", workspace: "opendb", status: "running" }],
        },
        {
          title: "P0 · Transverse",
          groupKey: `id:${ULID_A}`,
          groupId: ULID_A,
          permanent: true,
          order: 0,
          isConfiguredGroup: true,
          open: true,
          members: ["poc-k8s"],
          sessions: [{ id: "s-k8s", label: "K8s", role: "agent", project: "poc-k8s", workspace: "poc-k8s", status: "running" }],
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
    expect(joined).toContain("▾ SENT-tech infra");
    expect(joined).toContain("▸ Inactifs");
    expect(joined).not.toContain("P0 ·");
    expect(joined).not.toContain("P2 ·");
    expect(joined).not.toContain("Transverse (");
    expect(joined).not.toContain("hidden-inactifs");
    expect(joined).not.toContain("hidden-homonym");

    // Verify ascending `order`: Transverse (0) < Empty Open Portfolio (1) < SENT-tech infra (2) < infra (3) < infra (4) < Inactifs (5)
    expect(joined.indexOf("▾ Transverse")).toBeLessThan(joined.indexOf("▾ Empty Open Portfolio"));
    expect(joined.indexOf("▾ Empty Open Portfolio")).toBeLessThan(joined.indexOf("▾ SENT-tech infra"));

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

  it("Test 2: renders 4-level hierarchy, role next to agent/subagent (default 'agent'), workspace normalization (.lanes/*, matchID/matchID, repo-less), folded subagents (0 launch), and ellipsizes long 80-char titles at <=32 cols", async () => {
    expect(formatWorkspaceRepoName("radar-immobilier/.lanes/architect")).toBe("radar-immobilier");
    expect(formatWorkspaceRepoName("/home/owner/src/geo/.worktrees/feature-1")).toBe("geo");
    expect(formatWorkspaceRepoName("matchID/matchID")).toBe("matchID");
    expect(formatWorkspaceRepoName("notes-perso")).toBe("notes-perso");

    const longTitle = "Refactor-authentication-session-pipeline-with-extended-diagnostic-metrics-v99-long";
    expect(longTitle.length).toBeGreaterThanOrEqual(80);

    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-cond",
      groups: [
        {
          title: "SENT-tech infra",
          groupKey: `id:${ULID_C}`,
          order: 0,
          open: true,
          members: ["opendb", "notes-perso"],
          sessions: [
            {
              id: "s-cond",
              label: longTitle,
              role: "conductor",
              project: "opendb",
              workspace: formatWorkspaceRepoName("opendb/.lanes/conductor"),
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
      for (const line of xLines.slice(0, 29)) {
        expect(panelDisplayColumns(line)).toBe(expectedPanelWidth);
      }

      const panelText = xLines.join("\n");
      // 4 levels visible cleanly (subagents folded initially)
      expect(panelText).toContain("▾ SENT-tech infra");
      expect(panelText).toContain("▾ opendb");
      expect(panelText).toContain("▸ conductor");
      expect(panelText).toContain("▾ notes-perso");
      expect(panelText).toContain("agent");
      expect(panelText).not.toContain("unannotated-worker");
      expect(panelText).toContain("[Décisions]");
      expect(panelText).toContain("Suivi");

      // Unfold subagents cleanly via Space (read-only toggle: ZERO launches)
      const mark = out.chunks.length;
      const expandRes = panel.handleInput(" ", { cliMouseEnabled: false });
      expect(expandRes.actions).toEqual([
        { type: "toggle-delegated-expander", sessionId: "s-cond", expanded: true },
      ]);
      const expandedLines = [...paintedRows(out, mark).values()].map((l) => l.trimEnd());
      const expandedText = expandedLines.join("\n");
      expect(expandedText).toContain("▾ conductor");
      expect(expandedText).toContain("builder");
      expect(expandedText).toContain("agent");
      expect(expandedText).toContain("unannotated-worker");
      // Every expanded line stays strictly inside panel width even with 80-char long titles
      for (const line of expandedLines) {
        expect(panelDisplayColumns(line)).toBeLessThanOrEqual(expectedPanelWidth);
      }
      if (totalCols === 80) {
        // Role ("conductor", "builder") and workspace ("opendb") stay readable even at 32 cols!
        expect(expandedText).toContain("opendb");
        expect(expandedText).toContain("conductor");
        expect(expandedText).toContain("builder");
        expect(expandedText).toContain("…");
      }
    }
  });

  it("Test 3 & 4: scopes Décisions and Tracking across Portfolio/Workspace/Agent/Subagent, qualifies Blocking (red) vs Awaited (yellow) & monochrome, preserves tree selection on /d <-> /t, and distinguishes empty vs Indisponible", () => {
    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-cond",
      groups: [
        {
          title: "SENT-tech infra",
          groupKey: `id:${ULID_C}`,
          order: 0,
          open: true,
          members: ["opendb", "surch", "ws-only-track"],
          sessions: [
            {
              id: "s-cond",
              label: "opendb-d1",
              role: "conductor",
              project: "opendb",
              workspace: "opendb",
              status: "blocked",
              delegatedChildren: [
                { id: "sub-1", label: "schema-migrator", role: "builder", state: "running", origin: "cli:h2a-delegate" },
              ],
            },
            {
              id: "s-surch",
              label: "surch-worker",
              role: "archi",
              project: "surch",
              workspace: "surch",
              status: "failed", // failed agent WITHOUT open decision -> no Bloquante/Attendue pill!
            },
          ],
        },
        {
          title: "Airbus",
          groupKey: `id:${ULID_A}`,
          order: 1,
          open: true,
          members: ["airbus-activities"],
          sessions: [
            {
              id: "s-airbus",
              label: "ab-assistant",
              role: "agent",
              project: "airbus-activities",
              workspace: "airbus-activities",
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
          project: "opendb",
          workspace: "opendb",
          sessionId: "s-cond",
        },
        {
          id: "dec-await",
          title: "Choisir index B-tree",
          kind: "decision",
          outcome: "pending",
          blocking: false,
          blockingState: "awaited",
          project: "opendb",
          workspace: "opendb",
          sessionId: "sub-1",
        },
        {
          id: "dec-other-tenant",
          title: "Secret Airbus Decision",
          kind: "decision",
          outcome: "pending",
          blocking: true,
          blockingState: "blocking",
          project: "airbus-activities",
          workspace: "airbus-activities",
          sessionId: "s-airbus",
        },
      ],
      decisionsDegraded: [{ project: "broken-repo", trackDir: "/nonexistent/.track", reason: "ENOENT" }],
      trackItems: [
        {
          id: "itm-opendb",
          title: "Migration SQL v2",
          status: "active",
          realization: "in-progress",
          stage: "L1",
          project: "opendb",
          workspace: "opendb",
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
          id: "itm-airbus",
          title: "Airbus Secret Item",
          status: "blocked",
          realization: "blocked",
          stage: "L3",
          project: "airbus-activities",
          workspace: "airbus-activities",
          actorIds: ["s-airbus"],
        },
      ],
      trackDegraded: [{ project: "surch", trackDir: "/broken/.track", reason: "corrupt" }],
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

    // Color ANSI present: red for blocking, yellow for awaited; Airbus decision strictly excluded by tenant scope!
    expect(firstRaw).toContain("\x1b[31m✖ Bloquante");
    expect(firstRaw).toContain("\x1b[33m● Attendue");
    expect(firstPlain).toContain("Valider schéma Postgres");
    expect(firstPlain).not.toContain("Secret Airbus Decision");
    expect(firstPlain).not.toContain("Indisponible (broken-repo)"); // belongs to neither SENT-tech infra nor opendb!

    // Failed agent WITHOUT decision (`surch-worker`) must NOT be decorated as Bloquante/Attendue
    const surchRow = [...paintedRows(out).values()].find((r) => r.includes("surch-worker")) ?? "";
    expect(surchRow).toContain("archi · surch-worker");
    expect(surchRow).not.toContain("Bloquante");
    expect(surchRow).not.toContain("Attendue");

    // Workspace WITH Track item and 0 agents (`ws-only-track`) appears under SENT-tech infra!
    expect(firstPlain).toContain("▾ ws-only-track");

    // Toggle /d <-> /t via keyboard AND click while preserving tree selection on `opendb-d1` (`s-cond`).
    expect(panel.selectedScope()?.id).toBe("s-cond");
    let mark = out.chunks.length;
    panel.handleInput("/t", { cliMouseEnabled: false });
    expect(panel.selectedScope()?.id).toBe("s-cond");
    const trkAgentText = [...paintedRows(out, mark).values()].join("\n");
    expect(trkAgentText).toContain("Migration SQL v2");
    expect(trkAgentText).not.toContain("Airbus Secret Item");

    // Click workspace `ws-only-track` -> Tracking shows its Track item & 0 Airbus leakage!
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

    // Click `surch` workspace -> trackDegraded says `Indisponible (surch)` on Tracking!
    const surchWsRow = rowOf(out, "▾ surch");
    panel.handleInput(`\x1b[<0;12;${surchWsRow}M`, { cliMouseEnabled: false });
    mark = out.chunks.length;
    panel.handleInput("/t", { cliMouseEnabled: false });
    const surchTrackText = [...paintedRows(out, mark).values()].join("\n");
    expect(surchTrackText).toContain("Indisponible (surch)");

    // Monochrome mode preserves text distinction (`✖ Bloquante` vs `● Attendue`) with zero red/yellow SGR!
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
    expect(stripAnsi(monoOut.text())).toContain("✖ Bloquante");
    expect(stripAnsi(monoOut.text())).toContain("● Attendue");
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
        title: formatPortfolioDisplayTitle("P3 · SENT-tech activités"),
        order: 3,
        open: true,
        projects: [
          "radar-immobilier",
          ...["architect", "conductor", "extraction", "infra", "infra-cdsha", "infra-job38", "infra-runjobfix", "infra-tls", "infra-uisha", "recette", "vues"].map((l) => `radar-immobilier/.lanes/${l}`),
          "geo",
          ...["archi", "jointures", "lot", "pv", "qa", "reglement", "socle", "zones"].map((l) => `geo/.lanes/${l}`),
          "tkm", "dev-mtl", "influence", "matchID/matchID", "ax",
        ],
        pinned: [
          { convId: "6f96395b-9d47-4d92-bd2f-314d91f89e6f", label: "Immo" },
          { convId: "70bd4185-531d-4669-b520-30a2a7c6270a", label: "geo-cond" },
          { convId: "14b95704-e508-426c-a8fe-b6bd698635af", label: "tkm" },
          { convId: "84280617-f879-4254-adc8-7cb799b0cc15", label: "dev-mtl" },
          { convId: "9f7dc0e3-5a26-4e95-ac09-cff8a5c4aca2", label: "influence" },
          { convId: "9a321807-6a6e-4bd7-979f-9e5259d5ef5b", label: "matchid" },
          { convId: "96f36cb6-589e-4aea-8c54-ed0dc8345368", label: "ax" },
        ],
      },
      {
        title: formatPortfolioDisplayTitle("P0 · Transverse"),
        order: 0,
        permanent: true,
        open: true,
        projects: ["poc-k8s", "ubuntu"],
        managerConvId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b",
        pinned: [
          { convId: "fc703350-bfba-4a32-97bf-ce7041335aba", label: "K8s" },
          { convId: "d57bbc1e-26bc-4d40-b785-41d5d425db8b", label: "swarm" },
        ],
      },
      {
        title: formatPortfolioDisplayTitle("P4 · Airbus"),
        order: 4,
        open: true,
        projects: ["airbus-activities"],
        pinned: [{ convId: "44e0aefe-2e66-4b60-b066-b7d4733ff35a", label: "ab-assistant" }],
      },
      {
        title: formatPortfolioDisplayTitle("P1 · Sentropic"),
        order: 1,
        open: true,
        projects: ["sentropic", "sentropic-apps", "h2a", "sent-tech-design-system", "graphify", "sentbase"],
        pinned: [
          { convId: "21fe3355-ad7d-4071-a387-d54f58576693", label: "Sentropic" },
          { convId: "bca01214-55f4-4ac1-912c-b5e57e389145", label: "stp-apps" },
          { convId: "902cb8f7-eb8e-4897-9640-8b9653fc7d0e", label: "h2a" },
          { convId: "fe9b0873-fc2a-40be-844a-6728d7f3f06f", label: "ds" },
          { convId: "4261c758-ac4a-4087-a849-6c270cd7870c", label: "engram" },
          { convId: "554a8f05-ba98-4adf-b37d-806b300675fb", label: "sentbase" },
        ],
      },
      {
        title: formatPortfolioDisplayTitle("P2 · SENT-tech infra"),
        order: 2,
        open: true,
        projects: ["sent-tech-assistant", "surch", "openerp", "opendb", "graphlm", "sentech-forge", "mcp-wave"],
        pinned: [
          { convId: "76dac268-4ddf-4860-8069-c011808d81f8", label: "st-assistant" },
          { convId: "d622deff-8e7a-4700-9f36-6a5101de3304", label: "surch" },
          { convId: "6e632a98-33b8-4ba4-800f-cd73ce0c3f07", label: "openerp" },
          { convId: "a9963a9c-1bf6-478e-a064-82b67bf0a262", label: "opendb-d1" },
          { convId: "5ce42021-f912-4764-9551-94cbb18f816f", label: "graphlm" },
          { convId: "334f095e-0b0b-4b98-b7d8-d6018e3c5eb6", label: "website" },
          { convId: "e7731dc5-26b8-4fce-b137-874d4caad387", label: "mcp-wave" },
        ],
      },
      {
        title: "Autres",
        order: 5,
        open: false,
        projects: ["cam-ai", "ia-iq", "agent-stats", "monitor", "spa-transpose-cv", "nc-fullstack"],
        pinned: [],
      },
      {
        title: "Inactifs",
        order: 6,
        open: false,
        projects: ["ellio", "aclp-am", "airbus-laptop", "airbus-genair-d2d", "bpmn-canvas", "kvm", "pokemon-cards", "previsecours.fr"],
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
    const k8sConvId = "fc703350-bfba-4a32-97bf-ce7041335aba";
    const swarmConvId = "d57bbc1e-26bc-4d40-b785-41d5d425db8b";
    mkdirSync(join(home, "src", "poc-k8s"), { recursive: true });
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
        cwd: join(home, "src", "poc-k8s"),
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
              stdin.emit("data", Buffer.from(`\x1b[<0;12;${k8sRow}M\x1b[<0;12;${k8sRow}m`));
              clickableMs = performance.now() - t0;
              await new Promise((r) => setTimeout(r, 20));
              stdin.emit("data", Buffer.from("\r"));
              stdin.emit("data", Buffer.from("/t"));
              await new Promise((r) => setTimeout(r, 20));
              renderedTracking = await captureFrame();
              stdin.emit("data", Buffer.from("/d"));
              await new Promise((r) => setTimeout(r, 20));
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
    expect(renderedLive).toContain("SENT-tech infra");
    expect(renderedLive).toContain("Inactifs");
    expect(renderedLive).not.toContain("P0 ·");
    expect(renderedLive).not.toContain("P1 ·");
    expect(renderedLive).toContain("poc-k8s");
    expect(renderedLive).toContain("arrêt manuel");
    expect(renderedLive).toContain("ubuntu");
    expect(renderedLive).toContain("conductor");
    expect(renderedTracking).toContain("[Suivi]");
    expect(cards.some((c) => c.includes("K8s") && c.includes("arrêt manuel"))).toBe(true);
    expect(checkSubagentRevocationFresh).toBeTypeOf("function");
  }, 15_000);

  it("Test 6 (Neon a/b/c): hierarchy under workspace, roles from managers/portfolios.json (h2a/h-cond), no ellipsis at 120 cols", async () => {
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
    expect(h2aConductor).toBe("h-cond");
    expect(h2aConvId).toBe("902cb8f7-eb8e-4897-9640-8b9653fc7d0e");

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
      projects: ["sentropic", "sentropic-apps", "h2a", "sent-tech-design-system", "graphify", "sentbase"],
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
        { convId: "21fe3355-ad7d-4071-a387-d54f58576693", label: "Sentropic-2" },
      ],
    };

    const roles = buildManagerRoleByConvId([group] as never);
    expect(roles.get(h2aConvId!)).toBe("conductor");
    expect(roles.get("builder-conv")).toBe("builder");

    const { pinned } = resolvePinnedRowsForGroup({
      group: group as never,
      home,
      registryEntries: [],
      roleByConvId: roles,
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
      title: "SENT-tech infra",
      order: 2,
      open: true,
      projects: ["sent-tech-assistant", "surch", "openerp", "opendb", "graphlm", "sentech-forge", "mcp-wave"],
      pinned: [
        { convId: "76dac268-4ddf-4860-8069-c011808d81f8", label: "st-assistant" },
        { convId: "d622deff-8e7a-4700-9f36-6a5101de3304", label: "surch" },
        { convId: "6e632a98-33b8-4ba4-800f-cd73ce0c3f07", label: "openerp" },
        { convId: "a9963a9c-1bf6-478e-a064-82b67bf0a262", label: "opendb-d1" },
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
    expect(multiPinned.find((p) => p.label === "opendb-d1")?.project).toBe("opendb");
    expect(multiPinned.find((p) => p.label === "opendb-d1")?.workspace).toBe("opendb");

    const snap = buildRightPanelSnapshot({
      currentSessionId: "s-opendb",
      groups: [
        {
          title: "SENT-tech infra",
          groupKey: `id:${ULID_C}`,
          order: 0,
          open: true,
          members: ["opendb", "surch"],
          sessions: [],
          pinned: multiPinned
            .filter((p) => p.project === "opendb" || p.project === "surch")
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
          project: "opendb",
          workspace: "opendb",
          sessionId: "a9963a9c-1bf6-478e-a064-82b67bf0a262",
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
    expect(text120).toContain("▾ opendb");
    expect(text120).toContain("conductor");
    expect(text120).toContain("opendb-d1");
    expect(text120).not.toContain("o…");
    expect(text120).toContain("▾ surch");
    const treeAgentLines = text120
      .split("\n")
      .filter((l) => l.includes("conductor") || l.includes("builder") || l.includes("agent"));
    expect(treeAgentLines.length).toBeGreaterThan(0);
    for (const line of treeAgentLines) {
      expect(line.startsWith(" ") || line.startsWith("▾") || line.trimStart().startsWith("▸")).toBe(true);
      expect(line.startsWith("[")).toBe(false);
    }
  });
});

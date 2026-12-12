/**
 * The pane lists EVERY live session of a workspace, attached or not
 * (owner report: a fresh portfolio showed its workspace as empty while its
 * conductor ran detached under `h2a run claude <ws> --name <n> --no-attach`).
 *
 * Fixtures are synthetic: throwaway HOME under `.tmp/`, invented names, no
 * conversation id, a fake native inventory. Zero launch, zero keystroke.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RemoteCliConfig } from "../config.js";
import type { RegistryEntry } from "../registry.js";
import type { NativeTerminalClient } from "./client.js";
import type { NativeInventory } from "./fleet.js";
import type { NativeTerminalSessionState } from "./host.js";
import { RightPanelController, buildRightPanelSnapshot } from "./right-panel.js";
import { RightPanelSnapshotRefresher, buildLiveRightPanelSnapshot, resolveUnmanagedRows } from "./right-panel-snapshot.js";
import { agentCliOfArgv, isUnmanagedSessionId, type UnmanagedSessionProbe } from "./unmanaged-sessions.js";
import { paneLaneIdentifiers } from "../pane-core/sessions.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeHome(prefix: string): string {
  const base = join(process.cwd(), ".tmp", "pane-unattached-tests");
  mkdirSync(base, { recursive: true });
  const dir = join(base, `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function nativeState(id: string, overrides: Partial<NativeTerminalSessionState> = {}): NativeTerminalSessionState & { socketPath: string } {
  return {
    id,
    generation: "gen-1",
    incarnation: `inc-${id}`,
    pid: 51_000,
    status: "running",
    latestSeq: 1,
    exit: null,
    stopSignal: null,
    controlled: false,
    controller: null,
    controllerEpoch: 0,
    cols: 88,
    rows: 39,
    socketPath: "/fake/host-1.sock",
    ...overrides,
  };
}

function inventory(sessions: Array<NativeTerminalSessionState & { socketPath: string }>): NativeInventory {
  const fakeClient = { close() {} } as unknown as NativeTerminalClient;
  return {
    complete: true,
    sessions,
    hosts: [...new Set(sessions.map((s) => s.socketPath))].map((socketPath) => ({ socketPath, client: fakeClient })),
  };
}

/** The row `h2a run claude <ws> --name <slug> --no-attach` enrolls (no convId yet). */
function freshRunEntry(home: string, slug: string, project: string, overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  const now = new Date().toISOString();
  return {
    id: slug,
    tool: "claude",
    kind: "local-native",
    cwd: join(home, "src", project),
    source: "run",
    label: slug,
    tmuxSession: `h2a-${slug}`,
    sessionClass: "human",
    enrolledAt: now,
    lastSeenAt: now,
    ...overrides,
  } as RegistryEntry;
}

function setup(entries: RegistryEntry[]): { home: string; registryPath: string; config: RemoteCliConfig } {
  const home = makeHome("ws");
  mkdirSync(join(home, "src", "ws-alpha"), { recursive: true });
  const registryPath = join(home, "registry.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, entries: entries.map((e) => ({ ...e, cwd: e.cwd.replace("<HOME>", home) })) }));
  const config: RemoteCliConfig = {
    layout: { groups: [{ title: "Fresh portfolio", open: true, projects: ["ws-alpha"] }] },
  };
  return { home, registryPath, config };
}

const MODES = [
  { name: "consultation (bare h2a / restore --lazy)", consultationMode: true },
  { name: "station (restore)", consultationMode: false },
] as const;

describe.each(MODES)("pane lists unattached live sessions — $name", ({ consultationMode }) => {
  async function snapshotFor(entries: RegistryEntry[], live: string[]) {
    const { home, registryPath, config } = setup(entries);
    return buildLiveRightPanelSnapshot({
      home,
      env: {},
      registryPath,
      config,
      currentSessionId: "",
      ...(consultationMode ? { consultationMode: true } : {}),
      h2aRoot: join(home, "h2a-root"),
      trackSources: [],
      listTmux: async () => ({ known: true, sessions: [] }),
      unmanagedProbe: procTable([]),
      collectNative: async () => inventory(live.map((id) => nativeState(id))),
    });
  }

  it.each([false, true])("renders one live root conductor above three native lanes (sub-scope: %s)", async (withSubscope) => {
    const laneNames = ["Ember", "Clover", "Willow"];
    const rootLead = "0b000000-0000-4000-8000-00000000a003";
    const previous = "0b000000-0000-4000-8000-00000000a002";
    const entries = laneNames.map((label, index) =>
      freshRunEntry("<HOME>", `ws-alpha-${label.toLowerCase()}`, "ws-alpha/feature", {
        tool: "muse", label, ...(index === 2 ? { tmuxSession: "opaque-lane" } : {}),
      }));
    const liveIds = entries.map((entry) => entry.tmuxSession!);
    entries.push(freshRunEntry("<HOME>", "previous-lead", "ws-alpha", {
      convId: previous, endedAt: new Date().toISOString(), restorePolicy: "manual",
    }));
    if (withSubscope) {
      entries.push(freshRunEntry("<HOME>", "feature-lead", "ws-alpha/feature", {
        tool: "muse", label: "Feature lead",
      }));
      liveIds.push("h2a-feature-lead");
    }
    const { home, registryPath } = setup(entries);
    const cwd = join(home, "src", "ws-alpha");
    mkdirSync(join(cwd, "feature"));
    const h2aRoot = join(home, "h2a-root");
    if (withSubscope) {
      mkdirSync(join(h2aRoot, "presence"), { recursive: true });
      writeFileSync(join(h2aRoot, "presence", "feature-lead.json"), JSON.stringify({
        instance: "feature-lead", role: "conductor", heartbeatAt: new Date().toISOString(),
        launchContext: { nativePty: { session: "h2a-feature-lead" } },
      }));
    }
    const snapshot = await buildLiveRightPanelSnapshot({
      home, env: {}, registryPath, currentSessionId: "", consultationMode,
      config: { layout: { groups: [{ title: "Fixture portfolio", open: true,
        projects: withSubscope ? ["ws-alpha"] : ["ws-alpha", "ws-alpha/feature"],
        managerConvId: rootLead,
        pinned: [{ convId: previous, label: "Previous lead", role: "conductor" }],
      }] } },
      h2aRoot, trackSources: [],
      listTmux: async () => ({ known: true, sessions: [] }),
      activeWriterProbes: { listClaudeSessions: () => [], listProcProcesses: () => [],
        listTmuxPanes: async () => ({ known: true, panes: [] }) },
      unmanagedProbe: procTable([
        { pid: 8102, ppid: 1, cwd, argv: ["claude", "--resume", rootLead, "--remote-control", "ws-alpha"] },
      ]),
      collectNative: async () => inventory(liveIds.map((id) => nativeState(id))),
    });
    const sessions = snapshot.workspaces.flatMap(({ sessions }) => sessions);
    expect(sessions.find(({ id }) => id === "unmanaged:8102")).toMatchObject({
      role: "conductor", status: "idle", workspace: "ws-alpha",
    });
    expect(sessions.find(({ id }) => id === "opaque-lane")).toMatchObject({ scope: "ws-alpha/feature" });
    const chunks: string[] = [];
    const out = { isTTY: true, columns: 120, rows: 30, write: (chunk: string) => chunks.push(chunk) };
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream, snapshot, consultationMode, width: 60,
      side: "left", isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const view = chunks.join("").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").split("[Décisions]", 1)[0]!;
    expect(view.match(/\bws-alpha\b(?!\/)/gu)).toHaveLength(1);
    expect(view).not.toContain("Previous lead");
    expect(view.includes("ws-alpha/feature")).toBe(withSubscope);
    const conductor = withSubscope ? "ws-alpha/feature · Feature lead" : "ws-alpha";
    expect(view).toContain(conductor);
    for (const lane of laneNames) expect(view.indexOf(lane)).toBeGreaterThan(view.indexOf(conductor));
  });

  it("shows a fresh --no-attach native session without a conversation id under its workspace", async () => {
    const snap = await snapshotFor([freshRunEntry("<HOME>", "cond-fresh", "ws-alpha")], ["h2a-cond-fresh"]);
    const ws = snap.workspaces.find((w) => w.title === "Fresh portfolio")!;
    expect(ws.hydrationState).toBe("ready");
    expect(ws.sessions.map((s) => ({ id: s.id, label: s.label, project: s.project }))).toEqual([
      { id: "h2a-cond-fresh", label: "cond-fresh", project: "ws-alpha" },
    ]);
    expect(ws.sessions[0]!.status).not.toBe("failed");
    expect(ws.sessionCount).toBe(1);
  });

  it("shows a session still at the CLI trust dialog (no transcript, no hook row) with a neutral state", async () => {
    // At the trust dialog the CLI has written nothing: only the run row and
    // the live PTY exist. The row stays listed, never relaunched.
    const snap = await snapshotFor(
      [freshRunEntry("<HOME>", "cond-trust", "ws-alpha", { lastSeenAt: new Date(0).toISOString() })],
      ["h2a-cond-trust"],
    );
    const ws = snap.workspaces.find((w) => w.title === "Fresh portfolio")!;
    const row = ws.sessions.find((s) => s.id === "h2a-cond-trust");
    expect(row).toBeDefined();
    expect(["idle", "unknown", "running"]).toContain(row!.status);
    expect(ws.restorable ?? []).toEqual([]);
  });

  it("shows a live session whose conversation id is still unknown next to a pinned one", async () => {
    const pinnedConv = "0b000000-0000-4000-8000-00000000a001";
    const { home, registryPath } = setup([]);
    const entries = [
      freshRunEntry(home, "cond-pinned", "ws-alpha", { convId: pinnedConv }),
      freshRunEntry(home, "cond-noconv", "ws-alpha"),
    ];
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }));
    const snap = await buildLiveRightPanelSnapshot({
      home,
      env: {},
      registryPath,
      config: { layout: { groups: [{ title: "Fresh portfolio", open: true, projects: ["ws-alpha"], pinned: [{ convId: pinnedConv, label: "cond-pinned" }] }] } },
      currentSessionId: "",
      ...(consultationMode ? { consultationMode: true } : {}),
      h2aRoot: join(home, "h2a-root"),
      trackSources: [],
      listTmux: async () => ({ known: true, sessions: [] }),
      unmanagedProbe: procTable([]),
      collectNative: async () => inventory([nativeState("h2a-cond-pinned"), nativeState("h2a-cond-noconv")]),
    });
    const ws = snap.workspaces.find((w) => w.title === "Fresh portfolio")!;
    const ids = ws.sessions.map((s) => s.id).sort();
    expect(ids).toContain("h2a-cond-noconv");
    expect(ids).toContain("h2a-cond-pinned");
    expect(ws.sessions.filter((s) => s.id === "h2a-cond-pinned")).toHaveLength(1);
  });

  it("does not list a session whose PTY is gone", async () => {
    const snap = await snapshotFor([freshRunEntry("<HOME>", "cond-dead", "ws-alpha")], []);
    const ws = snap.workspaces.find((w) => w.title === "Fresh portfolio")!;
    expect(ws.sessions).toEqual([]);
  });
});

describe("pane consultation rendering of an unattached live session", () => {
  class FakeTtyOut {
    readonly isTTY = true;
    readonly chunks: string[] = [];
    constructor(readonly columns: number, readonly rows: number) {}
    write(chunk: string): boolean {
      this.chunks.push(String(chunk));
      return true;
    }
    plain(): string {
      return this.chunks.join("").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
    }
  }

  it("draws the workspace with its session row instead of (vide)", async () => {
    const { home, registryPath, config } = setup([freshRunEntry("<HOME>", "cond-fresh", "ws-alpha")]);
    const snapshot = await buildLiveRightPanelSnapshot({
      home,
      env: {},
      registryPath,
      config,
      currentSessionId: "",
      consultationMode: true,
      h2aRoot: join(home, "h2a-root"),
      trackSources: [],
      listTmux: async () => ({ known: true, sessions: [] }),
      unmanagedProbe: procTable([]),
      collectNative: async () => inventory([nativeState("h2a-cond-fresh")]),
    });
    const out = new FakeTtyOut(120, 30);
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot,
      consultationMode: true,
      autoWidth: true,
      side: "left",
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const text = out.plain();
    expect(text).toContain("Fresh portfolio");
    expect(text).toContain("ws-alpha");
    expect(text).toContain("cond-fresh");
    expect(text).not.toContain("(vide)");
  });

  it("keeps a delegated background worker folded under its conductor, never as a top-level row", async () => {
    const home = makeHome("deleg");
    mkdirSync(join(home, "src", "ws-alpha"), { recursive: true });
    const registryPath = join(home, "registry.json");
    const now = new Date().toISOString();
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [
      freshRunEntry(home, "cond-fresh", "ws-alpha"),
      freshRunEntry(home, "worker-one", "ws-alpha", {
        sessionClass: "background",
        role: "job",
        delegatorTmuxSession: "h2a-cond-fresh",
        enrolledAt: now,
      } as Partial<RegistryEntry>),
    ] }));
    const snapshot = await buildLiveRightPanelSnapshot({
      home,
      env: {},
      registryPath,
      config: { layout: { groups: [{ title: "Fresh portfolio", open: true, projects: ["ws-alpha"] }] } },
      currentSessionId: "",
      consultationMode: true,
      h2aRoot: join(home, "h2a-root"),
      trackSources: [],
      listTmux: async () => ({ known: true, sessions: [] }),
      unmanagedProbe: procTable([]),
      collectNative: async () => inventory([nativeState("h2a-cond-fresh"), nativeState("h2a-worker-one")]),
    });
    const ws = snapshot.workspaces.find((w) => w.title === "Fresh portfolio")!;
    expect(ws.sessions.map((s) => s.id)).toEqual(["h2a-cond-fresh"]);
  });
});

// ---------------------------------------------------------------------------
// Swarm cases (a) and (b), and the layout hot reload (c).
// ---------------------------------------------------------------------------

/** A synthetic process table: the pane reads it instead of `/proc`. */
function procTable(rows: Array<{ pid: number; ppid: number; argv: string[]; cwd?: string; uid?: number | null }>): UnmanagedSessionProbe {
  return {
    listProcesses: () => rows.map(({ pid, ppid, argv }) => ({ pid, ppid, state: "S", argv })),
    readCwd: (pid) => rows.find((r) => r.pid === pid)?.cwd,
    readUid: (pid: number) => {
      const uid = rows.find((r) => r.pid === pid)?.uid;
      return uid === null ? undefined : uid ?? process.getuid?.();
    },
  };
}

const EMPTY_PROCS = procTable([]);

it("keeps an unmanaged lane whose remote-control name matches its scope out of the conductor role", () => {
  const srcRoot = join(makeHome("same-control-name"), "src");
  const rows = resolveUnmanagedRows({
    srcRoot, configuredProjects: new Set(["ws-alpha"]), registryEntries: [],
    nativeInventory: inventory([]), nowMs: Date.now(),
    probe: procTable([{
      pid: 8103, ppid: 1, cwd: join(srcRoot, "ws-alpha"),
      argv: ["claude", "--remote-control", "ws-alpha"],
    }]),
  });
  expect(rows.map(({ row }) => [row.id, row.workspace, row.role])).toEqual([
    ["unmanaged:8103", "ws-alpha", undefined],
  ]);
});

describe.each(MODES)("#797 L2 pane labels — $name", ({ consultationMode }) => {
  const nowMs = Date.parse("2026-01-01T00:00:00Z");

  async function fixture(labels: readonly (string | null)[], { unregistered = false, stalePresence = false } = {}) {
    const entries = labels.map((label, index) => {
      const entry = freshRunEntry("<HOME>", `fixture-lane-${index}`, "ws-alpha", {
        enrolledAt: new Date(nowMs).toISOString(), lastSeenAt: new Date(nowMs).toISOString(),
      });
      if (label === null) delete entry.label;
      else entry.label = label;
      return entry;
    });
    const { home, registryPath, config } = setup(entries);
    const cwd = join(home, "src", "ws-alpha");
    const h2aRoot = join(home, "h2a-root");
    mkdirSync(join(cwd, ".git"));
    writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/root-branch-sentinel\n");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    for (const entry of stalePresence ? entries : []) {
      writeFileSync(join(h2aRoot, "presence", `${entry.id}.json`), JSON.stringify({
        instance: entry.id, name: "Stale presence title", heartbeatAt: new Date(nowMs).toISOString(),
        launchContext: { nativePty: { session: entry.tmuxSession } },
      }));
    }
    return buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home, env: {}, registryPath, h2aRoot, config, nowMs, consultationMode,
      trackSources: [],
      listTmux: async () => ({ known: true, sessions: [] }),
      listManagedTmuxPanes: async () => ({ known: true, panes: [] }),
      activeWriterProbes: {
        listClaudeSessions: () => [], listProcProcesses: () => [],
        listTmuxPanes: async () => ({ known: true, panes: [] }),
      },
      unmanagedProbe: unregistered
        ? procTable([{ pid: 81_100, ppid: 1, cwd, argv: ["codex"] }]) : EMPTY_PROCS,
      collectNative: async () => inventory(entries.map((entry, index) =>
        nativeState(entry.tmuxSession!, { pid: 51_000 + index }))),
    });
  }

  function paint(snapshot: Awaited<ReturnType<typeof fixture>>, width = 60, emoji = false) {
    const chunks: string[] = [];
    const out = { isTTY: true, columns: 120, rows: 30, write: (chunk: string) => chunks.push(chunk) };
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream, snapshot, consultationMode,
      width, side: "left", emoji, env: {}, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    return chunks.join("").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  }

  it("renders six registry labels from the same repository root even when presence disagrees", async () => {
    const names = ["Orchard", "Garden", "Greenhouse", "Nursery", "Terrace", "Meadow"];
    const snapshot = await fixture(names, { stalePresence: true });
    const sessions = snapshot.workspaces.flatMap((workspace) => workspace.sessions);
    expect(new Set(sessions.map((session) => session.id)).size).toBe(6);
    const output = paint(snapshot);
    for (const name of names) expect(output).toContain(name);
    expect(output).not.toContain("Stale presence title");
  });

  it("uses scope when the registry label is absent and never uses the root branch", async () => {
    const snapshot = await fixture([null]);
    expect(snapshot.workspaces.flatMap((workspace) => workspace.sessions)).toEqual([
      expect.objectContaining({ id: "h2a-fixture-lane-0", mission: "ws-alpha" }),
    ]);
    expect(paint(snapshot)).not.toContain("root-branch-sentinel");
  });

  it("uses the associated scope for a process with no registry entry", async () => {
    const snapshot = await fixture([], { unregistered: true });
    expect(snapshot.workspaces.flatMap((workspace) => workspace.sessions)).toEqual([
      expect.objectContaining({ id: "unmanaged:81100", label: "ws-alpha" }),
    ]);
  });

  it("appends distinct identifiers to duplicate short labels", async () => {
    const output = paint(await fixture(["Shared task", "Shared task"]));
    const labels = output.match(/Shared task · [\w-]+/gu) ?? [];
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
  });

  it("disambiguates a literal label that matches a formatted duplicate", async () => {
    const names = ["Shared", "Shared", `Shared · ${paneLaneIdentifiers(["h2a-fixture-lane-0"]).get("h2a-fixture-lane-0")}`];
    const ids = paneLaneIdentifiers(names.map((_, index) => `h2a-fixture-lane-${index}`));
    const output = paint(await fixture(names));
    for (const id of ids.values()) expect(output).toMatch(new RegExp(`${id}\\s`, "u"));
    const labels = output.match(new RegExp(`Shared(?: · (?:${[...ids.values()].join("|")}))+(?=\\s{2})`, "gu")) ?? [];
    expect(labels).toHaveLength(3);
    expect(new Set(labels).size).toBe(3);
  });

  it("keeps complete distinct identifiers in a nested tree at the minimum width", async () => {
    const snapshot = await fixture(["Shared", "Shared"]);
    const leaf = snapshot.workspaces.find((workspace) => workspace.title === "Fresh portfolio")!;
    const ids = paneLaneIdentifiers(leaf.sessions.map((session) => session.id));
    const parents = Array.from({ length: 5 }, (_, index) => ({
      title: `Ancestor ${index}`, groupKey: `id:parent-${index}`, groupId: `parent-${index}`,
      ...(index > 0 ? { parentGroupId: `parent-${index - 1}` } : {}),
      open: true, sessions: [],
    }));
    const output = paint({ ...snapshot, workspaces: [...parents, {
      ...leaf, parentGroupId: "parent-4",
      sessions: leaf.sessions.map((session) => ({ ...session, extraBadges: ["ailleurs", "shell (CLI exited)"] })),
    }] }, 20, true);
    expect(output).toContain("Ancestor…");
    expect(ids.size).toBe(2);
    for (const id of ids.values()) expect(output).toContain(id);
  });

  it.each(["same ending", "different ending"])("preserves identifiers after clipping (%s)", async (ending) => {
    const prefix = "Shared task ".repeat(10);
    const output = paint(await fixture([prefix + "same ending", prefix + ending]), 24);
    const labels = output.match(/… · [\w-]+/gu) ?? [];
    expect(labels).toHaveLength(2);
    expect(new Set(labels).size).toBe(2);
  });
});

it("uses the scope as the unmanaged label and exposes a named presence in the details", () => {
  const probe = procTable([{ pid: 81_100, ppid: 1, cwd: "/fixture/src/ws-alpha", argv: ["codex"] }]);
  const rows = resolveUnmanagedRows({
    srcRoot: "/fixture/src", configuredProjects: new Set(["ws-alpha"]),
    registryEntries: [], nativeInventory: inventory([]), nowMs: 3000,
    presence: [{ instance: "fixture", name: "Presence title", pid: 81_100, startedAt: 2000 }],
    probe: {
      ...probe, bootTimeMs: () => 1000,
      listProcesses: () => probe.listProcesses()?.map((proc) => ({ ...proc, startTimeTicks: 100 })),
    },
  });
  expect(rows.map(({ row }) => row.label)).toEqual(["ws-alpha"]);
  expect(rows[0]?.row.identityDetails).toContainEqual(expect.objectContaining({
    text: "Presence title", whenSelected: true,
  }));
});

it("lists only standalone CLI processes with the station's UID", async () => {
  const home = makeHome("uid-filter");
  const registryPath = join(home, "registry.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }));
  const snapshot = await buildLiveRightPanelSnapshot({
    home, env: {}, registryPath, currentSessionId: "", consultationMode: true,
    config: { layout: { groups: [{ title: "Fixture portfolio", open: true, projects: ["ws-alpha"] }] } },
    h2aRoot: join(home, "h2a-root"), trackSources: [],
    listTmux: async () => ({ known: true, sessions: [] }),
    collectNative: async () => inventory([]),
    unmanagedProbe: procTable([
      { pid: 8101, ppid: 8100, argv: ["claude"] },
      { pid: 8102, ppid: 8100, argv: ["codex"], uid: process.getuid!() + 1 },
      { pid: 8103, ppid: 8100, argv: ["vibe"], uid: null },
    ]),
  });
  expect(snapshot.workspaces.flatMap((ws) => ws.sessions.map((session) => session.id))).toEqual(["unmanaged:8101"]);
});

describe.each(MODES)("swarm cases — $name", ({ consultationMode }) => {
  function homeWith(projects: string[]): { home: string; registryPath: string } {
    const home = makeHome("swarm");
    for (const p of projects) mkdirSync(join(home, "src", p), { recursive: true });
    return { home, registryPath: join(home, "registry.json") };
  }
  async function snap(
    home: string,
    registryPath: string,
    entries: RegistryEntry[],
    live: string[],
    projects: string[],
    probe: UnmanagedSessionProbe = EMPTY_PROCS,
    nativePids: Record<string, number> = {},
  ) {
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }));
    return buildLiveRightPanelSnapshot({
      home,
      env: {},
      registryPath,
      config: { layout: { groups: [{ title: "Swarm portfolio", open: true, projects }] } },
      currentSessionId: "",
      ...(consultationMode ? { consultationMode: true } : {}),
      h2aRoot: join(home, "h2a-root"),
      trackSources: [],
      listTmux: async () => ({ known: true, sessions: [] }),
      collectNative: async () =>
        inventory(live.map((id) => nativeState(id, nativePids[id] !== undefined ? { pid: nativePids[id]! } : {}))),
      unmanagedProbe: probe,
    });
  }

  it("(a) lists a clean, unattached BACKGROUND native launch of a configured project", async () => {
    const { home, registryPath } = homeWith(["ws-alpha"]);
    const s = await snap(
      home,
      registryPath,
      [freshRunEntry(home, "cond-bg", "ws-alpha", { sessionClass: "background" })],
      ["h2a-cond-bg"],
      ["ws-alpha"],
    );
    const ws = s.workspaces.find((w) => w.title === "Swarm portfolio")!;
    expect(ws.sessions.map((r) => [r.id, r.project])).toEqual([["h2a-cond-bg", "ws-alpha"]]);
  });

  it("(a) lists a live session started in a sub-directory of a configured project under that project", async () => {
    const { home, registryPath } = homeWith(["ws-alpha", "ws-alpha/sub"]);
    const s = await snap(
      home,
      registryPath,
      [freshRunEntry(home, "cond-sub", "ws-alpha/sub")],
      ["h2a-cond-sub"],
      ["ws-alpha"],
    );
    const ws = s.workspaces.find((w) => w.title === "Swarm portfolio")!;
    expect(ws.sessions.map((r) => [r.id, r.project])).toEqual([["h2a-cond-sub", "ws-alpha"]]);
  });

  it("(b) lists an agent CLI in a bare tmux, read-only and marked unmanaged", async () => {
    const { home, registryPath } = homeWith(["ws-alpha", "elsewhere"]);
    const src = join(home, "src");
    const probe = procTable([
      { pid: 7000, ppid: 1, argv: ["tmux", "new-session"] },
      { pid: 7001, ppid: 7000, argv: ["bash"] },
      // A claude in a bare tmux, cwd in a configured project: listed.
      { pid: 7002, ppid: 7001, argv: ["claude"], cwd: join(src, "ws-alpha") },
      // Its own child (same CLI) is not a second session.
      { pid: 7003, ppid: 7002, argv: ["node", "/opt/x/claude/cli.js", "mcp"], cwd: join(src, "ws-alpha") },
      // A codex launched through node in a worktree of the project: listed.
      { pid: 7010, ppid: 7001, argv: ["node", "/opt/y/bin/codex.js"], cwd: join(src, "ws-alpha", ".worktrees", "w1") },
      // A claude inside an h2a native PTY (leader 51000): managed, skipped.
      { pid: 51001, ppid: 51000, argv: ["claude"], cwd: join(src, "ws-alpha") },
      // Outside <home>/src: skipped.
      { pid: 7020, ppid: 7001, argv: ["claude"], cwd: join(home, "notes") },
    ]);
    const s = await snap(
      home,
      registryPath,
      [freshRunEntry(home, "cond-managed", "ws-alpha")],
      ["h2a-cond-managed"],
      ["ws-alpha"],
      probe,
      { "h2a-cond-managed": 51000 },
    );
    const ws = s.workspaces.find((w) => w.title === "Swarm portfolio")!;
    const unmanaged = ws.sessions.filter((r) => r.unmanaged === true);
    expect(unmanaged.map((r) => [r.id, r.tool, r.project]).sort()).toEqual([
      ["unmanaged:7002", "claude", "ws-alpha"],
      ["unmanaged:7010", "codex", "ws-alpha"],
    ]);
    expect(ws.sessions.filter((r) => r.unmanaged !== true).map((r) => r.id)).toEqual(["h2a-cond-managed"]);
  });

  it("(b) never lists a CLI that h2a launched on the TMUX host a second time as unmanaged", async () => {
    const { home, registryPath } = homeWith(["ws-alpha"]);
    const src = join(home, "src");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [
      freshRunEntry(home, "cond-tmux", "ws-alpha", { kind: "local-tmux" }),
    ] }));
    let paneProbes = 0;
    const s = await buildLiveRightPanelSnapshot({
      home,
      env: {},
      registryPath,
      config: { layout: { groups: [{ title: "Swarm portfolio", open: true, projects: ["ws-alpha"] }] } },
      currentSessionId: "",
      ...(consultationMode ? { consultationMode: true } : {}),
      h2aRoot: join(home, "h2a-root"),
      trackSources: [],
      listTmux: async () => ({ known: true, sessions: [{ name: "h2a-cond-tmux" }] as never }),
      collectNative: async () => inventory([]),
      // The managed tmux session `h2a-cond-tmux` has its pane shell at 9000.
      listManagedTmuxPanes: async () => {
        paneProbes += 1;
        return { known: true, panes: [{ sessionName: "h2a-cond-tmux", panePid: 9000 }] };
      },
      unmanagedProbe: procTable([
        { pid: 9000, ppid: 8999, argv: ["/bin/bash", "-lc", "wrapper"], cwd: join(src, "ws-alpha") },
        // The CLI h2a launched in that pane: managed, never "non géré".
        { pid: 9001, ppid: 9000, argv: ["claude"], cwd: join(src, "ws-alpha") },
        // A claude in another, bare tmux: still listed as unmanaged.
        { pid: 9101, ppid: 9100, argv: ["claude"], cwd: join(src, "ws-alpha") },
      ]),
    });
    expect(paneProbes).toBe(1);
    const ws = s.workspaces.find((w) => w.title === "Swarm portfolio")!;
    expect(ws.sessions.map((r) => [r.id, r.unmanaged === true]).sort()).toEqual([
      ["h2a-cond-tmux", false],
      ["unmanaged:9101", true],
    ]);
  });

  it("lists a live session of a project outside every portfolio in the synthetic other tab", async () => {
    const { home, registryPath } = homeWith(["ws-alpha", "ws-free"]);
    const s = await snap(
      home,
      registryPath,
      [freshRunEntry(home, "cond-free", "ws-free")],
      ["h2a-cond-free"],
      ["ws-alpha"],
    );
    const other = s.workspaces.find((w) => w.groupKey === "view:other");
    expect(other?.sessions.map((r) => r.id)).toEqual(["h2a-cond-free"]);
  });
});

describe("swarm case (a) rendering: every configured workspace has its line", () => {
  class Out {
    readonly isTTY = true;
    readonly chunks: string[] = [];
    constructor(readonly columns: number, readonly rows: number) {}
    write(chunk: string): boolean {
      this.chunks.push(String(chunk));
      return true;
    }
    plain(): string {
      return this.chunks.join("").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
    }
  }

  it("paints the standalone agent's scope, or an abbreviated identifier without scope", async () => {
    const home = makeHome("render");
    for (const p of ["ws-alpha", "ws-beta"]) mkdirSync(join(home, "src", p), { recursive: true });
    mkdirSync(join(home, "src", "ws-alpha", ".git"));
    writeFileSync(join(home, "src", "ws-alpha", ".git", "HEAD"), "ref: refs/heads/prepare-index\n");
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }));
    const snapshot = await buildLiveRightPanelSnapshot({
      home,
      env: {},
      registryPath,
      config: { layout: { groups: [{ title: "Swarm portfolio", open: true, projects: ["ws-alpha", "ws-beta"] }] } },
      currentSessionId: "",
      consultationMode: true,
      nowMs: Date.parse("2026-01-01T00:00:00Z"),
      h2aRoot: join(home, "h2a-root"),
      trackSources: [],
      listTmux: async () => ({ known: true, sessions: [] }),
      listManagedTmuxPanes: async () => ({ known: true, panes: [] }),
      collectNative: async () => inventory([]),
      unmanagedProbe: procTable([
        { pid: 8002, ppid: 8001, argv: ["claude", "--model", "fixture-model"], cwd: join(home, "src", "ws-alpha") },
        { pid: 8003, ppid: 8001, argv: ["codex"] },
      ]),
    });
    const out = new Out(120, 30);
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot,
      consultationMode: true,
      autoWidth: true,
      emoji: true,
      side: "left",
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const text = out.plain();
    expect(text).toContain("ws-alpha");
    expect(text).toContain("ws-beta");
    expect(text).toMatch(/ws-alpha\s+✴️○/u);
    expect(text).toMatch(/[a-z0-9]{6}\s+🌀○/u);
    expect(text).not.toMatch(/prepare-index|800[23]|non géré|📌/u);
  });

  it("never activates an unmanaged row (ids are not session names)", () => {
    expect(isUnmanagedSessionId("unmanaged:8002")).toBe(true);
    expect(isUnmanagedSessionId("h2a-cond-fresh")).toBe(false);
    expect(agentCliOfArgv(["/usr/local/bin/gemini"])).toBe("gemini");
    expect(agentCliOfArgv(["bash", "-l"])).toBeUndefined();
  });
});

describe("(c) layout hot reload", () => {
  it("re-reads layout.groups from config.json on every snapshot load", async () => {
    const home = makeHome("reload");
    mkdirSync(join(home, "src", "ws-alpha"), { recursive: true });
    mkdirSync(join(home, "src", "ws-new"), { recursive: true });
    const configDir = join(home, ".config", "sentropic", "h2a");
    mkdirSync(configDir, { recursive: true });
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [freshRunEntry(home, "cond-new", "ws-new")] }));
    const write = (groups: unknown[]) =>
      writeFileSync(join(configDir, "config.json"), JSON.stringify({ layout: { groups } }));
    vi.stubEnv("REMOTE_CLI_CONFIG_HOME", home);
    try {
      const load = () =>
        buildLiveRightPanelSnapshot({
          home,
          env: {},
          registryPath,
          currentSessionId: "",
          consultationMode: true,
          h2aRoot: join(home, "h2a-root"),
          trackSources: [],
          listTmux: async () => ({ known: true, sessions: [] }),
          collectNative: async () => inventory([nativeState("h2a-cond-new")]),
          unmanagedProbe: EMPTY_PROCS,
        });
      write([{ title: "First", open: true, projects: ["ws-alpha"] }]);
      const before = await load();
      expect(before.workspaces.map((w) => w.title)).not.toContain("Added at runtime");
      write([
        { title: "First", open: true, projects: ["ws-alpha"] },
        { title: "Added at runtime", open: true, projects: ["ws-new"] },
      ]);
      const after = await load();
      const added = after.workspaces.find((w) => w.title === "Added at runtime");
      expect(added?.sessions.map((s) => s.id)).toEqual(["h2a-cond-new"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a stuck load never blocks the next refresh past its bound", async () => {
    let now = 0;
    let calls = 0;
    const refresher = new RightPanelSnapshotRefresher({
      initialSnapshot: buildRightPanelSnapshot({ groups: [], decisions: [] }),
      now: () => now,
      minIntervalMs: 1_000,
      maxInFlightMs: 15_000,
      load: () => {
        calls += 1;
        return calls === 1
          ? new Promise(() => {}) // never settles
          : Promise.resolve(buildRightPanelSnapshot({ groups: [{ title: "Fresh", sessions: [] }], decisions: [] }));
      },
    });
    void refresher.maybeRefresh(true);
    now = 5_000;
    void refresher.maybeRefresh();
    expect(calls).toBe(1);
    now = 16_000;
    const next = await refresher.maybeRefresh();
    expect(calls).toBe(2);
    expect(next?.workspaces.map((w) => w.title)).toEqual(["Fresh"]);
  });
});

describe("pane lane identifier stability", () => {
  const first = "h2a-lane-9e31d010400b";
  const second = "h2a-lane-bfa01e23f728";

  it("keeps an allocated identifier when a colliding lane appears or disappears", () => {
    const allocated = new Map<string, string>();
    const alone = paneLaneIdentifiers([second], allocated).get(second);
    const both = paneLaneIdentifiers([first, second], allocated);
    expect(both.get(second)).toBe(alone);
    expect(both.get(first)).not.toBe(alone);
    expect(paneLaneIdentifiers([second], allocated).get(second)).toBe(alone);
    expect(paneLaneIdentifiers([first, second], allocated).get(first)).toBe(both.get(first));
  });

  it("keeps the displayed identifier across three refreshes of one controller", async () => {
    const nowMs = Date.parse("2026-01-01T00:00:00Z");
    const home = makeHome("lane-stability");
    mkdirSync(join(home, "src", "ws-alpha"), { recursive: true });
    const cwd = join(home, "scratch");
    mkdirSync(cwd, { recursive: true });
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }));
    // Two live CLIs outside every configured project: nothing names them, so each
    // row falls back to the hash of its id — and these two ids hash alike.
    const [names, survivor] = [1_319_316, 466_099];
    const load = (pids: readonly number[]) =>
      buildLiveRightPanelSnapshot({
        home,
        env: {},
        registryPath,
        config: { layout: { groups: [{ title: "Fresh portfolio", open: true, projects: ["ws-alpha"] }] } },
        currentSessionId: "",
        consultationMode: true,
        nowMs,
        h2aRoot: join(home, "h2a-root"),
        trackSources: [],
        listTmux: async () => ({ known: true, sessions: [] }),
        listManagedTmuxPanes: async () => ({ known: true, panes: [] }),
        activeWriterProbes: {
          listClaudeSessions: () => [],
          listProcProcesses: () => [],
          listTmuxPanes: async () => ({ known: true, panes: [] }),
        },
        unmanagedProbe: procTable(pids.map((pid) => ({ pid, ppid: 1, cwd, argv: ["codex"] }))),
        collectNative: async () => inventory([]),
      });
    const chunks: string[] = [];
    const out = { isTTY: true, columns: 120, rows: 40, write: (chunk: string) => chunks.push(chunk) };
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream, snapshot: await load([names, survivor]),
      consultationMode: true, width: 60, side: "left", emoji: false, env: {}, isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    const paint = async (pids: readonly number[]): Promise<string[]> => {
      panel.setSnapshot(await load(pids));
      chunks.length = 0;
      panel.paint();
      const shown = chunks.join("").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
        .match(/(?<![0-9a-z])(?:6y0o3p|6y0o3q)(?: · [a-z0-9]{6})*/gu) ?? [];
      return [...new Set(shown)].sort();
    };
    expect(await paint([names, survivor])).toEqual(["6y0o3p", "6y0o3q"]);
    expect(await paint([survivor])).toEqual(["6y0o3q"]);
    expect(await paint([names, survivor])).toEqual(["6y0o3p", "6y0o3q"]);
  });
});

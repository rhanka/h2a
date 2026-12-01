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

import { afterEach, describe, expect, it } from "vitest";

import type { RemoteCliConfig } from "../config.js";
import type { RegistryEntry } from "../registry.js";
import type { NativeTerminalClient } from "./client.js";
import type { NativeInventory } from "./fleet.js";
import type { NativeTerminalSessionState } from "./host.js";
import { RightPanelController } from "./right-panel.js";
import { buildLiveRightPanelSnapshot } from "./right-panel-snapshot.js";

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
      collectNative: async () => inventory(live.map((id) => nativeState(id))),
    });
  }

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
      collectNative: async () => inventory([nativeState("h2a-cond-fresh"), nativeState("h2a-worker-one")]),
    });
    const ws = snapshot.workspaces.find((w) => w.title === "Fresh portfolio")!;
    expect(ws.sessions.map((s) => s.id)).toEqual(["h2a-cond-fresh"]);
  });
});

import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, describe, expect, it } from "vitest";

import {
  getLayoutConfig,
  isLayoutGroupOpen,
  layoutGroupKey,
  normalizeLayoutConfig,
  setLayoutGroupOpen,
  SYNTHETIC_OTHER_GROUP_KEY,
  type LayoutConfig,
  type RemoteCliConfig,
} from "../config.js";
import { acquireFileLock, releaseFileLock } from "../file-lock.js";
import type { RegistryEntry } from "../registry.js";
import { buildRestorePlan, groupSessionsWithClassification } from "../restore-plan.js";
import type { NativeTerminalClient } from "./client.js";
import type { NativeInventory } from "./fleet.js";
import type {
  NativeTerminalControllerLease,
  NativeTerminalReplay,
  NativeTerminalSessionState,
} from "./host.js";
import { createNativeStatusBar } from "./op.js";
import {
  RightPanelController,
  buildRightPanelSnapshot,
  type RightPanelSnapshot,
} from "./right-panel.js";
import {
  TranscriptScanCache,
  buildLiveRightPanelSnapshot,
  groupPanelSessions,
} from "./right-panel-snapshot.js";
import {
  matchesRememberedGroup,
  rememberedSessionForGroup,
  withDisplayedSession,
  EMPTY_STATION_STATE,
} from "./station-state.js";
import { runStation, type StationHostClient } from "./station.js";
import {
  PROVENANCE_INDETERMINATE_LABEL,
  SubagentRegistryProjector,
  resolveAttachableNativeChild,
} from "./subagent-projection.js";

const ULID_P0 = "01ARZ3NDEKTSV4RRFFQ69G5FA0";
const ULID_P1 = "01ARZ3NDEKTSV4RRFFQ69G5FA1";
const ULID_P2 = "01ARZ3NDEKTSV4RRFFQ69G5FA2";
const ULID_P3 = "01ARZ3NDEKTSV4RRFFQ69G5FA3";
const ULID_P4 = "01ARZ3NDEKTSV4RRFFQ69G5FA4";

const tempDirs: string[] = [];
const savedConfigHome = process.env.REMOTE_CLI_CONFIG_HOME;

function makeTempDir(prefix: string): string {
  const root = join(process.cwd(), ".tmp", "pane-inc2-tests");
  mkdirSync(root, { recursive: true });
  const dir = join(
    root,
    `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (savedConfigHome === undefined) delete process.env.REMOTE_CLI_CONFIG_HOME;
  else process.env.REMOTE_CLI_CONFIG_HOME = savedConfigHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(dir, 0o700);
    } catch {
      /* best effort */
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

class FakeInput extends EventEmitter {
  isTTY = true;
  resume(): void {}
  pause(): void {}
  setRawMode(): void {}
}

class FakeStdout {
  columns = 120;
  rows = 40;
  isTTY = false;
  chunks: string[] = [];
  write(chunk: string | Uint8Array): boolean {
    this.chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }
  plain(): string {
    return this.chunks.join("").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  }
}

function makeNativeState(
  id: string,
  overrides: Partial<NativeTerminalSessionState> & { socketPath?: string } = {},
): NativeTerminalSessionState & { socketPath: string } {
  const { socketPath = "/fake/host-1.sock", ...rest } = overrides;
  return {
    id,
    generation: "gen-1",
    incarnation: `inc-${id}`,
    pid: 41_000,
    status: "running",
    latestSeq: 1,
    exit: null,
    stopSignal: null,
    controlled: false,
    controller: null,
    controllerEpoch: 0,
    cols: 88,
    rows: 39,
    socketPath,
    ...rest,
  };
}

function makeInventory(
  sessions: Array<NativeTerminalSessionState & { socketPath: string }>,
  complete = true,
): NativeInventory {
  const fakeClient = { close() {} } as unknown as NativeTerminalClient;
  const sockets = [...new Set(sessions.map((s) => s.socketPath))];
  return {
    complete,
    sessions,
    hosts: sockets.map((socketPath) => ({ socketPath, client: fakeClient })),
  };
}

function makeMockHostClient(
  sessionsRef: () => NativeTerminalSessionState[],
  onAcquire?: (id: string) => void,
): StationHostClient {
  return {
    ping: async () => ({
      protocolVersion: 1,
      generation: "gen-1",
      hostPid: 99_001,
      brokerProtected: false,
      softRespawn: false,
    }),
    list: async () => sessionsRef(),
    acquireController: async (id) => {
      onAcquire?.(id);
      const state = sessionsRef().find((s) => s.id === id);
      if (!state) throw new Error(`absent: ${id}`);
      const lease: NativeTerminalControllerLease = {
        id,
        controllerId: "ctrl-inc2",
        generation: state.generation,
        incarnation: state.incarnation,
        controllerEpoch: 1,
        leaseToken: `tok-${id}`,
      };
      return {
        lease,
        replay: {
          generation: state.generation,
          incarnation: state.incarnation,
          chunks: [],
          gap: null,
          latestSeq: state.latestSeq,
          state,
        } satisfies NativeTerminalReplay,
      };
    },
    releaseController: async () => {},
    readOutput: async () => new Promise<never>(() => {}),
    write: async () => ({ acceptedBytes: 0 }),
    resize: async () => {},
    state: async (id) => {
      const s = sessionsRef().find((x) => x.id === id);
      if (!s) throw new Error(`absent: ${id}`);
      return s;
    },
    close: () => {},
  };
}

// ---------------------------------------------------------------------------
// L1.1 — Identity by id then title, raw JSON durable write, 5 statuses, --lazy
// ---------------------------------------------------------------------------

describe("Increment 2 / ARCH.md §1 L1.1 & §2 — identity, raw JSON persistence, locking & --lazy writes", () => {
  it("resolves ULID id before title shortcut, survives rename, and returns saved/not-found/ambiguous/permanent/error", () => {
    const cfgHome = makeTempDir("l1-config");
    process.env.REMOTE_CLI_CONFIG_HOME = cfgHome;
    const cfgDir = join(cfgHome, ".config", "sentropic", "h2a");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config.json");

    const rawConfig = {
      defaultRemote: "https://remote.example",
      unknownTopLevel: { kept: [1, 2, 3], flag: true },
      layout: {
        panelSide: "left",
        inactiveProjects: ["archived-a"],
        customLayoutKey: "must-survive",
        groups: [
          {
            id: ULID_P0,
            title: "P0 · Transverse",
            projects: ["poc-k8s", "ubuntu"],
            open: true,
            permanent: true,
            pinned: [
              { convId: "f0000000-0000-4000-8000-000000001074", label: "K8s" },
              { convId: "f0000000-0000-4000-8000-000000000931", label: "swarm" },
            ],
            managerConvId: "f0000000-0000-4000-8000-000000000931",
            customGroupMeta: { swarmManaged: true },
          },
          {
            id: ULID_P1,
            title: "P1 · Sentropic",
            projects: ["sentropic", "h2a"],
            open: true,
            pinned: [{ convId: "f0000000-0000-4000-8000-000000000149", label: "Sentropic" }],
          },
          {
            // A second group whose title literally equals ULID_P1 -> id MUST win before title!
            title: ULID_P1,
            projects: ["decoy"],
            open: true,
          },
          {
            title: "Duplicate Title",
            projects: ["dup-1"],
            open: true,
          },
          {
            title: "Duplicate Title",
            projects: ["dup-2"],
            open: true,
          },
          {
            id: "bad-not-a-ulid",
            title: "Malformed Id Group",
            projects: ["bad"],
            open: true,
          },
          {
            schemaVersion: 2,
            title: "Future Schema",
            projects: ["future"],
            open: true,
          },
          {
            // Unversioned group smuggling v1-only field `owner` -> MUST be rejected!
            title: "Smuggled V1",
            owner: { iss: "https://idp", sub: "u1" },
            projects: ["smug"],
            open: true,
          },
        ],
      },
    };
    const originalText = JSON.stringify(rawConfig, null, 2) + "\n";
    writeFileSync(cfgPath, originalText, "utf8");

    // 1. Resolve by id BEFORE title shortcut (`ULID_P1` hits P1 · Sentropic, NOT the decoy titled ULID_P1).
    const closedP1 = setLayoutGroupOpen(ULID_P1, false);
    expect(closedP1).toMatchObject({
      ok: true,
      status: "saved",
      found: true,
      changed: true,
      groupKey: `id:${ULID_P1}`,
      group: { id: ULID_P1, title: "P1 · Sentropic", open: false },
    });
    const afterClose = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(afterClose.layout.groups[1].open).toBe(false);
    expect(afterClose.layout.groups[2].open).toBe(true); // decoy untouched!

    // 2. Reopen P1 by `id:<ULID>` -> ENTIRE file is byte-for-byte identical to original!
    const reopenedP1 = setLayoutGroupOpen(`id:${ULID_P1}`, true);
    expect(reopenedP1).toMatchObject({ ok: true, status: "saved", changed: true });
    expect(Buffer.compare(readFileSync(cfgPath), Buffer.from(originalText, "utf8"))).toBe(0);

    // 3. Permanent group refuses closing with status "permanent" and 0 disk changes.
    const closeP0 = setLayoutGroupOpen(`id:${ULID_P0}`, false);
    expect(closeP0).toMatchObject({ ok: false, status: "permanent", found: true, changed: false });
    expect(Buffer.compare(readFileSync(cfgPath), Buffer.from(originalText, "utf8"))).toBe(0);

    // 4. Ambiguous duplicate title refuses with status "ambiguous".
    const dupRes = setLayoutGroupOpen("Duplicate Title", false);
    expect(dupRes).toMatchObject({ ok: false, status: "ambiguous", found: false, changed: false });

    // 5. Missing group & synthetic view refuse with "not-found".
    expect(setLayoutGroupOpen("No Such Portfolio", false)).toMatchObject({
      ok: false,
      status: "not-found",
      found: false,
      changed: false,
    });
    expect(setLayoutGroupOpen(SYNTHETIC_OTHER_GROUP_KEY, false)).toMatchObject({
      ok: false,
      status: "not-found",
      found: false,
      changed: false,
    });

    // 6. Malformed ID, unsupported schemaVersion, and forbidden v1 fields on unversioned group -> "error".
    expect(setLayoutGroupOpen("id:not-a-ulid", false)).toMatchObject({
      ok: false,
      status: "error",
      reason: "malformed-id",
    });
    expect(setLayoutGroupOpen("Malformed Id Group", false)).toMatchObject({
      ok: false,
      status: "error",
      reason: "malformed-id",
    });
    expect(setLayoutGroupOpen("Future Schema", false)).toMatchObject({
      ok: false,
      status: "error",
    });
    expect(setLayoutGroupOpen("Smuggled V1", false)).toMatchObject({
      ok: false,
      status: "error",
    });

    // 7. Rename resilience: rename P1 title in config, close via `id:${ULID_P1}`,
    // and verify station-state lookup survives the rename via canonical group key.
    const renamed = JSON.parse(readFileSync(cfgPath, "utf8"));
    renamed.layout.groups[1].title = "P1 · Renamed";
    writeFileSync(cfgPath, JSON.stringify(renamed, null, 2) + "\n", "utf8");
    const closedAfterRename = setLayoutGroupOpen(`id:${ULID_P1}`, false);
    expect(closedAfterRename).toMatchObject({
      ok: true,
      status: "saved",
      changed: true,
      group: { id: ULID_P1, title: "P1 · Renamed", open: false },
    });

    const st = withDisplayedSession(EMPTY_STATION_STATE, `id:${ULID_P1}`, "h2a-Sentropic");
    expect(matchesRememberedGroup(st.activeTab, `id:${ULID_P1}`, "P1 · Renamed")).toBe(true);
    expect(rememberedSessionForGroup(st, `id:${ULID_P1}`, "P1 · Renamed")).toBe("h2a-Sentropic");

    // 8. Two concurrent updates on two different groups preserve BOTH choices under common lock.
    const lockFd = acquireFileLock(cfgPath);
    expect(lockFd).toBeDefined();
    releaseFileLock(lockFd!, cfgPath);
    expect(setLayoutGroupOpen(`id:${ULID_P1}`, true).status).toBe("saved");
    expect(setLayoutGroupOpen(`title:${ULID_P1}`, false).status).toBe("saved");
    const finalJson = JSON.parse(readFileSync(cfgPath, "utf8"));
    expect(finalJson.layout.groups[1].open).toBe(true);
    expect(finalJson.layout.groups[2].open).toBe(false);
    expect(finalJson.unknownTopLevel).toEqual({ kept: [1, 2, 3], flag: true });
    expect(finalJson.layout.customLayoutKey).toBe("must-survive");
    expect(finalJson.layout.groups[0].customGroupMeta).toEqual({ swarmManaged: true });
    expect(finalJson.layout.panelSide).toBe("left");
  });

  it("persists open/close to config.json in --lazy mode with 0 launches and reverts optimistic UI on permanent/error", async () => {
    const home = makeTempDir("l1-lazy-persist");
    process.env.REMOTE_CLI_CONFIG_HOME = home;
    const cfgDir = join(home, ".config", "sentropic", "h2a");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config.json");
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }), "utf8");

    const rawConfig = {
      defaultTarget: "scaleway-kapsule",
      extraSwarmBlock: { version: 42 },
      layout: {
        panelSide: "left",
        groups: [
          {
            id: ULID_P0,
            title: "P0",
            projects: ["ubuntu"],
            open: true,
            permanent: true,
            pinned: [{ convId: "f0000000-0000-4000-8000-000000000931", label: "swarm" }],
            managerConvId: "f0000000-0000-4000-8000-000000000931",
          },
          {
            id: ULID_P4,
            title: "P4",
            projects: ["a12-abcdefgh"],
            open: true,
            pinned: [{ convId: "44444444-4444-4444-8444-444444444444", label: "a12-abcdefgh" }],
          },
        ],
      },
    };
    const beforeBytes = Buffer.from(JSON.stringify(rawConfig, null, 2) + "\n", "utf8");
    writeFileSync(cfgPath, beforeBytes);

    const stdin = new FakeInput();
    const stdout = new FakeStdout();
    const execCalls: string[][] = [];
    const cards: string[] = [];
    let phase = 0;

    const exitCode = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Math.round(performance.now()),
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
        setPortfolioOpen: async (key, open) => setLayoutGroupOpen(key, open),
      },
      {
        locale: "fr",
        lazy: true,
        panel: {
          side: "left",
          width: 32,
          snapshotOptions: {
            home,
            registryPath,
            env: { REMOTE_CLI_CONFIG_HOME: home },
            trackSources: [],
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => 0),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "card") cards.push(ev.text);
          if (ev.type === "snapshot" && phase === 0) {
            phase = 1;
            setImmediate(() => {
              // Row 1: Portefeuilles
              // Row 2: ▾ P0 (permanent -> MUST refuse & revert!)
              // Row 3:   ▾ ubuntu
              // Row 4:     conductor · swarm
              // Row 5: ▾ P4 (close -> persists open:false to config.json, 0 launches!)
              stdin.emit("data", Buffer.from("\x1b[<0;5;5M\x1b[<0;5;5m"));
              setTimeout(() => {
                // Reopen P4 (still row 5) -> persists open:true, 0 launches!
                stdin.emit("data", Buffer.from("\x1b[<0;5;5M\x1b[<0;5;5m"));
                setTimeout(() => {
                  // Try to close permanent P0 (row 2) -> refused, optimistic UI cancelled!
                  stdin.emit("data", Buffer.from("\x1b[<0;5;2M\x1b[<0;5;2m"));
                  setTimeout(() => {
                    stdin.emit("data", Buffer.from([0x1c]));
                  }, 40);
                }, 40);
              }, 40);
            });
          }
        },
      },
    );

    expect(exitCode).toBe(0);
    // Zero launches at startup AND zero launches on open/close in --lazy mode!
    expect(execCalls).toEqual([]);
    // Permanent refusal card was displayed!
    expect(cards.some((c) => c.includes("permanent"))).toBe(true);
    // After closing then reopening P4 (and refusing P0 close), config.json is byte-for-byte identical!
    expect(Buffer.compare(readFileSync(cfgPath), beforeBytes)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// L1.2 — Closed group keeps control over ALL its rows, remote closed group, restore [group]
// ---------------------------------------------------------------------------

describe("Increment 2 / ARCH.md §1 L1.2 — closed group control, remote closed, and restore [group] scope", () => {
  it("classifies ALL sessions of a closed group as portfolio-closed BEFORE caps and shared pool (zero explicit-overflow, zero relaunch tokens)", async () => {
    const home = makeTempDir("l1-closed-cap");
    const cfg: LayoutConfig = {
      panelSide: "left",
      inactiveProjects: [],
      maxAgeHours: 48,
      maxPerWindow: 1, // Cap of 1 with 2 sessions in closed group!
      sharedWindows: 1,
      multiSession: {},
      multiSessionDefault: 1,
      groups: [
        { id: ULID_P4, title: "P4 · Closed", projects: ["client"], open: false },
      ],
    };

    const sessions = [
      {
        project: "client",
        mtimeMs: 2_000,
        tool: "claude" as const,
        sid: "11111111-1111-4111-8111-111111111101",
        cwd: join(home, "src", "client"),
        origin: "registry" as const,
        label: "ab-1",
        hostKind: "local-native" as const,
        managedName: "h2a-ab-1",
        restoreClass: "human" as const,
      },
      {
        project: "client",
        mtimeMs: 1_000,
        tool: "claude" as const,
        sid: "11111111-1111-4111-8111-111111111102",
        cwd: join(home, "src", "client"),
        origin: "registry" as const,
        label: "ab-2",
        hostKind: "local-native" as const,
        managedName: "h2a-ab-2",
        restoreClass: "human" as const,
      },
    ];

    const grouped = groupSessionsWithClassification(sessions, cfg);
    expect(grouped.windows).toEqual([]);
    expect(grouped.classifications).toHaveLength(2);
    expect(
      grouped.classifications.every(
        (c) => c.outcome === "refused" && c.reason === "portfolio-closed" && c.groupKey === `id:${ULID_P4}`,
      ),
    ).toBe(true);
    expect(grouped.classifications.some((c) => c.outcome === "explicit-overflow")).toBe(false);

    // Verify snapshot restorable rows carry ZERO relaunch tokens!
    const registryPath = join(home, "registry.json");
    const entries: RegistryEntry[] = sessions.map((s, i) => ({
      id: `ab-${i + 1}`,
      tool: "claude",
      kind: "local-native",
      cwd: s.cwd,
      tmuxSession: s.managedName,
      label: s.label,
      convId: s.sid,
      enrolledAt: "2026-11-28T10:00:00.000Z",
      lastSeenAt: "2026-11-28T10:00:00.000Z",
      source: "run",
      sessionClass: "human",
    }));
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }), "utf8");

    const snap = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home,
      config: { layout: cfg },
      registryPath,
      collectNative: async () => makeInventory([]),
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache: new TranscriptScanCache(),
      scanReader: () => [],
      nowMs: 1_000,
    });
    const p4 = snap.workspaces.find((w) => w.groupKey === `id:${ULID_P4}`);
    expect(p4).toBeDefined();
    expect(p4!.restorable).toHaveLength(2);
    expect(
      p4!.restorable!.every(
        (r) => r.reason === "portfolio-closed" && r.state === "deferred" && r.relaunch === undefined,
      ),
    ).toBe(true);
  });

  it("ensures a closed remote group never evicts a local homonym or produces explicit-overflow", () => {
    const home = makeTempDir("l1-remote-closed");
    const cfg: LayoutConfig = {
      panelSide: "left",
      inactiveProjects: [],
      maxAgeHours: 48,
      maxPerWindow: 1,
      sharedWindows: 1,
      multiSession: {},
      multiSessionDefault: 1,
      groups: [
        { id: ULID_P1, title: "Local Group", projects: ["app"], open: true },
        { id: ULID_P2, title: "Remote Group", remote: true, open: false },
      ],
    };
    const entries: RegistryEntry[] = [
      {
        id: "app-local",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "app"),
        tmuxSession: "h2a-app",
        label: "shared-name",
        convId: "22222222-2222-4222-8222-222222222201",
        enrolledAt: "2026-11-28T10:00:00.000Z",
        lastSeenAt: "2026-11-28T10:00:00.000Z",
        source: "run",
        sessionClass: "human",
      },
    ];
    const plan = buildRestorePlan({
      home,
      config: cfg,
      registryRead: { state: "ok", entries },
      scanned: [],
      hostView: {
        tmux: { known: true, sessions: [] },
        native: { known: true, complete: true, sessions: [] },
      },
      evidence: { home, liveTmuxSessions: [] },
      remoteTabs: [
        { id: "rem-1", label: "shared-name", cwd: "/remote/app" },
        { id: "rem-2", label: "other-remote", cwd: "/remote/other" },
      ],
    });
    expect(plan.ok).toBe(true);
    // Local homonym MUST survive!
    expect(plan.windows).toHaveLength(1);
    expect(plan.windows[0]!.groupKey).toBe(`id:${ULID_P1}`);
    expect(plan.windows[0]!.tabs.map((t) => t.label)).toEqual(["shared-name"]);
    // Closed remote group has 0 explicit-overflow and classifies both remote tabs as portfolio-closed.
    expect(plan.classifications.some((c) => c.outcome === "explicit-overflow")).toBe(false);
    expect(plan.classifications.some((c) => c.outcome === "refused" && c.reason === "remote-backed")).toBe(false);
    const closedRemote = plan.classifications.filter(
      (c) => c.outcome === "refused" && c.reason === "portfolio-closed",
    );
    expect(closedRemote).toHaveLength(2);
  });

  it("honors restore [group] scope in station launch queue (only requested group launches)", async () => {
    const home = makeTempDir("l1-restore-group-scope");
    const registryPath = join(home, "registry.json");
    const entries: RegistryEntry[] = [
      {
        id: "p1-dead",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "proj1"),
        tmuxSession: "h2a-p1-dead",
        label: "p1-dead",
        convId: "33333333-3333-4333-8333-333333333301",
        enrolledAt: "2026-11-28T10:00:00.000Z",
        lastSeenAt: "2026-11-28T10:00:00.000Z",
        source: "run",
        sessionClass: "human",
      },
      {
        id: "p2-dead",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "proj2"),
        tmuxSession: "h2a-p2-dead",
        label: "p2-dead",
        convId: "33333333-3333-4333-8333-333333333302",
        enrolledAt: "2026-11-28T10:00:00.000Z",
        lastSeenAt: "2026-11-28T10:00:00.000Z",
        source: "run",
        sessionClass: "human",
      },
    ];
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }), "utf8");
    const config: RemoteCliConfig = {
      layout: {
        panelSide: "left",
        maxPerWindow: 12,
        sharedWindows: 1,
        groups: [
          { id: ULID_P1, title: "P1", projects: ["proj1"], open: true },
          { id: ULID_P2, title: "P2", projects: ["proj2"], open: true },
        ],
      },
    };
    const stdin = new FakeInput();
    const stdout = new FakeStdout();
    const execCalls: string[][] = [];

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => 1_000,
        delay: (ms) => new Promise((r) => setTimeout(r, ms)),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => [],
        connect: async () => {
          throw new Error("no host");
        },
        execH2a: async (req) => {
          execCalls.push([...req.args]);
          setTimeout(() => stdin.emit("data", Buffer.from([0x1c])), 30);
          return { ok: true, stdout: "" };
        },
      },
      {
        locale: "en",
        group: ULID_P2, // Request ONLY P2 by ULID!
        panel: {
          side: "left",
          width: 32,
          progressive: false,
          snapshotOptions: {
            home,
            config,
            registryPath,
            env: {},
            trackSources: [],
            scanReader: () => [],
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => 0),
        onCrashLog: () => {},
      },
    );
    expect(code).toBe(0);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]).toContain("33333333-3333-4333-8333-333333333302");
    expect(execCalls[0]).not.toContain("33333333-3333-4333-8333-333333333301");
  });
});

// ---------------------------------------------------------------------------
// L1.3 — Empty portfolio reachable, visible row sharing, cross-process cancel
// ---------------------------------------------------------------------------

describe("Increment 2 / ARCH.md §1 L1.3 — empty portfolio, shared visible rows, and cross-process close cancel", () => {
  it("keeps empty open portfolios reachable, reserves persistent actions to real groups, and blocks keyboard Enter on hidden closed rows", async () => {
    const home = makeTempDir("l1-empty-visible");
    const cfg: LayoutConfig = {
      panelSide: "left",
      inactiveProjects: [],
      maxAgeHours: 48,
      maxPerWindow: 12,
      sharedWindows: 1,
      multiSession: {},
      multiSessionDefault: 1,
      groups: [
        { id: ULID_P1, title: "Empty Open", projects: ["nothing-here"], open: true },
        { id: ULID_P2, title: "Closed With Live", projects: ["app"], open: false },
      ],
    };

    const grouped = groupPanelSessions(
      [
        {
          id: "h2a-app",
          label: "app",
          project: "app",
          cwd: join(home, "src", "app"),
          tool: "claude",
          mtimeMs: 1_000,
          status: "running",
          displayedHere: false,
          controlledElsewhere: false,
          compatGuard: false,
          draftCapability: "refused-no-capability",
          draftRecovery: "none",
        },
        {
          id: "h2a-ungrouped",
          label: "ungrouped",
          project: "misc",
          cwd: join(home, "src", "misc"),
          tool: "claude",
          mtimeMs: 1_000,
          status: "running",
          displayedHere: false,
          controlledElsewhere: false,
          compatGuard: false,
          draftCapability: "refused-no-capability",
          draftRecovery: "none",
        },
      ],
      cfg,
    );

    expect(grouped.map((w) => w.title)).toEqual(["Empty Open", "Closed With Live", "other"]);
    expect(grouped[0]!.groupKey).toBe(`id:${ULID_P1}`);
    expect(grouped[0]!.isConfiguredGroup).toBe(true);
    expect(grouped[2]!.groupKey).toBe(SYNTHETIC_OTHER_GROUP_KEY);
    expect(grouped[2]!.isConfiguredGroup).toBe(false);

    // Keyboard Enter / digit `1` on closed portfolio tab MUST emit 0 `activate-session` actions!
    const snap = buildRightPanelSnapshot({
      currentSessionId: "",
      groups: grouped,
      decisions: [],
      degraded: false,
    });
    const out = new FakeStdout();
    const panel = new RightPanelController({
      stdout: out,
      snapshot: snap,
      side: "left",
      width: 32,
      showPortfolios: true,
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.selectTabByKey(`id:${ULID_P2}`);
    panel.paint();
    const digitRes = panel.handleInput("1", {});
    expect(digitRes.actions).toEqual([]);

    // Trying to toggle synthetic `other` in portfolio tree emits 0 toggle-portfolio / activate-session actions!
    // Move down from `Closed With Live` -> `other`
    panel.handleInput("\x1b[B", {});
    const toggleOther = panel.handleInput("\r", {});
    expect(toggleOther.actions).toEqual([]);
  });

  it("cancels queued launches when another process (CLI) closes a portfolio via config.json", async () => {
    const home = makeTempDir("l1-cross-process-close");
    process.env.REMOTE_CLI_CONFIG_HOME = home;
    const cfgDir = join(home, ".config", "sentropic", "h2a");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config.json");
    const registryPath = join(home, "registry.json");

    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          layout: {
            panelSide: "left",
            maxPerWindow: 12,
            sharedWindows: 1,
            groups: [
              { id: ULID_P1, title: "P1", projects: ["p1"], open: true },
              { id: ULID_P2, title: "P2", projects: ["p2"], open: true },
            ],
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const entries: RegistryEntry[] = [
      {
        id: "p1-a",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "p1"),
        tmuxSession: "h2a-p1-a",
        label: "p1-a",
        convId: "55555555-5555-4555-8555-555555555501",
        enrolledAt: "2026-11-28T10:00:00.000Z",
        lastSeenAt: "2026-11-28T10:00:00.000Z",
        source: "run",
        sessionClass: "human",
      },
      {
        id: "p2-a",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "p2"),
        tmuxSession: "h2a-p2-a",
        label: "p2-a",
        convId: "55555555-5555-4555-8555-555555555502",
        enrolledAt: "2026-11-28T10:00:00.000Z",
        lastSeenAt: "2026-11-28T10:00:00.000Z",
        source: "run",
        sessionClass: "human",
      },
      {
        id: "p2-b",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "p2"),
        tmuxSession: "h2a-p2-b",
        label: "p2-b",
        convId: "55555555-5555-4555-8555-555555555503",
        enrolledAt: "2026-11-28T09:59:00.000Z",
        lastSeenAt: "2026-11-28T09:59:00.000Z",
        source: "run",
        sessionClass: "human",
      },
    ];
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }), "utf8");

    const stdin = new FakeInput();
    const stdout = new FakeStdout();
    const execCalls: string[][] = [];
    let nowClock = 1_000;

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => nowClock,
        delay: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => [],
        connect: async () => {
          throw new Error("no host");
        },
        execH2a: async (req) => {
          execCalls.push([...req.args]);
          if (execCalls.length === 1) {
            // While p1-a is in flight (and p2-a, p2-b are queued behind it),
            // simulate CLI `h2a layout close P2` closing P2 in another process!
            expect(setLayoutGroupOpen(ULID_P2, false).status).toBe("saved");
            // Advance clock past refresher minIntervalMs so post-exec refresh reads closed P2!
            nowClock += 2_000;
            await new Promise((r) => setTimeout(r, 30));
          }
          return { ok: true, stdout: "" };
        },
      },
      {
        locale: "en",
        panel: {
          side: "left",
          width: 32,
          progressive: false,
          snapshotOptions: {
            home,
            registryPath,
            env: { REMOTE_CLI_CONFIG_HOME: home },
            trackSources: [],
            scanReader: () => [],
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => nowClock),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "snapshot" && execCalls.length >= 1) {
            const p2 = ev.snapshot.workspaces.find((w) => w.groupKey === `id:${ULID_P2}`);
            if (p2?.open === false) {
              setTimeout(() => stdin.emit("data", Buffer.from([0x1c])), 40);
            }
          }
        },
      },
    );

    expect(code).toBe(0);
    // Only p1-a ran; p2-a and p2-b were cancelled by the external CLI close!
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]).toContain("55555555-5555-4555-8555-555555555501");
    expect(isLayoutGroupOpen(getLayoutConfig().groups[1])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// L2.1 & L2.2 — Incremental > 64 KiB projection, exact identity, click revalidation
// ---------------------------------------------------------------------------

describe("Increment 2 / ARCH.md §1 L2.1 & L2.2 — sub-agents projection, identity, and click revalidation", () => {
  it("reads > 64 KiB subagents.jsonl and subagent-audit.jsonl incrementally, excludes late revocations, separates registered vs running, and fails closed on incomplete reads", async () => {
    const home = makeTempDir("l2-large-jsonl");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });
    const nowIso = "2026-11-29T16:00:00.000Z";

    // Build > 80 KiB subagents.jsonl and > 80 KiB subagent-audit.jsonl with a
    // revocation AFTER byte 75,000!
    const subLines: string[] = [];
    const auditLines: string[] = [];
    const pad = "x".repeat(220);
    for (let i = 0; i < 320; i += 1) {
      const id = `claude:Swarm:01~filler-${i}`;
      subLines.push(
        JSON.stringify({ id, parentInstance: "claude:Other:99", name: `f-${i}-${pad}`, createdAt: nowIso }),
      );
      auditLines.push(
        JSON.stringify({ subagent: id, type: "registered", at: nowIso, reason: pad }),
      );
    }
    subLines.push(
      JSON.stringify({ id: "claude:Swarm:01~Active", parentInstance: "claude:Swarm:01", name: "Reviewer", createdAt: nowIso }),
      JSON.stringify({ id: "claude:Swarm:01~Homonym", parentInstance: "claude:Swarm:01", name: "Reviewer", createdAt: nowIso }),
      JSON.stringify({ id: "claude:Swarm:01~RevokedLate", parentInstance: "claude:Swarm:01", name: "RevokedLate", createdAt: nowIso }),
      // Different parent case (`swarm` vs `Swarm`) -> MUST stay strictly separate!
      JSON.stringify({ id: "claude:swarm:01~LowerCase", parentInstance: "claude:swarm:01", name: "LowerOnly", createdAt: nowIso }),
    );
    auditLines.push(
      JSON.stringify({ subagent: "claude:Swarm:01~RevokedLate", type: "revoked", at: nowIso }),
    );

    const subText = subLines.join("\n") + "\n";
    const auditText = auditLines.join("\n") + "\n";
    expect(Buffer.byteLength(subText, "utf8")).toBeGreaterThan(64 * 1024);
    expect(Buffer.byteLength(auditText, "utf8")).toBeGreaterThan(64 * 1024);

    writeFileSync(join(h2aRoot, "registry", "subagents.jsonl"), subText, "utf8");
    writeFileSync(join(h2aRoot, "registry", "subagent-audit.jsonl"), auditText, "utf8");

    const projector = new SubagentRegistryProjector();
    const proj = await projector.read(h2aRoot);
    expect(proj.incomplete).toBe(false);
    expect(proj.auditIncomplete).toBe(false);

    // Exact case-sensitive parent match + TWO homonymous "Reviewer" children (NOT merged!) + late revocation excluded!
    const upperChildren = proj.byParent.get("claude:Swarm:01") ?? [];
    expect(upperChildren.map((c) => ({ id: c.id, label: c.label }))).toEqual([
      { id: "claude:Swarm:01~Active", label: "Reviewer" },
      { id: "claude:Swarm:01~Homonym", label: "Reviewer" },
    ]);
    const lowerChildren = proj.byParent.get("claude:swarm:01") ?? [];
    expect(lowerChildren.map((c) => c.id)).toEqual(["claude:swarm:01~LowerCase"]);

    // Incomplete/corrupt audit read -> flags `incomplete: true`, `auditIncomplete: true`, `"provenance indéterminée"`.
    const cappedProj = await projector.read(h2aRoot, { maxFileBytes: 1024 });
    expect(cappedProj.incomplete).toBe(true);
    expect(cappedProj.auditIncomplete).toBe(true);
    expect(cappedProj.reason).toContain(PROVENANCE_INDETERMINATE_LABEL);

    // Truncated JSONL line in audit -> fail-closed!
    writeFileSync(
      join(h2aRoot, "registry", "subagent-audit.jsonl"),
      auditText + "{\"subagent\":\"partial",
      "utf8",
    );
    const corruptProj = await projector.read(h2aRoot);
    expect(corruptProj.incomplete).toBe(true);
    expect(corruptProj.auditIncomplete).toBe(true);
    expect(corruptProj.reason).toContain(PROVENANCE_INDETERMINATE_LABEL);
  });

  it("enforces exact native binding (rejects two hosts & homonymous tmux name) and preserves MCP attestation", async () => {
    const home = makeTempDir("l2-identity-binding");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });
    const registryPath = join(home, "registry.json");
    const nowIso = new Date().toISOString();

    writeFileSync(
      join(h2aRoot, "presence", "cond.json"),
      JSON.stringify({
        sessionId: "cond",
        instance: "claude:Swarm:01",
        host: "claude",
        pid: process.pid,
        startedAt: nowIso,
        heartbeatAt: nowIso,
        state: "live",
        launchContext: { nativePty: { session: "h2a-Swarm" } },
      }),
    );

    const tmuxHomonymEntry: RegistryEntry = {
      id: "job-tmux-homonym",
      tool: "claude",
      kind: "local-tmux", // NOT local-native!
      cwd: join(home, "src", "swarm"),
      tmuxSession: "h2a-homonym-worker",
      label: "homonym-worker",
      role: "job",
      jobState: "running",
      sessionClass: "background",
      delegationOrigin: "cli:h2a-delegate",
      parent: "claude:Swarm:01",
      enrolledAt: nowIso,
      lastSeenAt: nowIso,
      source: "run",
    };

    const dualHostEntry: RegistryEntry = {
      id: "job-dual-host",
      tool: "claude",
      kind: "local-native",
      cwd: join(home, "src", "swarm"),
      tmuxSession: "h2a-dual-worker",
      label: "dual-worker",
      role: "job",
      jobState: "running",
      sessionClass: "background",
      delegationOrigin: "cli:h2a-delegate",
      parent: "claude:Swarm:01",
      enrolledAt: nowIso,
      lastSeenAt: nowIso,
      source: "run",
    };

    const uniqueNativeEntry: RegistryEntry = {
      id: "job-unique-native",
      tool: "codex",
      kind: "local-native",
      cwd: join(home, "src", "swarm"),
      tmuxSession: "h2a-unique-worker",
      label: "unique-worker",
      role: "job",
      jobState: "running",
      sessionClass: "background",
      delegationOrigin: "cli:h2a-delegate",
      parent: "claude:Swarm:01",
      ownerHostSocketPath: "/fake/host-1.sock",
      pid: 41_111,
      enrolledAt: nowIso,
      lastSeenAt: nowIso,
      source: "run",
    };

    const unattestedMcpEntry: RegistryEntry = {
      id: "job-unattested-mcp",
      tool: "claude",
      kind: "local-native",
      cwd: join(home, "src", "swarm"),
      tmuxSession: "h2a-mcp-unattested",
      label: "mcp-unattested",
      role: "job",
      jobState: "running",
      sessionClass: "background",
      delegationOrigin: "mcp:h2a_run",
      parent: "claude:Swarm:01",
      enrolledAt: nowIso,
      lastSeenAt: nowIso,
      source: "run",
    };

    const inv = makeInventory([
      makeNativeState("h2a-Swarm", { socketPath: "/fake/host-1.sock" }),
      // Unrelated native session with SAME name as tmux job!
      makeNativeState("h2a-homonym-worker", { socketPath: "/fake/host-1.sock" }),
      // TWO hosts owning `h2a-dual-worker` -> ambiguous!
      makeNativeState("h2a-dual-worker", { socketPath: "/fake/host-1.sock", incarnation: "inc-h1" }),
      makeNativeState("h2a-dual-worker", { socketPath: "/fake/host-2.sock", incarnation: "inc-h2" }),
      // Unique verified native child!
      makeNativeState("h2a-unique-worker", {
        socketPath: "/fake/host-1.sock",
        generation: "gen-1",
        incarnation: "inc-unique",
        pid: 41_111,
      }),
      makeNativeState("h2a-mcp-unattested", { socketPath: "/fake/host-1.sock", pid: 41_222 }),
    ]);

    expect(resolveAttachableNativeChild(tmuxHomonymEntry, inv).state).toBe("not-native");
    expect(resolveAttachableNativeChild(dualHostEntry, inv).state).toBe("ambiguous-owner");
    expect(resolveAttachableNativeChild(uniqueNativeEntry, inv)).toEqual({
      state: "attachable",
      binding: {
        sessionId: "h2a-unique-worker",
        socketPath: "/fake/host-1.sock",
        generation: "gen-1",
        incarnation: "inc-unique",
        pid: 41_111,
      },
    });

    const entries: RegistryEntry[] = [
      {
        id: "h2a-Swarm",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-Swarm",
        label: "Swarm",
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      tmuxHomonymEntry,
      dualHostEntry,
      uniqueNativeEntry,
      unattestedMcpEntry,
    ];
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }), "utf8");

    const snap = await buildLiveRightPanelSnapshot({
      currentSessionId: "h2a-Swarm",
      home,
      h2aRoot,
      config: {
        layout: {
          panelSide: "left",
          groups: [{ id: ULID_P0, title: "P0", projects: ["swarm"], open: true }],
        },
      },
      registryPath,
      collectNative: async () => inv,
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache: new TranscriptScanCache(),
      scanReader: () => [],
      nowMs: Date.now(),
    });

    const swarm = snap.workspaces[0]!.sessions[0]!;
    const byId = new Map((swarm.delegatedChildren ?? []).map((c) => [c.id, c]));
    // Unattested MCP child MUST NOT be admitted without attestation!
    expect(byId.has("job-unattested-mcp")).toBe(false);
    // Homonymous tmux child MUST NOT receive native sessionId!
    expect(byId.get("job-tmux-homonym")?.sessionId).toBeUndefined();
    expect(byId.get("job-tmux-homonym")?.nativeBinding).toBeUndefined();
    // Dual-host child MUST NOT receive native sessionId!
    expect(byId.get("job-dual-host")?.sessionId).toBeUndefined();
    expect(byId.get("job-dual-host")?.nativeBinding).toBeUndefined();
    // Unique verified native child receives exact host & incarnation binding!
    expect(byId.get("job-unique-native")?.sessionId).toBe("h2a-unique-worker");
    expect(byId.get("job-unique-native")?.nativeBinding?.incarnation).toBe("inc-unique");
  });

  it("revalidates on click in runStation (catches revocation between render and click, keeps logical child consultable, and unfolding produces 0 acquisitions/launches)", async () => {
    const home = makeTempDir("l2-click-reval");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });
    const registryPath = join(home, "registry.json");
    const nowIso = new Date().toISOString();

    writeFileSync(
      join(h2aRoot, "presence", "cond.json"),
      JSON.stringify({
        sessionId: "cond",
        instance: "claude:Swarm:01",
        host: "claude",
        pid: process.pid,
        startedAt: nowIso,
        heartbeatAt: nowIso,
        state: "live",
        launchContext: { nativePty: { session: "h2a-Swarm" } },
      }),
    );
    writeFileSync(
      join(h2aRoot, "registry", "subagents.jsonl"),
      JSON.stringify({
        id: "claude:Swarm:01~Planner",
        parentInstance: "claude:Swarm:01",
        name: "Planner",
        createdAt: nowIso,
      }) + "\n",
      "utf8",
    );
    const auditPath = join(h2aRoot, "registry", "subagent-audit.jsonl");
    writeFileSync(auditPath, "", "utf8");

    const entries: RegistryEntry[] = [
      {
        id: "h2a-Swarm",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-Swarm",
        label: "Swarm",
        convId: "f0000000-0000-4000-8000-000000000931",
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      {
        id: "job-sub-revoked-later",
        tool: "codex",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-sub-rev",
        label: "sub-rev",
        role: "job",
        jobState: "running",
        sessionClass: "background",
        delegationOrigin: "cli:h2a-delegate",
        parent: "claude:Swarm:01",
        ownerHostSocketPath: "/fake/host-1.sock",
        pid: 42_001,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
      },
    ];
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }), "utf8");

    const liveSessions: NativeTerminalSessionState[] = [
      makeNativeState("h2a-Swarm", { pid: 42_000 }),
      makeNativeState("h2a-sub-rev", { pid: 42_001, incarnation: "inc-sub-rev" }),
    ];
    const acquiredIds: string[] = [];
    const execCalls: string[][] = [];
    const cards: string[] = [];
    const hostClient = makeMockHostClient(() => liveSessions, (id) => acquiredIds.push(id));

    const stdin = new FakeInput();
    const stdout = new FakeStdout();
    let step = 0;

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Date.now(),
        delay: (ms) => new Promise((r) => setTimeout(r, ms)),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => ["/fake/host-1.sock"],
        connect: async () => hostClient,
        execH2a: async (req) => {
          execCalls.push([...req.args]);
          return { ok: true, stdout: "" };
        },
      },
      {
        locale: "fr",
        lazy: true, // Verify L2 works in `--lazy` consultation mode too!
        panel: {
          side: "left",
          width: 48,
          snapshotOptions: {
            home,
            h2aRoot,
            registryPath,
            config: {
              layout: {
                panelSide: "left",
                groups: [
                  {
                    id: ULID_P0,
                    title: "P0",
                    projects: ["swarm"],
                    open: true,
                    pinned: [{ convId: "f0000000-0000-4000-8000-000000000931", label: "Swarm" }],
                  },
                ],
              },
            },
            env: { H2A_ROOT: h2aRoot },
            trackSources: [],
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => 0),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "card") cards.push(ev.text);
          if (
            ev.type === "snapshot" &&
            step === 0 &&
            (ev.snapshot.workspaces[0]?.pinned?.[0]?.delegatedChildren?.length ?? 0) === 2
          ) {
            step = 1;
            setImmediate(() => {
              // Row 1: Portefeuilles
              // Row 2: ▾ P0
              // Row 3:   ▾ swarm
              // Row 4:     ▸ ... · Swarm (2)   (collapsed by default, fold glyph at col 5!)
              expect(acquiredIds).toEqual([]);
              expect(execCalls).toEqual([]);
              const findStdoutRow = (needle: string): number => {
                const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
                const re = /\x1b\[(\d+);1H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
                let rowFound = -1;
                let m: RegExpExecArray | null;
                while ((m = re.exec(stdout.chunks.join(""))) !== null) {
                  if (strip(m[2]!).includes(needle)) rowFound = Number(m[1]);
                }
                if (rowFound <= 0) throw new Error(`row not found: ${needle}`);
                return rowFound;
              };
              // 1. Click fold glyph (col 5, row 4) to unfold -> ZERO acquisitions, ZERO launches!
              stdin.emit("data", Buffer.from("\x1b[<0;5;4M\x1b[<0;5;4m"));
              setTimeout(() => {
                expect(acquiredIds).toEqual([]);
                expect(execCalls).toEqual([]);
                // 2. Click logical Planner -> read-only info card (ZERO launches/acquisitions)!
                const plannerRow = findStdoutRow("Planner");
                stdin.emit("data", Buffer.from(`\x1b[<0;12;${plannerRow}M\x1b[<0;12;${plannerRow}m`));
                setTimeout(() => {
                  // 3. Dismiss card with Enter, then revoke `job-sub-revoked-later` BETWEEN render and click!
                  stdin.emit("data", Buffer.from("\r"));
                  writeFileSync(
                    auditPath,
                    JSON.stringify({
                      subagent: "job-sub-revoked-later",
                      type: "revoked",
                      at: new Date().toISOString(),
                    }) + "\n",
                    "utf8",
                  );
                  setTimeout(() => {
                    const subRevRow = findStdoutRow("sub-rev");
                    stdin.emit("data", Buffer.from(`\x1b[<0;12;${subRevRow}M\x1b[<0;12;${subRevRow}m`));
                    setTimeout(() => {
                      stdin.emit("data", Buffer.from([0x1c]));
                    }, 80);
                  }, 40);
                }, 60);
              }, 40);
            });
          }
        },
      },
    );

    expect(code).toBe(0);
    // ZERO launches and ZERO acquisitions throughout unfold + revoked click + logical click!
    expect(execCalls).toEqual([]);
    expect(acquiredIds).toEqual([]);
    // Revocation card AND logical read-only consultation card were both emitted!
    expect(cards.some((c) => c.includes("révoqué"))).toBe(true);
    expect(cards.some((c) => c.includes("Planner") && c.includes("registered"))).toBe(true);
  });

  it("valid native child attaches after click revalidation, while incarnation drift refuses with 0 acquisitions", async () => {
    const home = makeTempDir("l2-click-incarnation");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });

    const nowIso = new Date().toISOString();
    writeFileSync(
      join(h2aRoot, "presence", "cond.json"),
      JSON.stringify({
        sessionId: "cond-inc",
        instance: "claude:Swarm:01",
        host: "claude",
        pid: process.pid,
        startedAt: nowIso,
        heartbeatAt: nowIso,
        state: "live",
        launchContext: { nativePty: { session: "h2a-Swarm" } },
      }),
      "utf8",
    );

    const registryPath = join(home, "registry.json");
    const entries: RegistryEntry[] = [
      {
        id: "h2a-Swarm",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-Swarm",
        label: "Swarm",
        convId: "f0000000-0000-4000-8000-000000000931",
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      {
        id: "job-sub-valid",
        tool: "codex",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-sub-valid",
        label: "sub-valid",
        role: "job",
        jobState: "running",
        sessionClass: "background",
        delegationOrigin: "cli:h2a-delegate",
        parent: "claude:Swarm:01",
        ownerHostSocketPath: "/fake/host-1.sock",
        pid: 43001,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
      },
      {
        id: "job-sub-drift",
        tool: "codex",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-sub-drift",
        label: "sub-drift",
        role: "job",
        jobState: "running",
        sessionClass: "background",
        delegationOrigin: "cli:h2a-delegate",
        parent: "claude:Swarm:01",
        ownerHostSocketPath: "/fake/host-1.sock",
        pid: 43002,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
      },
    ];
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }, null, 2), "utf8");

    const liveSessions: NativeTerminalSessionState[] = [
      makeNativeState("h2a-Swarm", { pid: 43000 }),
      makeNativeState("h2a-sub-valid", { pid: 43001, incarnation: "inc-valid-1" }),
      makeNativeState("h2a-sub-drift", { pid: 43002, incarnation: "inc-drift-1" }),
    ];

    const acquiredIds: string[] = [];
    const cards: string[] = [];
    const hostClient = makeMockHostClient(
      () => liveSessions,
      (id) => acquiredIds.push(id),
    );
    const stdin = new FakeInput();
    const stdout = new FakeStdout();
    let step = 0;

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Date.now(),
        delay: (ms) => new Promise((r) => setTimeout(r, ms)),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => ["/fake/host-1.sock"],
        connect: async () => hostClient,
        execH2a: async () => ({ ok: true, stdout: "" }),
      },
      {
        locale: "fr",
        lazy: true,
        panel: {
          side: "left",
          width: 48,
          snapshotOptions: {
            home,
            h2aRoot,
            registryPath,
            config: {
              layout: {
                panelSide: "left",
                groups: [
                  {
                    id: ULID_P0,
                    title: "P0",
                    projects: ["swarm"],
                    open: true,
                    pinned: [{ convId: "f0000000-0000-4000-8000-000000000931", label: "Swarm" }],
                  },
                ],
              },
            },
            env: { H2A_ROOT: h2aRoot },
            trackSources: [],
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => 0),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "card") cards.push(ev.text);
          if (
            ev.type === "snapshot" &&
            step === 0 &&
            (ev.snapshot.workspaces[0]?.pinned?.[0]?.delegatedChildren?.length ?? 0) === 2
          ) {
            step = 1;
            setImmediate(() => {
              const findStdoutRow = (needle: string): number => {
                const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
                const re = /\x1b\[(\d+);1H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
                let rowFound = -1;
                let m: RegExpExecArray | null;
                while ((m = re.exec(stdout.chunks.join(""))) !== null) {
                  if (strip(m[2]!).includes(needle)) rowFound = Number(m[1]);
                }
                if (rowFound <= 0) throw new Error(`row not found: ${needle}`);
                return rowFound;
              };
              // Unfold conductor fold glyph (col 5, Row 4)
              stdin.emit("data", Buffer.from("\x1b[<0;5;4M\x1b[<0;5;4m"));
              setTimeout(() => {
                // Mutate incarnation of `h2a-sub-drift` BETWEEN render and click!
                liveSessions[2] = makeNativeState("h2a-sub-drift", {
                  pid: 43002,
                  incarnation: "inc-drift-2-recycled",
                });
                const subDriftRow = findStdoutRow("sub-drift");
                stdin.emit("data", Buffer.from(`\x1b[<0;12;${subDriftRow}M\x1b[<0;12;${subDriftRow}m`));
                setTimeout(() => {
                  expect(acquiredIds).toEqual([]);
                  // Dismiss refusal card then click `sub-valid` -> MUST attach!
                  stdin.emit("data", Buffer.from("\r"));
                  setTimeout(() => {
                    const subValidRow = findStdoutRow("sub-valid");
                    stdin.emit("data", Buffer.from(`\x1b[<0;12;${subValidRow}M\x1b[<0;12;${subValidRow}m`));
                    setTimeout(() => {
                      stdin.emit("data", Buffer.from([0x1c]));
                    }, 120);
                  }, 40);
                }, 80);
              }, 40);
            });
          }
        },
      },
    );

    expect(code).toBe(0);
    expect(cards.some((c) => c.includes("incarnation"))).toBe(true);
    expect(acquiredIds).toEqual(["h2a-sub-valid"]);
  });

  it("projects MCP child when unambiguously attested by conductor ownerPid and excludes unattested MCP child", async () => {
    const home = makeTempDir("l2-mcp-attestation");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });

    const nowIso = new Date().toISOString();
    writeFileSync(
      join(h2aRoot, "presence", "cond.json"),
      JSON.stringify({
        sessionId: "cond-mcp",
        instance: "claude:Swarm:01",
        host: "claude",
        pid: process.pid,
        startedAt: nowIso,
        heartbeatAt: nowIso,
        state: "live",
        launchContext: { nativePty: { session: "h2a-Swarm" } },
      }),
      "utf8",
    );
    writeFileSync(
      join(h2aRoot, "registry", "mcp-delegations.jsonl"),
      JSON.stringify({
        version: 1,
        origin: "mcp:h2a_run",
        workerTmuxSession: "h2a-mcp-ok",
        workerPid: 44001,
        delegatorInstance: "claude:Swarm:01",
        delegatorTmuxSession: "h2a-Swarm",
        recordedAt: nowIso,
      }) + "\n",
      "utf8",
    );

    const registryPath = join(home, "registry.json");
    const entries: RegistryEntry[] = [
      {
        id: "h2a-Swarm",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-Swarm",
        label: "Swarm",
        convId: "f0000000-0000-4000-8000-000000000931",
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      {
        id: "job-mcp-attested",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-mcp-ok",
        label: "mcp-ok",
        role: "job",
        jobState: "running",
        sessionClass: "background",
        delegationOrigin: "mcp:h2a_run",
        parent: "claude:Swarm:01",
        ownerPid: process.pid,
        ownerHostSocketPath: "/fake/host-1.sock",
        pid: 44001,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
      },
      {
        id: "job-mcp-unattested",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-mcp-bad",
        label: "mcp-bad",
        role: "job",
        jobState: "running",
        sessionClass: "background",
        delegationOrigin: "mcp:h2a_run",
        parent: "claude:Swarm:01",
        pid: 44002,
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
      },
    ];
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }, null, 2), "utf8");

    const inv = makeInventory([
      makeNativeState("h2a-Swarm", { pid: process.pid }),
      makeNativeState("h2a-mcp-ok", { pid: 44001 }),
      makeNativeState("h2a-mcp-bad", { pid: 44002 }),
    ]);

    const snapshot = await buildLiveRightPanelSnapshot({
      currentSessionId: "h2a-Swarm",
      home,
      h2aRoot,
      registryPath,
      config: {
        layout: {
          panelSide: "left",
          groups: [{ id: ULID_P0, title: "P0", projects: ["swarm"], open: true }],
        },
      },
      collectNative: async () => inv,
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache: new TranscriptScanCache(),
      scanReader: () => [],
      nowMs: Date.now(),
    });

    const children = snapshot.workspaces[0]?.sessions[0]?.delegatedChildren ?? [];
    expect(children.map((c) => c.id)).toEqual(["job-mcp-attested"]);
    expect(children[0]?.sessionId).toBe("h2a-mcp-ok");
  });

  it("shows proven MCP workers for a pin using the default owner store", async () => {
    const home = makeTempDir("default-owner-store");
    const registryPath = join(home, "registry.json");
    const store = join(home, "h2a-workspace", ".h2a", "registry");
    mkdirSync(store, { recursive: true });
    const convId = "44444444-4444-4444-8444-444444444444";
    const now = new Date().toISOString();
    const common = { kind: "local-native", cwd: join(home, "src", "client"), tool: "codex",
      enrolledAt: now, lastSeenAt: now, source: "run" };
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [
      { ...common, id: "client", convId, tmuxSession: "h2a-client", sessionClass: "human" },
      { ...common, id: "proof", tmuxSession: "h2a-proof", pid: 44007, sessionClass: "background" },
      { ...common, id: "unlinked", tmuxSession: "h2a-unlinked", pid: 44008, sessionClass: "background" },
    ] }));
    writeFileSync(join(store, "instances.jsonl"), JSON.stringify({
      instance: "h2a-proof", roles: ["builder"],
    }) + "\n");
    writeFileSync(join(store, "mcp-delegations.jsonl"), JSON.stringify({
      version: 1, origin: "mcp:h2a_run", workerTmuxSession: "h2a-proof", workerPid: 44007,
      delegatorTmuxSession: "h2a-client", delegatorInstance: "claude:Client:01", recordedAt: now,
    }) + "\n");
    const snapshot = await buildLiveRightPanelSnapshot({
      home, env: {}, registryPath, currentSessionId: "", consultationMode: true,
      config: { layout: { groups: [{
        title: "Client", open: true, projects: ["client"], pinned: [{ convId, label: "a12-abcdefgh" }],
      }] } },
      collectNative: async () => makeInventory([]),
      trackSources: [],
    });
    const children = snapshot.workspaces[0]?.pinned?.[0]?.delegatedChildren;
    expect(children).toEqual([{
      id: "proof", label: "h2a-proof", tool: "codex", role: "builder",
      state: "unavailable", origin: "mcp:h2a_run",
    }]);
  });

  it("paints a portfolio toggle before its save and keeps it on write failure", async () => {
    const home = makeTempDir("l1-async-write-error");
    const registryPath = join(home, "registry.json");
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }), "utf8");

    const stdin = new FakeInput();
    const stdout = new FakeStdout();
    const cards: string[] = [];
    let lastP4Open: boolean | undefined;
    let toggled = false;

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Math.round(performance.now()),
        delay: (ms) => new Promise((r) => setTimeout(r, ms)),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => [],
        connect: async () => {
          throw new Error("no host");
        },
        execH2a: async () => ({ ok: true, stdout: "" }),
        setPortfolioOpen: async () => {
          expect(lastP4Open).toBe(false);
          return {
            ok: false,
            status: "error",
            found: true,
            changed: false,
            reason: "EACCES: simulated read-only config",
          };
        },
      },
      {
        locale: "fr",
        lazy: true,
        panel: {
          side: "left",
          width: 32,
          snapshotOptions: {
            home,
            registryPath,
            config: {
              layout: {
                panelSide: "left",
                groups: [
                  {
                    id: ULID_P4,
                    title: "P4",
                    projects: ["a12-abcdefgh"],
                    open: true,
                    pinned: [
                      {
                        convId: "44444444-4444-4444-8444-444444444444",
                        label: "a12-abcdefgh",
                      },
                    ],
                  },
                ],
              },
            },
            env: {},
            trackSources: [],
          },
        },
        createStatusBar: (id) =>
          createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => 0),
        onCrashLog: () => {},
        onEvent: (ev) => {
          if (ev.type === "card") cards.push(ev.text);
          if (ev.type === "snapshot") {
            lastP4Open = ev.snapshot.workspaces[0]?.open;
            if (!toggled) {
              toggled = true;
              setImmediate(() => {
                // Click the P4 header while retaining the tree on write failure.
                stdin.emit("data", Buffer.from("\x1b[<0;5;2M\x1b[<0;5;2m"));
                setTimeout(() => {
                  stdin.emit("data", Buffer.from([0x1c]));
                }, 60);
              });
            }
          }
        },
      },
    );

    expect(code).toBe(0);
    expect(lastP4Open).toBe(false);
    expect(cards.some((c) => c.includes("EACCES"))).toBe(true);
  });
});

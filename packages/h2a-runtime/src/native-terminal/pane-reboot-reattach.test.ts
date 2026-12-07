/**
 * A resumed session must reattach to its conductor by SESSION ID, and every
 * presence/registry row left over from a previous boot must read as CLOSED —
 * never as live, never as a manual stop (owner report, 05–06/12).
 *
 * The fixtures model the post-reboot state: rows carrying the PREVIOUS boot id
 * and dead pids, and the same session id resumed under a NEW pid and a NEW
 * socket.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { RegistryEntry } from "../registry.js";
import type { NativeTerminalClient } from "./client.js";
import type { NativeInventory } from "./fleet.js";
import type { NativeTerminalSessionState } from "./host.js";
import {
  registryRowFromAnotherBoot,
  resolveAttachableNativeChild,
} from "./subagent-projection.js";

const PREVIOUS_BOOT_ID = "11111111-2222-3333-4444-555555555555";
const CURRENT_BOOT_ID = "66666666-7777-8888-9999-aaaaaaaaaaaa";

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "pane-reattach-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeNativeState(
  id: string,
  overrides: Partial<NativeTerminalSessionState> & { socketPath?: string } = {},
): NativeTerminalSessionState & { socketPath: string } {
  const { socketPath = "/run/user/1000/h2a/current.sock", ...rest } = overrides;
  return {
    id,
    generation: "gen-current",
    incarnation: `inc-${id}`,
    pid: 91_001,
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

/**
 * The registry row as it was written BEFORE the reboot: previous boot id, the
 * dead pid, the old socket path. The conversation id is unchanged.
 */
function staleWorkerEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  const nowIso = new Date().toISOString();
  return {
    id: "h2a-lane-build",
    tool: "claude",
    kind: "local-native",
    cwd: "/home/tester/src/fictitious",
    tmuxSession: "h2a-lane-build",
    label: "lane-build",
    role: "job",
    jobState: "running",
    sessionClass: "background",
    delegationOrigin: "cli:h2a-delegate",
    parent: "h2a-conductor",
    convId: "9f1c2d3e-4a5b-4c6d-8e7f-001122334455",
    ownerHostSocketPath: "/run/user/1000/h2a/previous-boot.sock",
    pid: 41_777,
    bootId: PREVIOUS_BOOT_ID,
    enrolledAt: nowIso,
    lastSeenAt: nowIso,
    source: "run",
    ...overrides,
  };
}

describe("post-reboot reattachment", () => {
  it("(a) attaches a resumed session by session id, despite a new pid and a new socket", () => {
    // Same session id, resumed after the reboot: new pid, new socket.
    const inventory = makeInventory([
      makeNativeState("h2a-lane-build", {
        socketPath: "/run/user/1000/h2a/current.sock",
        pid: 91_001,
      }),
    ]);

    const resolution = resolveAttachableNativeChild(staleWorkerEntry(), inventory, {
      currentBootId: CURRENT_BOOT_ID,
    });

    expect(resolution.state).toBe("attachable");
    expect(resolution.state === "attachable" && resolution.binding.sessionId).toBe("h2a-lane-build");
    expect(resolution.state === "attachable" && resolution.binding.pid).toBe(91_001);
  });

  it("(a) still refuses a row whose session id belongs to no running session", () => {
    const inventory = makeInventory([
      makeNativeState("h2a-other-lane", { socketPath: "/run/user/1000/h2a/current.sock" }),
    ]);

    expect(resolveAttachableNativeChild(staleWorkerEntry(), inventory).state).toBe("absent");
  });

  it("(a) never attaches a row that ended, whatever the session id says", () => {
    const inventory = makeInventory([
      makeNativeState("h2a-lane-build", { socketPath: "/run/user/1000/h2a/current.sock" }),
    ]);

    const ended = staleWorkerEntry({ endedAt: new Date().toISOString() });
    expect(resolveAttachableNativeChild(ended, inventory).state).toBe("not-native");
  });

  it("(a) refuses a row whose session id is owned by two handles at once", () => {
    const inventory = makeInventory([
      makeNativeState("h2a-lane-build", { socketPath: "/run/user/1000/h2a/host-a.sock" }),
      makeNativeState("h2a-lane-build", { socketPath: "/run/user/1000/h2a/host-b.sock" }),
    ]);

    expect(resolveAttachableNativeChild(staleWorkerEntry(), inventory).state).toBe("ambiguous-owner");
  });

  it("(a) attaches a pre-rc.16 row without bootId via bootTimeMs, while rejecting same-boot socket/pid drift", () => {
    const nowMs = Date.now();
    const bootTimeMs = nowMs - 5_000;
    const preBootIso = new Date(bootTimeMs - 1_000).toISOString();
    const inventory = makeInventory([
      makeNativeState("h2a-lane-build", {
        socketPath: "/run/user/1000/h2a/current.sock",
        pid: 91_001,
      }),
    ]);

    const legacy = staleWorkerEntry({ bootId: undefined, enrolledAt: preBootIso, lastSeenAt: preBootIso });
    expect(
      resolveAttachableNativeChild(legacy, inventory, {
        currentBootId: CURRENT_BOOT_ID,
        currentBootTimeMs: bootTimeMs,
      }).state,
    ).toBe("attachable");

    const sameBoot = staleWorkerEntry({ bootId: CURRENT_BOOT_ID });
    expect(
      resolveAttachableNativeChild(sameBoot, inventory, {
        currentBootId: CURRENT_BOOT_ID,
        currentBootTimeMs: bootTimeMs,
      }).state,
    ).toBe("mismatch");
    expect(registryRowFromAnotherBoot(staleWorkerEntry(), { currentBootId: CURRENT_BOOT_ID })).toBe(true);
    expect(registryRowFromAnotherBoot(sameBoot, { currentBootId: CURRENT_BOOT_ID })).toBe(false);
  });

  it("(a) reattaches an unmanaged claude --resume conductor to its pin and project without duplicates", async () => {
    const { buildLiveRightPanelSnapshot, resolveUnmanagedRows } = await import("./right-panel-snapshot.js");
    const home = makeTempHome();
    const projectCwd = join(home, "src", "fictitious");
    mkdirSync(projectCwd, { recursive: true });
    const registryPath = join(home, "registry.json");
    const convId = "9f1c2d3e-4a5b-4c6d-8e7f-001122334455";
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }), "utf8");
    const nowMs = Date.now();
    const bootTimeMs = nowMs - 60_000;
    const probe = {
      listProcesses: () => [
        { pid: 81_234, ppid: 1, state: "S", argv: ["claude", "--resume", convId], startTimeTicks: 500 },
      ],
      readUid: () => process.getuid?.(),
      readCwd: () => projectCwd,
      bootTimeMs: () => bootTimeMs,
    };

    const unmanaged = resolveUnmanagedRows({
      srcRoot: join(home, "src"),
      configuredProjects: new Set(["fictitious"]),
      registryEntries: [],
      nativeInventory: makeInventory([]),
      nowMs,
      home,
      env: {},
      probe,
      listClaudeSessions: () => [{ pid: 81_234, sessionId: convId, cwd: projectCwd, startedAt: bootTimeMs + 5_000 }],
      roleByConvId: new Map([[convId, "conductor"]]),
    });
    expect(unmanaged).toHaveLength(1);
    expect(unmanaged[0]?.convId).toBe(convId);
    expect(unmanaged[0]?.row.convId).toBe(convId);
    expect(unmanaged[0]?.row.role).toBe("conductor");

    const config = {
      layout: {
        groups: [{
          title: "Fictitious",
          open: true,
          projects: ["fictitious"],
          pinned: [{ convId, label: "fictitious", role: "conductor" }],
        }],
      },
    };
    for (const consultationMode of [false, true] as const) {
      const snap = await buildLiveRightPanelSnapshot({
        home,
        env: {},
        registryPath,
        config,
        currentSessionId: "",
        ...(consultationMode ? { consultationMode: true } : {}),
        h2aRoot: join(home, ".h2a"),
        trackSources: [],
        listTmux: async () => ({ known: true, sessions: [] }),
        collectNative: async () => makeInventory([]),
        unmanagedProbe: probe,
        activeWriterProbes: {
          listTmuxPanes: () => ({ known: true, panes: [] }),
          listClaudeSessions: () => [],
          listProcProcesses: () => [],
        },
      });
      const ws = snap.workspaces.find((w) => w.title === "Fictitious")!;
      expect(ws.pinned?.[0]?.sessionId).toBe("unmanaged:81234");
      expect(ws.pinned?.[0]?.role).toBe("conductor");
      expect(ws.sessions.filter((s) => s.id === "unmanaged:81234")).toHaveLength(1);
    }
  });
});

describe("previous-boot presence rows", () => {
  it("(c) reads a presence written before this boot as closed, even when its pid is recycled", async () => {
    const { readPresenceWorkRecordsForTest } = await import("./right-panel-snapshot.js");
    const home = makeTempHome();
    const h2aRoot = join(home, ".h2a");
    const presenceDir = join(h2aRoot, "presence");
    mkdirSync(presenceDir, { recursive: true });

    const nowIso = new Date().toISOString();
    writeFileSync(
      join(presenceDir, "01ARZ3NDEKTSV4RRFFQ69G5FA0.json"),
      JSON.stringify({
        sessionId: "01ARZ3NDEKTSV4RRFFQ69G5FA0",
        instance: "fictitious-conductor",
        pid: process.pid,
        startedAt: nowIso,
        heartbeatAt: nowIso,
        state: "live",
        interests: { scopes: [], negotiations: [] },
        subscribedTopics: [],
        bootId: PREVIOUS_BOOT_ID,
      }),
      "utf8",
    );

    const read = await readPresenceWorkRecordsForTest(
      h2aRoot,
      Date.parse(nowIso) + 1_000,
      {},
      undefined,
      CURRENT_BOOT_ID,
    );

    expect(read.records).toHaveLength(0);
  });

  it("(c) keeps a presence written during THIS boot alive", async () => {
    const { readPresenceWorkRecordsForTest } = await import("./right-panel-snapshot.js");
    const home = makeTempHome();
    const h2aRoot = join(home, ".h2a");
    const presenceDir = join(h2aRoot, "presence");
    mkdirSync(presenceDir, { recursive: true });

    const nowIso = new Date().toISOString();
    writeFileSync(
      join(presenceDir, "01ARZ3NDEKTSV4RRFFQ69G5FA1.json"),
      JSON.stringify({
        sessionId: "01ARZ3NDEKTSV4RRFFQ69G5FA1",
        instance: "fictitious-conductor",
        pid: process.pid,
        startedAt: nowIso,
        heartbeatAt: nowIso,
        state: "live",
        interests: { scopes: [], negotiations: [] },
        subscribedTopics: [],
        bootId: CURRENT_BOOT_ID,
      }),
      "utf8",
    );

    const read = await readPresenceWorkRecordsForTest(
      h2aRoot,
      Date.parse(nowIso) + 1_000,
      {},
      undefined,
      CURRENT_BOOT_ID,
    );

    expect(read.records.map((record) => record.instance)).toEqual(["fictitious-conductor"]);
  });

  it("(c) closes a pre-rc.16 presence without bootId via bootTimeMs, keeps mirrored and malformed", async () => {
    const { readPresenceWorkRecordsForTest } = await import("./right-panel-snapshot.js");
    const home = makeTempHome();
    const h2aRoot = join(home, ".h2a");
    const presenceDir = join(h2aRoot, "presence");
    mkdirSync(presenceDir, { recursive: true });

    const nowMs = Date.now();
    const bootTimeMs = nowMs - 5_000;
    const preBootIso = new Date(bootTimeMs - 1_000).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    const base = {
      pid: process.pid,
      state: "live",
      interests: { scopes: [], negotiations: [] },
      subscribedTopics: [],
    };
    writeFileSync(
      join(presenceDir, "01ARZ3NDEKTSV4RRFFQ69G5FA2.json"),
      JSON.stringify({ ...base, sessionId: "01ARZ3NDEKTSV4RRFFQ69G5FA2", instance: "fictitious-legacy", startedAt: preBootIso, heartbeatAt: preBootIso }),
      "utf8",
    );
    writeFileSync(
      join(presenceDir, "01ARZ3NDEKTSV4RRFFQ69G5FA3.json"),
      JSON.stringify({ ...base, sessionId: "01ARZ3NDEKTSV4RRFFQ69G5FA3", instance: "fictitious-mirror", startedAt: nowIso, heartbeatAt: nowIso, bootId: PREVIOUS_BOOT_ID, mirroredAt: nowIso }),
      "utf8",
    );
    writeFileSync(
      join(presenceDir, "01ARZ3NDEKTSV4RRFFQ69G5FA4.json"),
      JSON.stringify({ ...base, sessionId: "01ARZ3NDEKTSV4RRFFQ69G5FA4", instance: "fictitious-malformed", startedAt: preBootIso, heartbeatAt: preBootIso, bootId: "not-a-uuid" }),
      "utf8",
    );

    const read = await readPresenceWorkRecordsForTest(
      h2aRoot,
      nowMs + 1_000,
      {},
      undefined,
      CURRENT_BOOT_ID,
      bootTimeMs,
    );

    expect(read.records.map((record) => record.instance).sort()).toEqual([
      "fictitious-malformed",
      "fictitious-mirror",
    ]);
  });
});

describe("registry isLive across boots", () => {
  it("(c) marks pre-rc.16 local-native and local-tmux rows without bootId dead when lastSeenAt predates boot", async () => {
    const { isLive } = await import("../registry.js");
    const nowMs = Date.now();
    const bootTimeMs = nowMs - 5_000;
    const preBootIso = new Date(bootTimeMs - 1_000).toISOString();
    const nativePreRc16 = staleWorkerEntry({
      bootId: undefined,
      pgidBootId: undefined,
      enrolledAt: preBootIso,
      lastSeenAt: preBootIso,
    });
    const tmuxPreRc16 = staleWorkerEntry({
      id: "h2a-lane-tmux",
      kind: "local-tmux",
      tmuxSession: "h2a-lane-tmux",
      bootId: undefined,
      pgidBootId: undefined,
      enrolledAt: preBootIso,
      lastSeenAt: preBootIso,
    });

    expect(
      isLive(nativePreRc16, {
        bootId: CURRENT_BOOT_ID,
        bootTimeMs,
        nativeSessionLiveness: () => true,
      }),
    ).toBe(false);
    expect(
      isLive(tmuxPreRc16, {
        bootId: CURRENT_BOOT_ID,
        bootTimeMs,
        tmuxHasSession: () => true,
      }),
    ).toBe(false);
  });

  it("(4) keeps a current-boot row alive even when an old pgidBootId lingers", async () => {
    const { isLive } = await import("../registry.js");
    const refreshed = staleWorkerEntry({
      bootId: CURRENT_BOOT_ID,
      pgidBootId: PREVIOUS_BOOT_ID,
    });

    expect(
      isLive(refreshed, {
        bootId: CURRENT_BOOT_ID,
        nativeSessionLiveness: () => true,
      }),
    ).toBe(true);
  });
});

describe("folded subagents count suffix", () => {
  it("(3) never renders (0) for a non-repo agent whose delegated children are all folded", async () => {
    const { RightPanelController } = await import("./right-panel.js");
    const chunks: string[] = [];
    const out = {
      isTTY: true,
      columns: 120,
      rows: 24,
      write(chunk: string): boolean {
        chunks.push(String(chunk));
        return true;
      },
    };
    const panel = new RightPanelController({
      stdout: out as unknown as NodeJS.WriteStream,
      snapshot: {
        workspaces: [{
          title: "Fictitious",
          groupKey: "group:fictitious",
          isConfiguredGroup: true,
          open: true,
          members: ["fictitious"],
          sessions: [
            {
              id: "unmanaged:81234",
              label: "fictitious-folded",
              status: "idle",
              project: "fictitious",
              workspace: "fictitious",
              tool: "claude",
              unmanaged: true,
              displayedHere: false,
              controlledElsewhere: false,
              delegatedChildren: [
                { id: "c-folded", label: "done-sub", tool: "claude", state: "done", origin: "claude-subagent", folded: true },
                { id: "c-fold-row", label: "1 fermé", tool: "claude", state: "done", origin: "claude-subagent", fold: true },
              ],
            },
            {
              id: "unmanaged:81235",
              label: "fictitious-active",
              status: "running",
              project: "fictitious",
              workspace: "fictitious",
              tool: "claude",
              unmanaged: true,
              displayedHere: false,
              controlledElsewhere: false,
              delegatedChildren: [
                { id: "c-live-1", label: "live-1", tool: "claude", state: "running", origin: "claude-subagent" },
                { id: "c-live-2", label: "live-2", tool: "claude", state: "running", origin: "claude-subagent" },
              ],
            },
          ],
        }],
        decisions: [],
        attentionCount: 0,
        collapsedLit: false,
        degraded: false,
      },
      autoWidth: true,
      emoji: false,
      side: "left",
      isStatusBarActive: () => false,
    });
    panel.setOpen(true, { focus: true });
    panel.paint();
    const plain = chunks.join("").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
    expect(plain).toContain("fictitious-folded");
    expect(plain).not.toContain("fictitious-folded (0)");
    expect(plain).toContain("fictitious-active (2)");
  });
});

/**
 * (d)/(e) The "stop" wording. A pin renders "arrêt manuel" from ONE field:
 * `stoppedByOwner` (`pinStatusAndTags`, right-panel.ts:2087-2103), which comes
 * from `isConversationStoppedByOwner` over the registry rows
 * (right-panel-snapshot.ts:1742). `restorePolicy: "manual"` is ALSO the
 * posture the restore plan stamps on a session it scans in a worktree one
 * convId-less stop already covered (restore-plan.ts:1310-1350), so a reboot
 * used to show every session of that worktree as manually stopped.
 */
describe("owner-stop wording after a reboot", () => {
  const entryWith = (overrides: Partial<RegistryEntry> = {}): RegistryEntry => ({
    ...staleWorkerEntry(),
    ...overrides,
  });

  it("(e) an unrequested death (previous-boot or same-boot OOM without stopIntent) never reads as a manual stop", async () => {
    const { isEntryStoppedByOwner, isConversationStoppedByOwner } = await import("../registry.js");
    // Previous-boot bare manual stamp.
    const row = entryWith({ restorePolicy: "manual", restorePolicyRevision: 7 });

    expect(isEntryStoppedByOwner(row, { currentBootId: CURRENT_BOOT_ID })).toBe(false);
    expect(
      isConversationStoppedByOwner([row], { convId: "h2a-lane-build" }, {
        currentBootId: CURRENT_BOOT_ID,
      }).stoppedByOwner,
    ).toBe(false);

    // Same-boot OOM/kill on a boot-stamped row carrying bare `manual` WITHOUT
    // `stopIntent`: not an explicit `h2a stop`, never rendered "arrêt manuel".
    const sameBootOom = entryWith({
      restorePolicy: "manual",
      restorePolicyRevision: 7,
      bootId: CURRENT_BOOT_ID,
    });
    expect(isEntryStoppedByOwner(sameBootOom, { currentBootId: CURRENT_BOOT_ID })).toBe(false);
    expect(
      isConversationStoppedByOwner([sameBootOom], { convId: "h2a-lane-build" }, {
        currentBootId: CURRENT_BOOT_ID,
      }).stoppedByOwner,
    ).toBe(false);

    // ConvId-less stop from a previous boot must not spill via slug in exactStopTargets.
    const prevConvLess = entryWith({
      id: "lane-build",
      convId: undefined,
      tmuxSession: "remote-lane-build",
      restorePolicy: "manual",
      stopIntent: {
        opId: "op-fictitious-prev",
        revision: 5,
        state: "effect.succeeded",
        requestedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    expect(
      isConversationStoppedByOwner([prevConvLess], { managedName: "h2a-lane-build" }, {
        currentBootId: CURRENT_BOOT_ID,
      }).stoppedByOwner,
    ).toBe(false);
  });

  it("(e) keeps an explicit h2a stop recorded in this boot, even on a pre-reboot row", async () => {
    const {
      finalizeOwnerStopIntent,
      isEntryStoppedByOwner,
      loadRegistry,
      markStoppedByOwner,
      recordOwnerStopIntent,
    } = await import("../registry.js");
    const home = makeTempHome();
    const regPath = join(home, "registry.json");
    const preRebootRow = entryWith({ bootId: PREVIOUS_BOOT_ID, pgidBootId: PREVIOUS_BOOT_ID });
    writeFileSync(regPath, JSON.stringify({ version: 1, entries: [preRebootRow] }), "utf8");

    const receipt = recordOwnerStopIntent(
      { convId: preRebootRow.convId, id: preRebootRow.id, managedName: preRebootRow.tmuxSession },
      { path: regPath, currentBootId: CURRENT_BOOT_ID },
    );
    finalizeOwnerStopIntent(
      { convId: preRebootRow.convId, id: preRebootRow.id, managedName: preRebootRow.tmuxSession },
      { opId: receipt.opId, state: "effect.succeeded" },
      { path: regPath, currentBootId: CURRENT_BOOT_ID },
    );
    const loaded = loadRegistry(regPath);
    expect(loaded.state).toBe("ok");
    const updated = loaded.state === "ok" ? loaded.entries[0] : undefined;
    expect(updated?.bootId).toBe(CURRENT_BOOT_ID);
    expect(isEntryStoppedByOwner(updated, { currentBootId: CURRENT_BOOT_ID })).toBe(true);
    expect(isEntryStoppedByOwner({ ...updated!, bootId: PREVIOUS_BOOT_ID }, { currentBootId: CURRENT_BOOT_ID })).toBe(false);

    // Direct markStoppedByOwner also stamps currentBootId on a fresh row.
    const regPath2 = join(home, "registry-2.json");
    writeFileSync(regPath2, JSON.stringify({ version: 1, entries: [preRebootRow] }), "utf8");
    markStoppedByOwner(
      { convId: preRebootRow.convId, id: preRebootRow.id, managedName: preRebootRow.tmuxSession },
      { path: regPath2, currentBootId: CURRENT_BOOT_ID },
    );
    const loaded2 = loadRegistry(regPath2);
    const updated2 = loaded2.state === "ok" ? loaded2.entries[0] : undefined;
    expect(updated2?.bootId).toBe(CURRENT_BOOT_ID);
    expect(isEntryStoppedByOwner(updated2, { currentBootId: CURRENT_BOOT_ID })).toBe(true);
  });

  it("(e) keeps an in-flight pending stop in this boot, clears a previous-boot pending stop", async () => {
    const { isEntryStoppedByOwner } = await import("../registry.js");
    const requestedAt = new Date().toISOString();
    const inFlight = entryWith({
      bootId: CURRENT_BOOT_ID,
      restorePolicy: "manual",
      stopIntent: {
        opId: "op-fictitious-0002",
        revision: 8,
        state: "pending",
        requestedAt,
        updatedAt: requestedAt,
      },
    });

    expect(isEntryStoppedByOwner(inFlight, { currentBootId: CURRENT_BOOT_ID })).toBe(true);
    expect(
      isEntryStoppedByOwner({ ...inFlight, bootId: PREVIOUS_BOOT_ID }, {
        currentBootId: CURRENT_BOOT_ID,
      }),
    ).toBe(false);
  });

  it("(d) projects an interrupted pin, not a manual stop, for a previous-boot stamp", async () => {
    const { resolvePinnedRowsForGroup } = await import("./right-panel-snapshot.js");
    const row = entryWith({ restorePolicy: "manual", restorePolicyRevision: 3 });
    const group = {
      title: "Fictitious",
      projects: ["/home/tester/src/fictitious"],
      pinned: [{ convId: row.convId!, label: "lane-build" }],
    } as unknown as Parameters<typeof resolvePinnedRowsForGroup>[0]["group"];

    const afterReboot = resolvePinnedRowsForGroup({
      group,
      home: "/home/tester",
      registryEntries: [row],
      currentBootId: CURRENT_BOOT_ID,
    });
    expect(afterReboot.pinned[0]?.stoppedByOwner).toBeUndefined();
    expect(afterReboot.pinned[0]?.reason).not.toBe("stopped-by-owner");

    // Same epoch with explicit stopIntent: pin keeps rendering the owner stop.
    const requestedAt = new Date().toISOString();
    const sameBoot = resolvePinnedRowsForGroup({
      group,
      home: "/home/tester",
      registryEntries: [entryWith({
        restorePolicy: "manual",
        restorePolicyRevision: 3,
        bootId: CURRENT_BOOT_ID,
        stopIntent: {
          opId: "op-fictitious-0003",
          revision: 3,
          state: "effect.succeeded",
          requestedAt,
          updatedAt: requestedAt,
        },
      })],
      currentBootId: CURRENT_BOOT_ID,
    });
    expect(sameBoot.pinned[0]?.stoppedByOwner).toBe(true);
    expect(sameBoot.pinned[0]?.reason).toBe("stopped-by-owner");
  });
});

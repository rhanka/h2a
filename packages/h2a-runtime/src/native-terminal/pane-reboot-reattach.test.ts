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
import { resolveAttachableNativeChild } from "./subagent-projection.js";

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
    pgidBootId: PREVIOUS_BOOT_ID,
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
});

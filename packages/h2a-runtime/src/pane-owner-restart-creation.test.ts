import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-ignore Shared test-only boundary; excluded from the production build.
import {
  createPrivateTestDirectory,
  installNativeTestEnvironment,
  nativeTestEnvironment,
} from "../../h2a/test/helpers/native-isolation.js";
import { NativeTerminalHost } from "./native-terminal/host.js";
import type { PtyHandle } from "./pty.js";
import * as registry from "./registry.js";
import type { RegistryEntry } from "./registry.js";
import { executeStrictOwnerStopLaunch, resolveStrictOwnerStopResume } from "./owner-stop-resume.js";
import { tryAcquireResumeLaunchClaim } from "./relaunch.js";

const nativeSessionLiveness = vi.hoisted(() => vi.fn());
const nativeSessionState = vi.hoisted(() => vi.fn());
const nativeHostAvailable = vi.hoisted(() => vi.fn());
const startNativeSession = vi.hoisted(() => vi.fn());
const startNativeSessionSingleShot = vi.hoisted(() => vi.fn());
const attachNativeSession = vi.hoisted(() => vi.fn());
const killNativeSessionTree = vi.hoisted(() => vi.fn());
const listNativeSessions = vi.hoisted(() => vi.fn());
const tmuxHasSession = vi.hoisted(() => vi.fn());
const acquireLlmMeshSessionEnv = vi.hoisted(() => vi.fn());
const collectActiveWritersSpy = vi.hoisted(() => vi.fn());
const unexpectedNativeSpawns = vi.hoisted(() => vi.fn());

vi.mock("./proc-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proc-identity.js")>()),
  readBootId: () => "fake-boot",
  readProcessStartTime: (pid: number) => (pid === process.pid ? 12345 : undefined),
}));

vi.mock("./native-host.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native-host.js")>();
  return {
    ...actual,
    nativeSessionLiveness,
    nativeSessionState,
    nativeSessionStateAsync: async (name: string) => nativeSessionState(name),
    nativeHostAvailable,
    startNativeSession,
    startNativeSessionSingleShot,
    attachNativeSession,
    killNativeSessionTree,
    listNativeSessions,
  };
});

vi.mock("./tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tmux.js")>()),
  tmuxAvailable: () => false,
  tmuxHasSession,
  listLocalSessions: () => [],
  listLocalSessionsWithDiagnostics: () => ({ sessions: [], known: true }),
  findLocalSession: () => undefined,
  resolveLocalSession: () => ({ kind: "missing" as const }),
}));

vi.mock("./gateway-host/daemon.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-host/daemon.js")>()),
  acquireLlmMeshSessionEnv,
  startGateway: vi.fn(async () => {
    throw new Error("test: no real gateway");
  }),
}));

vi.mock("./native-terminal/active-writers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./native-terminal/active-writers.js")>();
  return {
    ...actual,
    collectActiveWriters: (...args: Parameters<typeof actual.collectActiveWriters>) =>
      collectActiveWritersSpy(...args),
  };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((command: string, ...rest: unknown[]) => {
      const first = rest[0];
      if (Array.isArray(first) && first.some((arg) => /native-terminal\/(op|process)\.[jt]s/.test(String(arg)))) {
        unexpectedNativeSpawns(command, ...rest);
        return { status: 1, stdout: "", stderr: "unexpected native spawn", error: undefined };
      }
      if (command === "tmux") {
        return { status: 1, stdout: "", stderr: "", error: undefined };
      }
      return (actual.spawnSync as (...a: unknown[]) => unknown)(command, ...rest);
    }) as typeof actual.spawnSync,
  };
});

const activeWritersActual = await vi.importActual<typeof import("./native-terminal/active-writers.js")>(
  "./native-terminal/active-writers.js",
);
const { NativeLaunchAdmissionError } = await import("./native-host.js");
const { main } = await import("./index.js");

const CONV_ID = "55df3ee1-26e5-4db4-b203-16e6cd5b8372";
const STAMP = "2026-01-01T00:00:00.000Z";
const MANAGED_NAME = "h2a-fake-pane";

let scratch: string;
let restoreEnvironment: () => void;
let stdoutLines: string[];
let stderrLines: string[];
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;

function registryPath(): string {
  return join(scratch, ".config", "sentropic", "h2a", "registry.json");
}

function writeEntries(entries: readonly Record<string, unknown>[]): void {
  const path = registryPath();
  mkdirSync(join(scratch, ".config", "sentropic", "h2a"), { recursive: true });
  writeFileSync(path, JSON.stringify({ version: 1, entries }, null, 2), "utf8");
}

function baseEntry(over: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id: "fake-pane",
    label: "fake-pane",
    tmuxSession: MANAGED_NAME,
    kind: "local-native",
    tool: "claude",
    cwd: "/fictitious/project",
    convId: CONV_ID,
    source: "run",
    sessionClass: "human",
    enrolledAt: STAMP,
    lastSeenAt: STAMP,
    launchConfigCapturedAt: STAMP,
    remoteControlName: "custom-rc",
    ...over,
  };
}

function seedStoppedEntry(row: RegistryEntry): { opId: string; revision: number } {
  writeEntries([row]);
  const target = {
    id: row.id,
    kind: "local-native" as const,
    managedName: row.tmuxSession ?? MANAGED_NAME,
    convId: row.convId ?? CONV_ID,
  };
  const receipt = registry.recordOwnerStopIntent(
    {
      ...target,
      nativeStop: {
        generation: "fake-generation",
        incarnation: "fake-pty",
        bindingConvId: row.convId ?? CONV_ID,
      },
    },
    { path: registryPath(), currentBootId: "fake-boot" },
  );
  registry.finalizeOwnerStopIntent(
    target,
    { opId: receipt.opId, state: "effect.succeeded" },
    { path: registryPath(), currentBootId: "fake-boot" },
  );
  const loaded = registry.loadRegistry(registryPath());
  if (loaded.state !== "ok") {
    throw new Error("fixture: unreadable registry");
  }
  const match = loaded.entries.find((e) => e.id === row.id);
  if (!match?.stopIntent) {
    throw new Error("fixture: could not load stopped entry");
  }
  return {
    opId: match.stopIntent.opId,
    revision: match.stopIntent.revision,
  };
}

async function runResume(args: readonly string[]): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | undefined;
}> {
  stdoutLines = [];
  stderrLines = [];
  process.exitCode = undefined;
  const code = await main(["node", "h2a", "resume", ...args]);
  const stdout = stdoutLines.join("");
  const stderr = stderrLines.join("");
  let json: Record<string, unknown> | undefined;
  if (stdout.trim().length > 0) {
    json = JSON.parse(stdout.trim()) as Record<string, unknown>;
  }
  return { code, stdout, stderr, json };
}

beforeEach(() => {
  scratch = createPrivateTestDirectory("pane-f-r9-");
  restoreEnvironment = installNativeTestEnvironment(
    nativeTestEnvironment(scratch, { REMOTE_CLI_CONFIG_HOME: scratch }),
  );
  process.exitCode = undefined;
  unexpectedNativeSpawns.mockClear();
  nativeSessionLiveness.mockReset().mockReturnValue(false);
  nativeSessionState.mockReset().mockReturnValue({ state: "absent" });
  nativeHostAvailable.mockReset().mockReturnValue({ ok: true });
  startNativeSession.mockReset().mockImplementation((_p, _c, _cwd, _a, label: string) => ({
    name: `h2a-${label}`,
    slug: label,
    pid: 4242,
    agentPid: 4243,
  }));
  startNativeSessionSingleShot.mockReset().mockImplementation(async (_p, _c, _cwd, _a, label: string) => ({
    name: `h2a-${label}`,
    slug: label,
    pid: 4342,
    socketPath: join(scratch, "fake.sock"),
    generation: "fake-generation",
  }));
  attachNativeSession.mockReset().mockReturnValue(0);
  killNativeSessionTree.mockReset().mockReturnValue(true);
  listNativeSessions.mockReset().mockReturnValue([]);
  tmuxHasSession.mockReset().mockReturnValue(false);
  acquireLlmMeshSessionEnv.mockReset().mockResolvedValue({});
  collectActiveWritersSpy
    .mockReset()
    .mockImplementation((...args: Parameters<typeof activeWritersActual.collectActiveWriters>) =>
      activeWritersActual.collectActiveWriters(...args),
    );
  stdoutLines = [];
  stderrLines = [];
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    stdoutLines.push(String(chunk));
    return true;
  }) as never);
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    stderrLines.push(String(chunk));
    return true;
  }) as never);
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  restoreEnvironment();
});

describe("serialized fresh creation and competing-writer exclusion (#997 F)", () => {
  it("pane_restart_rejects_stale_stop_revision_and_competing_writer", async () => {
    const valid = seedStoppedEntry(baseEntry());
    const loaded = registry.loadRegistry(registryPath());
    if (loaded.state !== "ok" || !loaded.entries[0]) {
      throw new Error("fixture: unreadable registry");
    }
    const stoppedRow = loaded.entries[0];

    // 1. Live local-native row sharing convId without recorded agentPid must still refuse.
    writeEntries([
      stoppedRow,
      baseEntry({
        id: "other-native-no-pid",
        tmuxSession: "h2a-other-native",
        bootId: "fake-boot",
      }),
    ]);
    nativeSessionLiveness.mockImplementation((name: string) => name === "h2a-other-native");
    const pidlessNative = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(pidlessNative.code).not.toBe(0);
    expect(pidlessNative.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "competing-writer" });
    expect(startNativeSession).not.toHaveBeenCalled();

    // 2. External claude-session / proc writer detected by collectActiveWriters must refuse.
    nativeSessionLiveness.mockReturnValue(false);
    writeEntries([stoppedRow]);
    collectActiveWritersSpy.mockResolvedValueOnce({
      nativeByConvId: new Map(),
      externalByConvId: new Map([
        [CONV_ID, { source: "claude-session", pid: 9001, detail: "claude pid 9001" }],
      ]),
      tmuxKnown: true,
      registryKnown: true,
      unreadableConvIds: new Set(),
    });
    const externalRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(externalRes.code).not.toBe(0);
    expect(externalRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "competing-writer" });
    expect(startNativeSession).not.toHaveBeenCalled();

    // 3. Stopping target and exited target with surviving process group must refuse.
    nativeSessionState.mockReturnValueOnce({
      state: "found",
      session: { status: "stopping" },
    });
    const stoppingRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(stoppingRes.code).not.toBe(0);
    expect(stoppingRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "target-live" });
    expect(startNativeSession).not.toHaveBeenCalled();

    nativeSessionState.mockReturnValueOnce({
      state: "found",
      session: { status: "exited", exit: { exitCode: 0 }, processGroupEmpty: false },
    });
    const nonEmptyGroupRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(nonEmptyGroupRes.code).not.toBe(0);
    expect(nonEmptyGroupRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false });
    expect(startNativeSession).not.toHaveBeenCalled();

    // 4. Newer stop intent landing during async writer collection must refuse before creation.
    nativeSessionState.mockReturnValue({ state: "absent" });
    collectActiveWritersSpy.mockImplementationOnce(
      async (...args: Parameters<typeof activeWritersActual.collectActiveWriters>) => {
        registry.recordOwnerStopIntent(
          { id: "fake-pane", managedName: MANAGED_NAME, convId: CONV_ID, kind: "local-native" },
          { path: registryPath(), currentBootId: "fake-boot", opId: "stop-raced" },
        );
        return activeWritersActual.collectActiveWriters(...args);
      },
    );
    const racedStopRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(racedStopRes.code).not.toBe(0);
    expect(racedStopRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false });
    expect(startNativeSession).not.toHaveBeenCalled();

    // 5. Unexpectedly live PTY at creation must refuse adoption via refuseExisting + beforeCreate.
    const fresh = seedStoppedEntry(baseEntry());
    startNativeSession.mockImplementationOnce(() => {
      throw new NativeLaunchAdmissionError({ code: "native-name-collision", id: MANAGED_NAME });
    });
    const adoptionBlocked = await runResume([
      "fake-pane",
      "--from-owner-stop",
      fresh.opId,
      "--stop-revision",
      String(fresh.revision),
      "--json",
    ]);
    expect(adoptionBlocked.code).not.toBe(0);
    expect(adoptionBlocked.json).toMatchObject({ kind: "h2a.resume.result", ok: false, state: "refused" });
    expect(startNativeSession).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(Array),
      "fake-pane",
      expect.objectContaining({
        refuseExisting: true,
        beforeCreate: expect.any(Function),
      }),
    );
  });

  it("concurrent_pane_restarts_create_exactly_one_conversation_writer", async () => {
    const valid = seedStoppedEntry(baseEntry());
    let releaseGateway!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGateway = resolve;
    });
    collectActiveWritersSpy.mockImplementationOnce(
      async (...args: Parameters<typeof activeWritersActual.collectActiveWriters>) => {
        await gate;
        return activeWritersActual.collectActiveWriters(...args);
      },
    );

    stdoutLines = [];
    const first = main([
      "node",
      "h2a",
      "resume",
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    await vi.waitFor(() => expect(collectActiveWritersSpy).toHaveBeenCalledTimes(1));

    const second = await main([
      "node",
      "h2a",
      "resume",
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(second).not.toBe(0);
    expect(startNativeSession).not.toHaveBeenCalled();
    process.exitCode = undefined;

    releaseGateway();
    expect(await first).toBe(0);
    expect(startNativeSession).toHaveBeenCalledTimes(1);

    const parsedResults = stdoutLines
      .join("")
      .trim()
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsedResults).toHaveLength(2);
    expect(parsedResults.filter((r) => r.ok === true && r.state === "resumed")).toHaveLength(1);
    expect(parsedResults.filter((r) => r.ok === false && r.state === "refused")).toHaveLength(1);

    // Concurrent restarts targeting two distinct stopped rows sharing the same convId.
    startNativeSession.mockClear();
    collectActiveWritersSpy.mockClear();
    let releaseTwinGate!: () => void;
    const twinGate = new Promise<void>((resolve) => {
      releaseTwinGate = resolve;
    });
    collectActiveWritersSpy.mockImplementationOnce(
      async (...args: Parameters<typeof activeWritersActual.collectActiveWriters>) => {
        await twinGate;
        return activeWritersActual.collectActiveWriters(...args);
      },
    );
    writeEntries([
      baseEntry({
        id: "pane-a",
        tmuxSession: "h2a-pane-a",
        restorePolicy: "manual",
        restorePolicyRevision: 2,
        bootId: "fake-boot",
        stopIntent: {
          opId: "stop-a",
          revision: 2,
          state: "effect.succeeded",
          requestedAt: STAMP,
          updatedAt: STAMP,
          convId: CONV_ID,
          nativeStop: {
            managedName: "h2a-pane-a",
            generation: "fake-generation",
            incarnation: "fake-pty-a",
            verifiedConvId: CONV_ID,
            launch: {
              tool: "claude",
              cwd: "/fictitious/project",
              launchConfigCapturedAt: STAMP,
              remoteControlName: "custom-rc",
              memoryMaxBytes: null,
            },
          },
        },
      }),
      baseEntry({
        id: "pane-b",
        tmuxSession: "h2a-pane-b",
        restorePolicy: "manual",
        restorePolicyRevision: 2,
        bootId: "fake-boot",
        stopIntent: {
          opId: "stop-b",
          revision: 2,
          state: "effect.succeeded",
          requestedAt: STAMP,
          updatedAt: STAMP,
          convId: CONV_ID,
          nativeStop: {
            managedName: "h2a-pane-b",
            generation: "fake-generation",
            incarnation: "fake-pty-b",
            verifiedConvId: CONV_ID,
            launch: {
              tool: "claude",
              cwd: "/fictitious/project",
              launchConfigCapturedAt: STAMP,
              remoteControlName: "custom-rc",
              memoryMaxBytes: null,
            },
          },
        },
      }),
    ]);
    const twinA = main([
      "node",
      "h2a",
      "resume",
      "pane-a",
      "--from-owner-stop",
      "stop-a",
      "--stop-revision",
      "2",
      "--json",
    ]);
    await vi.waitFor(() => expect(collectActiveWritersSpy).toHaveBeenCalledTimes(1));
    const twinBExit = await main([
      "node",
      "h2a",
      "resume",
      "pane-b",
      "--from-owner-stop",
      "stop-b",
      "--stop-revision",
      "2",
      "--json",
    ]);
    expect(twinBExit).not.toBe(0);
    process.exitCode = undefined;
    releaseTwinGate();
    expect(await twinA).toBe(0);
    expect(startNativeSession).toHaveBeenCalledTimes(1);

    // Concurrent `h2a run --resume <CONV_ID>` must yield while strict restart holds claim.
    startNativeSession.mockClear();
    startNativeSessionSingleShot.mockClear();
    collectActiveWritersSpy.mockClear();
    const freshForRun = seedStoppedEntry(baseEntry());
    const projDir = join(scratch, "fictitious-proj");
    mkdirSync(projDir, { recursive: true });
    let releaseRunGate!: () => void;
    const runGate = new Promise<void>((resolve) => {
      releaseRunGate = resolve;
    });
    collectActiveWritersSpy.mockImplementationOnce(
      async (...args: Parameters<typeof activeWritersActual.collectActiveWriters>) => {
        await runGate;
        return activeWritersActual.collectActiveWriters(...args);
      },
    );
    const strictFirst = main([
      "node",
      "h2a",
      "resume",
      "fake-pane",
      "--from-owner-stop",
      freshForRun.opId,
      "--stop-revision",
      String(freshForRun.revision),
      "--json",
    ]);
    await vi.waitFor(() => expect(collectActiveWritersSpy).toHaveBeenCalledTimes(1));
    await main(["node", "h2a", "run", "claude", "--resume", CONV_ID, "--no-attach", projDir]);
    expect(startNativeSessionSingleShot).not.toHaveBeenCalled();
    process.exitCode = undefined;
    releaseRunGate();
    expect(await strictFirst).toBe(0);
    expect(startNativeSession).toHaveBeenCalledTimes(1);
    expect(startNativeSessionSingleShot).not.toHaveBeenCalled();

    // Post-create race: newer stop intent during startNativeSession rolls back the new PTY.
    startNativeSession.mockClear();
    killNativeSessionTree.mockClear();
    acquireLlmMeshSessionEnv.mockReset().mockResolvedValue({});
    const raced = seedStoppedEntry(baseEntry());
    startNativeSession.mockImplementationOnce((_p, _c, _cwd, _a, label: string) => {
      registry.recordOwnerStopIntent(
        { id: "fake-pane", managedName: MANAGED_NAME, convId: CONV_ID, kind: "local-native" },
        { path: registryPath(), currentBootId: "fake-boot", opId: "stop-post-create" },
      );
      return { name: `h2a-${label}`, slug: label, pid: 4545, agentPid: 4546 };
    });
    const postRace = await runResume([
      "fake-pane",
      "--from-owner-stop",
      raced.opId,
      "--stop-revision",
      String(raced.revision),
      "--json",
    ]);
    expect(postRace.code).not.toBe(0);
    expect(postRace.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "stop-operation-mismatch" });
    expect(killNativeSessionTree).toHaveBeenCalledWith(MANAGED_NAME);
    const afterPostRace = registry.loadRegistry(registryPath());
    expect(afterPostRace.state).toBe("ok");
    if (afterPostRace.state === "ok") {
      expect(afterPostRace.entries[0]?.stopIntent?.opId).toBe("stop-post-create");
    }

    // NativeTerminalHost.createAsync serializes concurrent fenced creations via registry lock.
    let spawnCount = 0;
    const host = new NativeTerminalHost({
      generation: "fenced-gen",
      replayBytesPerSession: 1024,
      registryPath: join(scratch, "host-registry.json"),
      readLeaderStartTime: () => 12345,
      spawner: () => {
        spawnCount += 1;
        const pty: PtyHandle = {
          pid: 51000 + spawnCount,
          pgid: 51000 + spawnCount,
          cols: 80,
          rows: 24,
          write: () => {},
          resize: () => {},
          kill: () => {},
          onData: () => ({ dispose: () => {} }),
          onExit: () => ({ dispose: () => {} }),
        };
        return pty;
      },
    });
    try {
      const createOpts = {
        id: MANAGED_NAME,
        command: "fake-agent",
        args: [],
        cwd: "/fictitious/project",
        env: {},
        cols: 80,
        rows: 24,
        launchFence: { generation: "fenced-gen", incarnation: "12345678-1234-4234-8234-123456789abc" },
      };
      const [c1, c2] = await Promise.allSettled([
        host.createAsync(createOpts),
        host.createAsync({
          ...createOpts,
          launchFence: { generation: "fenced-gen", incarnation: "22345678-1234-4234-8234-123456789abc" },
        }),
      ]);
      expect(spawnCount).toBe(1);
      expect([c1, c2].filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect([c1, c2].filter((r) => r.status === "rejected")).toHaveLength(1);
    } finally {
      host.stopAll();
    }
  });

  it("pane_restart_post_create_rollback_unproven_kill_is_unresolved", async () => {
    const failedKill = seedStoppedEntry(baseEntry());
    let probesAtStart = 0;
    startNativeSession.mockImplementationOnce((_p, _c, _cwd, _a, label: string) => {
      probesAtStart = nativeSessionState.mock.calls.length;
      registry.recordOwnerStopIntent(
        { id: "fake-pane", managedName: MANAGED_NAME, convId: CONV_ID, kind: "local-native" },
        { path: registryPath(), currentBootId: "fake-boot", opId: "stop-post-create-failed-kill" },
      );
      return { name: `h2a-${label}`, slug: label, pid: 4645, agentPid: 4646 };
    });
    killNativeSessionTree.mockReturnValueOnce(false);
    const falseKill = await runResume([
      "fake-pane",
      "--from-owner-stop",
      failedKill.opId,
      "--stop-revision",
      String(failedKill.revision),
      "--json",
    ]);
    expect(falseKill.code).not.toBe(0);
    expect(falseKill.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "rollback-unresolved" });
    expect(killNativeSessionTree).toHaveBeenCalledWith(MANAGED_NAME);
    expect(nativeSessionState.mock.calls.length).toBeGreaterThan(probesAtStart);

    const thrownKill = seedStoppedEntry(baseEntry());
    killNativeSessionTree.mockClear();
    startNativeSession.mockImplementationOnce((_p, _c, _cwd, _a, label: string) => {
      registry.recordOwnerStopIntent(
        { id: "fake-pane", managedName: MANAGED_NAME, convId: CONV_ID, kind: "local-native" },
        { path: registryPath(), currentBootId: "fake-boot", opId: "stop-post-create-thrown-kill" },
      );
      return { name: `h2a-${label}`, slug: label, pid: 4745, agentPid: 4746 };
    });
    killNativeSessionTree.mockImplementationOnce(() => {
      throw new Error("fake kill failure");
    });
    const thrownRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      thrownKill.opId,
      "--stop-revision",
      String(thrownKill.revision),
      "--json",
    ]);
    expect(thrownRes.code).not.toBe(0);
    expect(thrownRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "rollback-unresolved" });
    expect(killNativeSessionTree).toHaveBeenCalledWith(MANAGED_NAME);
  });

  it("pane_restart_revalidation_uses_scored_row_and_prepared_launch", async () => {
    const valid = seedStoppedEntry(baseEntry());
    const loaded = registry.loadRegistry(registryPath());
    if (loaded.state !== "ok" || !loaded.entries[0]?.stopIntent) {
      throw new Error("fixture: unreadable registry");
    }
    const validRow = loaded.entries[0];
    const staleRow = {
      ...validRow,
      endedAt: STAMP,
      restorePolicyRevision: 1,
      stopIntent: { ...validRow.stopIntent, opId: "old-stop", revision: 1 },
    };
    writeEntries([staleRow, validRow]);
    const scored = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(scored.code).toBe(0);
    expect(scored.json).toMatchObject({ kind: "h2a.resume.result", ok: true, state: "resumed" });
    expect(scored.stderr).toContain("is still stopped-by-owner: a background resume does not release the stop");
    expect(startNativeSession).toHaveBeenCalledTimes(1);

    startNativeSession.mockClear();
    const fresh = seedStoppedEntry(baseEntry());
    collectActiveWritersSpy.mockImplementationOnce(
      async (...args: Parameters<typeof activeWritersActual.collectActiveWriters>) => {
        const current = registry.loadRegistry(registryPath());
        if (current.state !== "ok") {
          throw new Error("fixture: unreadable registry");
        }
        writeEntries(current.entries.map((entry) => {
          if (entry.id !== "fake-pane" || !entry.stopIntent?.nativeStop?.launch) {
            return entry;
          }
          return {
            ...entry,
            cwd: "/fictitious/other",
            stopIntent: {
              ...entry.stopIntent,
              nativeStop: {
                ...entry.stopIntent.nativeStop,
                launch: { ...entry.stopIntent.nativeStop.launch, cwd: "/fictitious/other" },
              },
            },
          };
        }));
        return activeWritersActual.collectActiveWriters(...args);
      },
    );
    const changedLaunch = await runResume([
      "fake-pane",
      "--from-owner-stop",
      fresh.opId,
      "--stop-revision",
      String(fresh.revision),
      "--json",
    ]);
    expect(changedLaunch.code).not.toBe(0);
    expect(changedLaunch.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "launch-unverified" });
    expect(startNativeSession).not.toHaveBeenCalled();
  });

  it("pane_restart_launch_uses_one_registry_source_and_enrolls_under_claim", async () => {
    const altPath = join(scratch, "alt-registry.json");
    writeFileSync(altPath, JSON.stringify({ version: 1, entries: [baseEntry()] }, null, 2), "utf8");
    const target = { id: "fake-pane", kind: "local-native" as const, managedName: MANAGED_NAME, convId: CONV_ID };
    const receipt = registry.recordOwnerStopIntent(
      {
        ...target,
        nativeStop: { generation: "fake-generation", incarnation: "fake-pty", bindingConvId: CONV_ID },
      },
      { path: altPath, currentBootId: "fake-boot" },
    );
    registry.finalizeOwnerStopIntent(
      target,
      { opId: receipt.opId, state: "effect.succeeded" },
      { path: altPath, currentBootId: "fake-boot" },
    );
    const loadedAlt = registry.loadRegistry(altPath);
    if (loadedAlt.state !== "ok" || !loadedAlt.entries[0]?.stopIntent) {
      throw new Error("fixture: unreadable alt registry");
    }
    const altStop = loadedAlt.entries[0].stopIntent;
    writeEntries([]);
    const res = resolveStrictOwnerStopResume(
      "fake-pane",
      { fromOwnerStop: altStop.opId, stopRevision: String(altStop.revision), json: true },
      {
        loadRegistry: () => registry.loadRegistry(altPath),
        probeNativeSession: () => "dead",
        currentBootId: "fake-boot",
      },
    );
    if (!res.active || !res.ok) {
      throw new Error("fixture: strict resolution failed");
    }
    let enrollCalls = 0;
    let claimHeld = false;
    const deps = {
      res,
      loadRegistry: () => registry.loadRegistry(altPath),
      registryPath: altPath,
      probeNativeSession: () => "dead" as const,
      nativeSessionState: () => ({ state: "absent" as const }),
      prepareLaunch: async () => ({ cwd: "/fictitious/project", args: [] as readonly string[] }),
      startSession: (_cwd: string, _argv: readonly string[], slug: string, bc: () => void) => {
        bc();
        return { name: MANAGED_NAME, slug, pid: 4242 };
      },
      killSession: () => true,
      enroll: () => {
        enrollCalls += 1;
        const again = tryAcquireResumeLaunchClaim(CONV_ID);
        claimHeld = again === undefined;
        again?.release();
      },
    };
    const launched = await executeStrictOwnerStopLaunch(deps);
    expect(launched.ok).toBe(true);
    expect(enrollCalls).toBe(1);
    expect(claimHeld).toBe(true);
    const after = tryAcquireResumeLaunchClaim(CONV_ID);
    expect(after).toBeDefined();
    after?.release();
  });
});

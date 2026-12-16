import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-ignore Shared test-only boundary; excluded from the production build.
import {
  createPrivateTestDirectory,
  installNativeTestEnvironment,
  nativeTestEnvironment,
} from "../../h2a/test/helpers/native-isolation.js";
import * as registry from "./registry.js";
import type { RegistryEntry } from "./registry.js";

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

    // 3. Exited target with surviving process group (processGroupEmpty: false) must refuse.
    nativeSessionState.mockReturnValueOnce({
      state: "found",
      session: { status: "exited", exit: { exitCode: 0, processGroupEmpty: false } },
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

    // 4. Newer stop intent landing during async gateway prep must refuse before creation.
    nativeSessionState.mockReturnValue({ state: "absent" });
    acquireLlmMeshSessionEnv.mockImplementationOnce(async () => {
      registry.recordOwnerStopIntent(
        { id: "fake-pane", managedName: MANAGED_NAME, convId: CONV_ID, kind: "local-native" },
        { path: registryPath(), currentBootId: "fake-boot", opId: "stop-raced" },
      );
      return {};
    });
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
});

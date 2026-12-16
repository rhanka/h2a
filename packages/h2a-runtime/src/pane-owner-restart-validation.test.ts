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
const attachNativeSession = vi.hoisted(() => vi.fn());
const killNativeSessionTree = vi.hoisted(() => vi.fn());
const listNativeSessions = vi.hoisted(() => vi.fn());
const unexpectedNativeSpawns = vi.hoisted(() => vi.fn());

vi.mock("./proc-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proc-identity.js")>()),
  readBootId: () => "66666666-7777-8888-9999-aaaaaaaaaaaa",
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
    attachNativeSession,
    killNativeSessionTree,
    listNativeSessions,
  };
});

vi.mock("./tmux.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tmux.js")>()),
  tmuxAvailable: () => false,
  listLocalSessions: () => [],
  listLocalSessionsWithDiagnostics: () => ({ sessions: [], known: true }),
  findLocalSession: () => undefined,
  resolveLocalSession: () => ({ kind: "missing" as const }),
}));

vi.mock("./gateway-host/daemon.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./gateway-host/daemon.js")>()),
  acquireLlmMeshSessionEnv: vi.fn(async () => ({})),
  startGateway: vi.fn(async () => {
    throw new Error("test: no real gateway");
  }),
}));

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

const { main } = await import("./index.js");

const CONV_ID = "44df3ee1-26e5-4db4-b203-16e6cd5b8371";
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

function seedStoppedEntry(
  row: RegistryEntry,
  opts: {
    bindingConvId?: string;
    finalize?: "effect.succeeded" | "effect.unknown" | "effect.failed" | "none";
  } = {},
): { opId: string; revision: number } {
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
        bindingConvId: opts.bindingConvId ?? CONV_ID,
      },
    },
    { path: registryPath(), currentBootId: "66666666-7777-8888-9999-aaaaaaaaaaaa" },
  );
  if (opts.finalize !== "none") {
    registry.finalizeOwnerStopIntent(
      target,
      { opId: receipt.opId, state: opts.finalize ?? "effect.succeeded" },
      { path: registryPath(), currentBootId: "66666666-7777-8888-9999-aaaaaaaaaaaa" },
    );
  }
  const loaded = registry.loadRegistry(registryPath());
  if (loaded.state !== "ok" || !loaded.entries[0]?.stopIntent) {
    throw new Error("fixture: could not load stopped entry");
  }
  return {
    opId: loaded.entries[0].stopIntent.opId,
    revision: loaded.entries[0].stopIntent.revision,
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
  scratch = createPrivateTestDirectory("pane-r7-r9-");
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
  attachNativeSession.mockReset().mockReturnValue(0);
  killNativeSessionTree.mockReset().mockReturnValue(true);
  listNativeSessions.mockReset().mockReturnValue([]);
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

describe("strict named-resume validation (#997 E)", () => {
  it("pane_restart_refuses_unverified_conversation_or_launch_identity", async () => {
    const valid = seedStoppedEntry(baseEntry());

    const overrideCases: readonly string[][] = [
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--claude", "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--codex", "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--last", "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--replace", "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--fork", "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--tmux", "--json"],
      [
        "fake-pane",
        "--from-owner-stop",
        valid.opId,
        "--stop-revision",
        String(valid.revision),
        "--remote-control",
        "override",
        "--json",
      ],
      [
        "fake-pane",
        "--from-owner-stop",
        valid.opId,
        "--stop-revision",
        String(valid.revision),
        "--no-remote-control",
        "--json",
      ],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--gw", "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--bare", "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--attach", "--json"],
    ];
    for (const argv of overrideCases) {
      const res = await runResume(argv);
      expect(res.code).not.toBe(0);
      expect(res.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "override-rejected" });
    }

    const badArgs: readonly string[][] = [
      ["--from-owner-stop", valid.opId, "--stop-revision", String(valid.revision), "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--json"],
      ["fake-pane", "--stop-revision", String(valid.revision), "--json"],
      ["fake-pane", "--from-owner-stop", valid.opId, "--stop-revision", "0", "--json"],
      ["fake-pane", "--json"],
    ];
    for (const argv of badArgs) {
      const res = await runResume(argv);
      expect(res.code).not.toBe(0);
      expect(res.json).toMatchObject({ kind: "h2a.resume.result", ok: false });
    }

    const pending = seedStoppedEntry(baseEntry(), { finalize: "none" });
    const pendingRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      pending.opId,
      "--stop-revision",
      String(pending.revision),
      "--json",
    ]);
    expect(pendingRes.code).not.toBe(0);
    expect(pendingRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "stop-unconfirmed" });

    const unknownStop = seedStoppedEntry(baseEntry(), { finalize: "effect.unknown" });
    const unknownRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      unknownStop.opId,
      "--stop-revision",
      String(unknownStop.revision),
      "--json",
    ]);
    expect(unknownRes.code).not.toBe(0);
    expect(unknownRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "stop-unconfirmed" });

    const unverifiedConv = seedStoppedEntry(baseEntry(), { bindingConvId: "different-conv" });
    const convRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      unverifiedConv.opId,
      "--stop-revision",
      String(unverifiedConv.revision),
      "--json",
    ]);
    expect(convRes.code).not.toBe(0);
    expect(convRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "conversation-unverified" });

    const legacyLaunch = seedStoppedEntry(
      baseEntry({ launchConfigCapturedAt: undefined, remoteControlName: undefined }),
    );
    const launchRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      legacyLaunch.opId,
      "--stop-revision",
      String(legacyLaunch.revision),
      "--json",
    ]);
    expect(launchRes.code).not.toBe(0);
    expect(launchRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "launch-unverified" });

    expect(startNativeSession).not.toHaveBeenCalled();
    expect(killNativeSessionTree).not.toHaveBeenCalled();
  });

  it("pane_restart_rejects_stale_stop_revision_and_competing_writer", async () => {
    const valid = seedStoppedEntry(baseEntry());

    const wrongOp = await runResume([
      "fake-pane",
      "--from-owner-stop",
      "stop-wrong-op",
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(wrongOp.code).not.toBe(0);
    expect(wrongOp.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "stop-operation-mismatch" });

    const staleRev = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision - 1),
      "--json",
    ]);
    expect(staleRev.code).not.toBe(0);
    expect(staleRev.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "stop-revision-stale" });

    const loaded = registry.loadRegistry(registryPath());
    if (loaded.state !== "ok") {
      throw new Error("fixture: unreadable registry");
    }
    writeEntries([
      loaded.entries[0]!,
      baseEntry({
        id: "newer-row",
        tmuxSession: "h2a-newer-row",
        restorePolicy: "manual",
        restorePolicyRevision: valid.revision + 5,
        bootId: "66666666-7777-8888-9999-aaaaaaaaaaaa",
        stopIntent: {
          opId: "stop-newer",
          revision: valid.revision + 5,
          state: "effect.succeeded",
          requestedAt: STAMP,
          updatedAt: STAMP,
          convId: CONV_ID,
        },
      }),
    ]);
    const superseded = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(superseded.code).not.toBe(0);
    expect(superseded.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "stop-revision-stale" });

    writeEntries([{ ...loaded.entries[0]!, bootId: "11111111-2222-3333-4444-555555555555" }]);
    const staleBoot = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(staleBoot.code).not.toBe(0);
    expect(staleBoot.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "stop-unconfirmed" });

    writeEntries([loaded.entries[0]!]);
    nativeSessionLiveness.mockImplementation((name: string) => name === MANAGED_NAME);
    nativeSessionState.mockReturnValue({
      state: "found",
      session: { status: "running", applicationFacet: "cli", applicationIncarnation: "app-1" },
    });
    const liveRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(liveRes.code).not.toBe(0);
    expect(liveRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "target-live" });

    nativeSessionState.mockReturnValue({ state: "absent" });
    nativeSessionLiveness.mockImplementation((name: string) => name === "h2a-competing-writer");
    writeEntries([
      loaded.entries[0]!,
      baseEntry({
        id: "competing-writer",
        tmuxSession: "h2a-competing-writer",
        pid: process.pid,
        pidStartTime: 12345,
        pidBootId: "66666666-7777-8888-9999-aaaaaaaaaaaa",
        bootId: "66666666-7777-8888-9999-aaaaaaaaaaaa",
      }),
    ]);
    const competingRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(competingRes.code).not.toBe(0);
    expect(competingRes.json).toMatchObject({ kind: "h2a.resume.result", ok: false, code: "competing-writer" });
    expect(startNativeSession).not.toHaveBeenCalled();

    nativeSessionLiveness.mockReturnValue(false);
    writeEntries([loaded.entries[0]!]);
    const okRes = await runResume([
      "fake-pane",
      "--from-owner-stop",
      valid.opId,
      "--stop-revision",
      String(valid.revision),
      "--json",
    ]);
    expect(okRes.code).toBe(0);
    expect(okRes.json).toMatchObject({
      kind: "h2a.resume.result",
      ok: true,
      id: "fake-pane",
      managedName: MANAGED_NAME,
      convId: CONV_ID,
      opId: valid.opId,
      revision: valid.revision,
    });
    expect(startNativeSession).toHaveBeenCalledTimes(1);
    expect(killNativeSessionTree).not.toHaveBeenCalled();
  });
});

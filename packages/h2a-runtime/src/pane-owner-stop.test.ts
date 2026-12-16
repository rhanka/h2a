import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import * as registry from "./registry.js";
import type { RegistryEntry } from "./registry.js";
import * as nativeHost from "./native-host.js";
import { NativeTerminalHost, type NativeTerminalProcessGroupReaper, type NativeTerminalSessionState } from "./native-terminal/host.js";
import type { PtyHandle, PtySpawner } from "./pty.js";

vi.mock("./proc-identity.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./proc-identity.js")>(),
  readBootId: () => "fake-boot",
}));

const convId = "44df3ee1-26e5-4db4-b203-16e6cd5b8371";
const managedName = "h2a-fake-pane";
const stamp = "2026-01-01T00:00:00.000Z";
const entry: RegistryEntry = {
  id: "fake-pane",
  tmuxSession: managedName,
  kind: "local-native",
  tool: "claude",
  cwd: "/fictitious/project",
  convId,
  source: "run",
  sessionClass: "human",
  enrolledAt: stamp,
  lastSeenAt: stamp,
};

it("pane_restart_refuses_unverified_conversation_or_launch_identity", ({ onTestFinished }) => {
  const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "pane-owner-stop-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.json");

  function stopped(row: RegistryEntry, bindingConvId: string): RegistryEntry {
    writeFileSync(path, JSON.stringify({ version: 1, entries: [row] }));
    const target = { id: row.id, kind: "local-native" as const, managedName, convId };
    const receipt = registry.recordOwnerStopIntent({
      ...target,
      nativeStop: { generation: "fake-generation", incarnation: "fake-pty", bindingConvId },
    }, { path });
    registry.finalizeOwnerStopIntent(target, { opId: receipt.opId, state: "effect.succeeded" }, { path });
    const loaded = registry.loadRegistry(path);
    expect(loaded.state).toBe("ok");
    if (loaded.state !== "ok") {
      throw new Error("could not load stopped registry row");
    }
    expect(loaded.entries[0]?.restorePolicy).toBe("manual");
    return loaded.entries[0]!;
  }

  const named = { ...entry, launchConfigCapturedAt: stamp, remoteControlName: "custom-name" };
  const verified = stopped(named, convId);
  expect(verified.stopIntent).toMatchObject({
    convId,
    nativeStop: { generation: "fake-generation", incarnation: "fake-pty", verifiedConvId: convId },
  });
  expect(registry.ownerStoppedRestartIdentity(verified)).toMatchObject({
    state: "verified",
    convId,
    launch: { tool: "claude", cwd: entry.cwd, remoteControlName: "custom-name" },
  });
  expect(registry.ownerStoppedRestartIdentity(stopped(named, "different-conversation"))).toEqual({
    state: "conversation-unverified",
  });
  expect(registry.ownerStoppedRestartIdentity(stopped(entry, convId))).toEqual({ state: "launch-unverified" });
  expect(registry.ownerStoppedRestartIdentity(stopped({
    ...named,
    remoteControlName: null,
    memoryMaxBytes: 8192,
  }, convId))).toMatchObject({
    state: "verified",
    launch: { remoteControlName: null, memoryMaxBytes: 8192 },
  });
});

const fence = {
  id: managedName,
  generation: "fake-generation",
  incarnation: "fake-pty",
  controllerEpoch: 1,
  foregroundRevision: 2,
};

const running: NativeTerminalSessionState = {
  ...fence,
  pid: 5555,
  controlled: true,
  applicationFacet: "cli",
  latestSeq: 0,
  status: "running",
  exit: null,
  stopSignal: null,
};

it("pane_stop_refuses_changed_generation_or_incarnation", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "pane-stale-stop-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.json");
  for (const changed of ["generation", "incarnation"] as const) {
    writeFileSync(path, JSON.stringify({ version: 1, entries: [entry] }));
    const client = {
      state: vi.fn(async () => ({ ...running, [changed]: "changed" })),
      stopPaneIfCurrent: vi.fn(),
      stopIfIncarnation: vi.fn(),
    };
    await expect(nativeHost.stopNativePaneSession(client, fence, { id: entry.id }, { path }))
      .rejects.toThrow(/changed/);
    expect(client.stopPaneIfCurrent).not.toHaveBeenCalled();
    expect(client.stopIfIncarnation).not.toHaveBeenCalled();
    expect(registry.loadRegistry(path)).toMatchObject({ state: "ok", entries: [entry] });
  }
});

it("pane_stop_signal_without_verified_exit_does_not_enable_restart", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "pane-signal-only-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.json");
  const captured = { ...entry, launchConfigCapturedAt: stamp, remoteControlName: "custom" };
  writeFileSync(path, JSON.stringify({ version: 1, entries: [captured] }));
  const stopping = { ...running, status: "stopping" as const };
  const client = {
    state: vi.fn(async () => stopping).mockResolvedValueOnce(running),
    stopPaneIfCurrent: vi.fn(async () => {
      expect(registry.loadRegistry(path)).toMatchObject({
        entries: [{ restorePolicy: "manual", stopIntent: { state: "pending" } }],
      });
      return stopping;
    }),
    stopIfIncarnation: vi.fn(async () => stopping),
  };
  const outcome = await nativeHost.stopNativePaneSession(client, fence, {
    id: entry.id,
    convId,
  }, { path, bindingConvId: convId, graceMs: 0 });
  expect(outcome).toMatchObject({ state: "effect.unknown" });
  expect(client.stopPaneIfCurrent).toHaveBeenCalledOnce();
  const registryRead = registry.loadRegistry(path);
  expect(registryRead).toMatchObject({
    state: "ok",
    entries: [{ restorePolicy: "manual", stopIntent: { state: "effect.unknown" } }],
  });
  if (registryRead.state !== "ok") {
    throw new Error("could not load stopped registry row");
  }
  expect(registry.ownerStoppedRestartIdentity(registryRead.entries[0]!)).toEqual({ state: "stop-unconfirmed" });
});

it("pane_stop_requires_verified_process_group_cleanup", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "pane-group-survivor-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "registry.json");
  const captured = { ...entry, launchConfigCapturedAt: stamp, remoteControlName: "custom" };
  const survivor = {
    ...running,
    status: "exited" as const,
    exit: { exitCode: 0 },
    processGroupEmpty: false,
  };
  writeFileSync(path, JSON.stringify({ version: 1, entries: [captured] }));
  const client = {
    state: vi.fn().mockResolvedValueOnce(running).mockResolvedValue(survivor),
    stopPaneIfCurrent: vi.fn(async () => survivor),
    stopIfIncarnation: vi.fn(async () => survivor),
  };
  const outcome = await nativeHost.stopNativePaneSession(client, fence, {
    id: entry.id,
    convId,
  }, { path, bindingConvId: convId, graceMs: 0 });
  expect(outcome).toMatchObject({ state: "effect.unknown" });
  expect(client.stopIfIncarnation).toHaveBeenCalledOnce();
  expect(client.stopIfIncarnation).toHaveBeenCalledWith(managedName, fence.generation, fence.incarnation, "SIGKILL");
  const registryRead = registry.loadRegistry(path);
  expect(registryRead).toMatchObject({
    state: "ok",
    entries: [{
      restorePolicy: "manual",
      stopIntent: { state: "effect.unknown" },
    }],
  });
  if (registryRead.state !== "ok") {
    throw new Error("could not load stopped registry row");
  }
  expect(registry.ownerStoppedRestartIdentity(registryRead.entries[0]!)).toEqual({ state: "stop-unconfirmed" });

  const cleaned = { ...survivor, processGroupEmpty: true };
  writeFileSync(path, JSON.stringify({ version: 1, entries: [captured] }));
  const cleanClient = {
    state: vi.fn().mockResolvedValueOnce(running).mockResolvedValue(cleaned),
    stopPaneIfCurrent: vi.fn(async () => cleaned),
    stopIfIncarnation: vi.fn(async () => cleaned),
  };
  const cleanOutcome = await nativeHost.stopNativePaneSession(cleanClient, fence, {
    id: entry.id,
    convId,
  }, { path, bindingConvId: convId, graceMs: 0 });
  expect(cleanOutcome).toMatchObject({ state: "effect.succeeded" });
  expect(cleanClient.stopIfIncarnation).not.toHaveBeenCalled();
});

class FakePty implements PtyHandle {
  static nextPid = 41_000;
  readonly pid = FakePty.nextPid++;
  readonly pgid = this.pid;
  readonly cols = 80;
  readonly rows = 24;
  readonly write = vi.fn();
  readonly resize = vi.fn();
  readonly kill = vi.fn();
  readonly #dataHandlers = new Set<(chunk: string) => void>();
  readonly #exitHandlers = new Set<(event: { exitCode: number; signal?: number }) => void>();

  onData(handler: (chunk: string) => void): { dispose(): void } {
    this.#dataHandlers.add(handler);
    return { dispose: () => this.#dataHandlers.delete(handler) };
  }

  onExit(handler: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitHandlers.add(handler);
    return { dispose: () => this.#exitHandlers.delete(handler) };
  }

  emitExit(event: { exitCode: number; signal?: number }): void {
    for (const handler of this.#exitHandlers) handler(event);
  }
}

function fakeHostFixture(root: string) {
  const ptys = new Map<string, FakePty>();
  const spawner: PtySpawner = (options) => {
    const pty = new FakePty();
    ptys.set(options.command, pty);
    return pty;
  };
  const alive = new Set<number>();
  const killGroup = vi.fn((pgid: number, signal: string) => {
    if (signal === "SIGKILL") alive.delete(pgid);
  });
  const reaper: NativeTerminalProcessGroupReaper = {
    killGroup,
    isGroupAlive: (pgid: number) => alive.has(pgid),
    describeGroup: () => "fake-reaper: no real process group",
  };
  let foregroundPid = 81_002;
  let leaderStartTime: number | undefined = 1000;
  let memberTokenKnown = false;
  const host = new NativeTerminalHost({
    generation: "fake-host-generation",
    spawner,
    registryPath: join(root, "host-registry.json"),
    replayBytesPerSession: 1024,
    reaper,
    readLeaderStartTime: () => leaderStartTime,
    findGroupMemberToken: () => memberTokenKnown,
    readApplicationForeground: () => ({
      foregroundProcessGroup: 81_001,
      application: { pid: foregroundPid, birth: "2", state: "S", processGroup: 81_001 },
    }),
  });
  return {
    host,
    ptys,
    alive,
    killGroup,
    setForegroundPid: (pid: number) => {
      foregroundPid = pid;
    },
    setLeaderStartTime: (value: number | undefined) => {
      leaderStartTime = value;
    },
    setMemberTokenKnown: (known: boolean) => {
      memberTokenKnown = known;
    },
  };
}

it("pane_stop_host_fence_refuses_foreground_or_controller_change", ({ onTestFinished }) => {
  const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "pane-host-fence-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const { host, ptys, killGroup, setForegroundPid } = fakeHostFixture(root);
  onTestFinished(() => host.stopAll());
  const created = host.create({
    id: "h2a-host-fence",
    command: "h2a-host-fence",
    args: [],
    cwd: "/fictitious/project",
    env: {},
    cols: 80,
    rows: 24,
  });
  expect(created.applicationFacet).toBe("cli");
  const pty = ptys.get("h2a-host-fence")!;
  const pane = {
    controllerEpoch: created.controllerEpoch!,
    foregroundRevision: created.foregroundRevision!,
    lease: undefined,
  };
  setForegroundPid(81_003);
  expect(() => host.stopIfIncarnation(created.id, created.generation, created.incarnation, "SIGTERM", pane))
    .toThrow(/foreground changed/);
  expect(pty.kill).not.toHaveBeenCalled();
  expect(killGroup).not.toHaveBeenCalled();
  expect(host.state(created.id).status).toBe("running");

  setForegroundPid(81_002);
  const settled = host.state(created.id);
  const lease = host.acquireController(created.id, "other-controller");
  expect(() => host.stopIfIncarnation(created.id, created.generation, created.incarnation, "SIGTERM", {
    controllerEpoch: settled.controllerEpoch!,
    foregroundRevision: settled.foregroundRevision!,
    lease: undefined,
  })).toThrow(/controller changed/);
  expect(() => host.stopIfIncarnation(created.id, created.generation, created.incarnation, "SIGTERM", {
    controllerEpoch: host.state(created.id).controllerEpoch!,
    foregroundRevision: settled.foregroundRevision!,
    lease: undefined,
  })).toThrow(/controller changed/);
  expect(pty.kill).not.toHaveBeenCalled();
  expect(killGroup).not.toHaveBeenCalled();
  expect(host.state(created.id).status).toBe("running");
  host.releaseController(lease);
});

it("pane_stop_host_requires_empty_process_group_after_leader_exit", ({ onTestFinished }) => {
  const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "pane-host-group-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const { host, ptys, alive, killGroup } = fakeHostFixture(root);
  onTestFinished(() => host.stopAll());
  const created = host.create({
    id: "h2a-host-group",
    command: "h2a-host-group",
    args: [],
    cwd: "/fictitious/project",
    env: {},
    cols: 80,
    rows: 24,
  });
  const pty = ptys.get("h2a-host-group")!;
  alive.add(pty.pgid);
  const stopping = host.stopIfIncarnation(created.id, created.generation, created.incarnation, "SIGTERM", {
    controllerEpoch: created.controllerEpoch!,
    foregroundRevision: created.foregroundRevision!,
    lease: undefined,
  });
  expect(stopping.status).toBe("stopping");
  expect(pty.kill).toHaveBeenCalledWith("SIGTERM");
  expect(killGroup).toHaveBeenCalledWith(pty.pgid, "SIGTERM");
  pty.emitExit({ exitCode: 0 });
  const exited = host.state(created.id);
  expect(exited).toMatchObject({ status: "exited", exit: { exitCode: 0 }, processGroupEmpty: false });
  const killed = host.stopIfIncarnation(created.id, created.generation, created.incarnation, "SIGKILL");
  expect(killed).toMatchObject({ processGroupEmpty: true });
  expect(killGroup).toHaveBeenCalledWith(pty.pgid, "SIGKILL");
  expect(host.state(created.id)).toMatchObject({ processGroupEmpty: true });
});

it("pane_stop_post_exit_sigkill_never_signals_recycled_pgid", ({ onTestFinished }) => {
  const root = mkdtempSync(join(process.env.H2A_TEST_STATE_ROOT!, "pane-host-recycled-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const { host, ptys, alive, killGroup, setLeaderStartTime, setMemberTokenKnown } = fakeHostFixture(root);
  onTestFinished(() => host.stopAll());
  const created = host.create({
    id: "h2a-host-recycled",
    command: "h2a-host-recycled",
    args: [],
    cwd: "/fictitious/project",
    env: {},
    cols: 80,
    rows: 24,
  });
  const pty = ptys.get("h2a-host-recycled")!;
  alive.add(pty.pgid);
  host.stopIfIncarnation(created.id, created.generation, created.incarnation, "SIGTERM", {
    controllerEpoch: created.controllerEpoch!,
    foregroundRevision: created.foregroundRevision!,
    lease: undefined,
  });
  pty.emitExit({ exitCode: 0 });
  expect(host.state(created.id)).toMatchObject({ status: "exited", processGroupEmpty: false });
  killGroup.mockClear();
  // The original group is gone and the pgid number now belongs to a different
  // incarnation: a new leader (different start-time), or a leaderless group
  // whose members do not carry this session's token. Neither may be signalled.
  setLeaderStartTime(2000);
  expect(() => host.stopIfIncarnation(created.id, created.generation, created.incarnation, "SIGKILL"))
    .toThrow(/not proven/);
  expect(killGroup).not.toHaveBeenCalledWith(pty.pgid, "SIGKILL");
  setLeaderStartTime(undefined);
  setMemberTokenKnown(false);
  expect(() => host.stopIfIncarnation(created.id, created.generation, created.incarnation, "SIGKILL"))
    .toThrow(/not proven/);
  expect(killGroup).not.toHaveBeenCalledWith(pty.pgid, "SIGKILL");
  expect(host.state(created.id)).toMatchObject({ status: "exited", processGroupEmpty: false });
});

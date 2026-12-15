import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import * as registry from "./registry.js";
import type { RegistryEntry } from "./registry.js";
import * as nativeHost from "./native-host.js";
import type { NativeTerminalSessionState } from "./native-terminal/host.js";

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

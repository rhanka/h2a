import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRegistry, type RegistryEntry } from "./registry.js";
import { findPaneEntryIndex, intoFlagRefusal, retoolRegistryEntryInPlace, swapPaneTool } from "./run-into.js";

const tempDirs: string[] = [];

function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), "h2a-run-into-"));
  tempDirs.push(dir);
  const registryPath = join(dir, "registry.json");
  const configPath = join(dir, "config.json");
  mkdirSync(dir, { recursive: true });
  return { dir, registryPath, configPath };
}

function writeRegistry(path: string, entries: RegistryEntry[]) {
  writeFileSync(path, JSON.stringify({ version: 1, entries }, null, 2) + "\n", "utf8");
}

function readEntries(path: string): RegistryEntry[] {
  const loaded = loadRegistry(path);
  expect(loaded.state).toBe("ok");
  return loaded.state === "ok" ? loaded.entries : [];
}

function writeConfig(path: string, groups: unknown[]) {
  writeFileSync(path, JSON.stringify({ layout: { panelSide: "left", groups } }, null, 2) + "\n", "utf8");
}

const OLD_CONV = "a0000000-0000-4000-8000-000000000001";
const NEW_CONV = "b0000000-0000-4000-8000-000000000002";

function claudeNativeRow(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id: "kvm",
    tool: "claude",
    kind: "local-native",
    tmuxSession: "h2a-kvm",
    cwd: "/workspace/kvm",
    label: "kvm",
    source: "run",
    sessionClass: "human",
    convId: OLD_CONV,
    pid: 1111,
    pidStartTime: 1000,
    pidBootId: "11111111-1111-4111-8111-111111111111",
    pgid: 2222,
    pgidLeaderStartTime: 2000,
    pgidGroupToken: "tok-kvm",
    pgidPidNamespace: "4026531836",
    pgidBootId: "11111111-1111-4111-8111-111111111111",
    pgidMachineId: "machine-1",
    ownerHostPid: 3333,
    ownerHostStartTime: 3000,
    ownerHostSocketPath: "/run/test/host.sock",
    bootId: "11111111-1111-4111-8111-111111111111",
    enrolledAt: "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-01-01T01:00:00.000Z",
    endedAt: "2026-01-01T02:00:00.000Z",
    restorePinned: true,
    restorePolicy: "auto",
    bare: true,
    model: "claude-opus-4-6",
    effort: "high",
    gatewayMode: "gateway",
    gatewayProvenance: "explicit",
    remoteControlName: "kvm-rc",
    launchConfigCapturedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("swapPaneTool (h2a run <cli> --into <pane>)", () => {
  it("updates a claude native row in place to muse, keeps native fields, deletes Claude-only fields, updates config pins, and creates no duplicate row", async () => {
    const { registryPath, configPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    writeConfig(configPath, [
      {
        schemaVersion: 1,
        id: "01ARZ3NDEKTSV4RRFFQ69G5FA2",
        name: "Kvm",
        title: "Kvm",
        owner: { iss: "example", sub: "owner" },
        nodeId: "node-1",
        revision: "r1",
        order: 1,
        open: true,
        permanent: true,
        supervisorAssignmentRef: "asg-sup",
        managerConvId: OLD_CONV,
        projects: ["kvm"],
        members: [{ tenantId: "t", workspaceId: "kvm", home: true, status: "active" }],
        managers: [
          {
            tenantId: "t",
            agentRef: OLD_CONV,
            roleRef: "conductor",
            profileRef: "claude",
            assignmentRef: "asg-sup",
            targetWorkspaceId: null,
            pinned: true,
            restoreTarget: { workspaceId: "kvm", scopeRef: "scope-1" },
          },
        ],
        pinned: [{ convId: OLD_CONV, label: "kvm", role: "conductor", profile: "claude" }],
      },
    ]);

    const respawnNative = vi.fn(() => ({
      name: "h2a-kvm",
      slug: "kvm",
      pid: 4444,
      agentPid: 5555,
      generation: "gen-1",
      incarnation: "inc-1",
      latestSeq: 12,
      socketPath: "/run/test/host.sock",
    }));

    const result = await swapPaneTool({
      pane: "h2a-kvm",
      profile: "muse",
      command: "muse",
      convId: NEW_CONV,
      buildArgs: () => ["resume", NEW_CONV],
      deps: {
        registryPath,
        configPath,
        probeNative: () => ({
          state: "found",
          session: {
            id: "h2a-kvm",
            generation: "gen-1",
            incarnation: "inc-1",
            pid: 1111,
            status: "running",
            exit: null,
            socketPath: "/run/test/host.sock",
          },
        }),
        respawnNative,
        now: () => "2026-12-21T21:00:00.000Z",
        readStartTime: (pid) => (pid === 5555 ? 98765 : undefined),
        readBoot: () => "22222222-2222-4222-8222-222222222222",
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.host).toBe("native");
    expect(respawnNative).toHaveBeenCalledTimes(1);
    expect(respawnNative).toHaveBeenCalledWith(
      "muse",
      "muse",
      "/workspace/kvm",
      ["resume", NEW_CONV],
      "kvm",
      { name: "h2a-kvm", generation: "gen-1", incarnation: "inc-1", socketPath: "/run/test/host.sock" },
      { resumeId: NEW_CONV, sessionClass: "human" },
    );
    expect(result.pinResult).toMatchObject({ ok: true, status: "saved", changed: true });

    const entries = readEntries(registryPath);
    expect(entries).toHaveLength(1);
    const row = entries[0]!;
    expect(row).toMatchObject({
      id: "kvm",
      tool: "muse",
      kind: "local-native",
      tmuxSession: "h2a-kvm",
      cwd: "/workspace/kvm",
      label: "kvm",
      convId: NEW_CONV,
      pid: 5555,
      pidStartTime: 98765,
      pidBootId: "22222222-2222-4222-8222-222222222222",
      lastSeenAt: "2026-12-21T21:00:00.000Z",
      pgid: 2222,
      pgidLeaderStartTime: 2000,
      pgidGroupToken: "tok-kvm",
      pgidPidNamespace: "4026531836",
      pgidBootId: "11111111-1111-4111-8111-111111111111",
      pgidMachineId: "machine-1",
      ownerHostPid: 3333,
      ownerHostStartTime: 3000,
      ownerHostSocketPath: "/run/test/host.sock",
      restorePinned: true,
      restorePolicy: "auto",
    });
    for (const removed of [
      "endedAt",
      "bare",
      "model",
      "effort",
      "gatewayMode",
      "gatewayProvenance",
      "remoteControlName",
      "launchConfigCapturedAt",
    ]) {
      expect(row).not.toHaveProperty(removed);
    }

    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      layout: { groups: Array<Record<string, unknown>> };
    };
    const g = cfg.layout.groups[0]!;
    expect(g["managerConvId"]).toBe(NEW_CONV);
    expect(g["pinned"]).toEqual([{ convId: NEW_CONV, label: "kvm", role: "conductor", profile: "muse" }]);
    expect((g["managers"] as Array<Record<string, unknown>>)[0]).toMatchObject({
      agentRef: NEW_CONV,
      profileRef: "muse",
      assignmentRef: "asg-sup",
    });
  });

  it("refuses an unknown pane without touching registry, config, or respawning", async () => {
    const { registryPath, configPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    const origReg = readFileSync(registryPath, "utf8");
    const respawnNative = vi.fn();

    const result = await swapPaneTool({
      pane: "h2a-missing",
      profile: "muse",
      command: "muse",
      buildArgs: () => [],
      deps: { registryPath, configPath, respawnNative },
    });

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.reason).toContain("unknown pane");
    expect(respawnNative).not.toHaveBeenCalled();
    expect(readFileSync(registryPath, "utf8")).toBe(origReg);
  });

  it("clears stale Claude convId when swapping without --resume and updates pin profile", async () => {
    const { registryPath, configPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    writeConfig(configPath, [
      {
        title: "Kvm",
        managerConvId: OLD_CONV,
        pinned: [{ convId: OLD_CONV, label: "kvm", role: "conductor", profile: "claude" }],
        managers: [{ agentRef: OLD_CONV, roleRef: "conductor", profileRef: "claude" }],
      },
    ]);

    const result = await swapPaneTool({
      pane: "kvm",
      profile: "vibe",
      command: "vibe",
      buildArgs: () => [],
      deps: {
        registryPath,
        configPath,
        probeNative: () => ({
          state: "found",
          session: { id: "h2a-kvm", generation: "gen-1", incarnation: "inc-1", pid: 1111, status: "running", exit: null },
        }),
        respawnNative: () => ({ name: "h2a-kvm", slug: "kvm", pid: 6666, generation: "gen-1", incarnation: "inc-1", latestSeq: 1 }),
        now: () => "2026-12-21T21:05:00.000Z",
        readStartTime: () => 54321,
        readBoot: () => "33333333-3333-4333-8333-333333333333",
      },
    });

    expect(result.ok).toBe(true);
    const entries = readEntries(registryPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tool).toBe("vibe");
    expect(entries[0]).not.toHaveProperty("convId");
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      layout: { groups: Array<Record<string, unknown>> };
    };
    expect((cfg.layout.groups[0]!["pinned"] as Array<Record<string, unknown>>)[0]).toEqual({
      convId: OLD_CONV, label: "kvm", role: "conductor", profile: "vibe",
    });
    expect((cfg.layout.groups[0]!["managers"] as Array<Record<string, unknown>>)[0]).toMatchObject({
      agentRef: OLD_CONV, profileRef: "vibe",
    });
  });

  it("swaps a local-tmux row via respawnTmux in place with no duplicate row", async () => {
    const { registryPath, configPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow({ id: "ops", kind: "local-tmux", tmuxSession: "h2a-ops", label: "ops" })]);
    const respawnTmux = vi.fn(() => ({ name: "h2a-ops", slug: "ops", agentPane: "%3", workerPid: 7777 }));

    const result = await swapPaneTool({
      pane: "h2a-ops",
      profile: "agy",
      command: "agy",
      convId: NEW_CONV,
      buildArgs: () => ["--resume", NEW_CONV],
      deps: {
        registryPath,
        configPath,
        respawnTmux,
        now: () => "2026-12-21T21:10:00.000Z",
        readStartTime: () => 12345,
        readBoot: () => "44444444-4444-4444-8444-444444444444",
      },
    });

    expect(result.ok).toBe(true);
    expect(respawnTmux).toHaveBeenCalledTimes(1);
    const entries = readEntries(registryPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ id: "ops", tool: "agy", kind: "local-tmux", tmuxSession: "h2a-ops", convId: NEW_CONV, pid: 7777 });
  });

  it("refuses --into flag combinations a swap cannot honour, including every headless form", () => {
    expect(intoFlagRefusal({})).toBeUndefined();
    expect(intoFlagRefusal({ count: "1" })).toBeUndefined();
    expect(intoFlagRefusal({ headless: true })).toContain("headless");
    // Vibe build form: --prompt-stdin + detached + role build, no --headless flag.
    expect(intoFlagRefusal({ vibeHeadless: true })).toContain("headless");
    expect(intoFlagRefusal({ promptStdin: true })).toContain("--prompt-stdin");
    expect(intoFlagRefusal({ count: "3" })).toContain("--count");
    expect(intoFlagRefusal({ name: "other" })).toContain("--name");
    expect(intoFlagRefusal({ background: true })).toContain("--background");
    expect(intoFlagRefusal({ tmux: true })).toContain("--tmux");
    expect(intoFlagRefusal({ json: true })).toContain("--json");
    expect(intoFlagRefusal({ launchBudgetMs: "5000" })).toContain("--launch-budget-ms");
  });

  it("persists the [path] cwd override and the new launch pins in the same locked retool", () => {
    const { registryPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    const res = retoolRegistryEntryInPlace({
      registryPath, pane: "kvm", tool: "muse", cwd: "/workspace/other", pid: 8888,
      pidStartTime: 4242, pidBootId: "55555555-5555-4555-8555-555555555555",
      launchPins: { model: "muse-wonder-full-1.0", effort: "high" },
      now: "2026-12-21T22:00:00.000Z",
    });
    expect(res.ok).toBe(true);
    const row = readEntries(registryPath)[0]!;
    expect(row).toMatchObject({
      cwd: "/workspace/other", tool: "muse", pid: 8888,
      model: "muse-wonder-full-1.0", effort: "high",
    });
    expect(row).not.toHaveProperty("bare");
    expect(row).not.toHaveProperty("gatewayMode");
  });

  it("deletes the dead pid triple when the respawn cannot report the new pid", () => {
    const { registryPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    const res = retoolRegistryEntryInPlace({ registryPath, pane: "kvm", tool: "agy", now: "2026-12-21T22:05:00.000Z" });
    expect(res.ok).toBe(true);
    const row = readEntries(registryPath)[0]!;
    for (const gone of ["pid", "pidStartTime", "pidBootId"]) expect(row).not.toHaveProperty(gone);
  });

  it("clears a durable owner-stop posture on an explicit swap, like a named resume", () => {
    const { registryPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow({
      restorePolicy: "manual", restorePolicyRevision: 3,
      stopIntent: {
        opId: "op-stop-1", revision: 3, state: "effect.succeeded",
        requestedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", convId: OLD_CONV,
      },
    })]);
    const res = retoolRegistryEntryInPlace({
      registryPath, pane: "kvm", tool: "muse", pid: 9999, pidStartTime: 111, pidBootId: "66666666-6666-4666-8666-666666666666",
      now: "2026-12-21T22:10:00.000Z",
    });
    expect(res.ok).toBe(true);
    const row = readEntries(registryPath)[0]!;
    expect(row.restorePolicy).toBe("auto");
    expect(row.restorePolicyRevision).toBe(4);
    expect(row.restorePolicyUpdatedAt).toBe("2026-12-21T22:10:00.000Z");
    expect(row.stopIntent).toMatchObject({ opId: "op-stop-1", revision: 4, state: "effect.reconciled" });
  });

  it("flags ambiguous panes instead of guessing", () => {
    const res = findPaneEntryIndex(
      [
        claudeNativeRow({ id: "a", tmuxSession: "h2a-dup", endedAt: undefined }),
        claudeNativeRow({ id: "b", tmuxSession: "h2a-dup", endedAt: undefined }),
      ],
      "h2a-dup",
    );
    expect(res).toHaveProperty("error");
  });
});

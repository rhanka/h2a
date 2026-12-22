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
  const claimRoot = join(dir, "claims");
  mkdirSync(dir, { recursive: true });
  return { dir, registryPath, configPath, claimRoot };
}

const runningNativeProbe = () => ({
  state: "found" as const,
  session: { id: "h2a-demo", generation: "gen-1", incarnation: "inc-1", pid: 1111, status: "running" as const, exit: null },
});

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
    id: "demo",
    tool: "claude",
    kind: "local-native",
    tmuxSession: "h2a-demo",
    cwd: "/workspace/demo",
    label: "demo",
    source: "run",
    sessionClass: "human",
    convId: OLD_CONV,
    pid: 1111,
    pidStartTime: 1000,
    pidBootId: "11111111-1111-4111-8111-111111111111",
    pgid: 2222,
    pgidLeaderStartTime: 2000,
    pgidGroupToken: "tok-demo",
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
    remoteControlName: "demo-rc",
    launchConfigCapturedAt: "2026-01-01T00:00:01.000Z",
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("swapPaneTool (h2a run <cli> --into <pane>)", () => {
  it("updates a claude native row in place to muse, keeps native fields, deletes Claude-only fields, updates config pins, and creates no duplicate row", async () => {
    const { registryPath, configPath, claimRoot } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    writeConfig(configPath, [
      {
        schemaVersion: 1,
        id: "01ARZ3NDEKTSV4RRFFQ69G5FA2",
        name: "Demo",
        title: "Demo",
        owner: { iss: "example", sub: "owner" },
        nodeId: "node-1",
        revision: "r1",
        order: 1,
        open: true,
        permanent: true,
        supervisorAssignmentRef: "asg-sup",
        managerConvId: OLD_CONV,
        projects: ["demo"],
        members: [{ tenantId: "t", workspaceId: "demo", home: true, status: "active" }],
        managers: [
          {
            tenantId: "t",
            agentRef: OLD_CONV,
            roleRef: "conductor",
            profileRef: "claude",
            assignmentRef: "asg-sup",
            targetWorkspaceId: null,
            pinned: true,
            restoreTarget: { workspaceId: "demo", scopeRef: "scope-1" },
          },
        ],
        pinned: [{ convId: OLD_CONV, label: "demo", role: "conductor", profile: "claude" }],
      },
    ]);

    const respawnNative = vi.fn(() => ({
      name: "h2a-demo",
      slug: "demo",
      pid: 4444,
      agentPid: 5555,
      generation: "gen-1",
      incarnation: "inc-1",
      latestSeq: 12,
      socketPath: "/run/test/host.sock",
    }));

    const result = await swapPaneTool({
      pane: "h2a-demo",
      profile: "muse",
      command: "muse",
      convId: NEW_CONV,
      buildArgs: () => ["resume", NEW_CONV],
      deps: {
        registryPath,
        configPath,
        resumeClaimRoot: claimRoot,
        probeNative: () => ({
          state: "found",
          session: {
            id: "h2a-demo",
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
      "/workspace/demo",
      ["resume", NEW_CONV],
      "demo",
      { name: "h2a-demo", generation: "gen-1", incarnation: "inc-1", socketPath: "/run/test/host.sock" },
      { resumeId: NEW_CONV, sessionClass: "human" },
    );
    expect(result.pinResult).toMatchObject({ ok: true, status: "saved", changed: true });

    const entries = readEntries(registryPath);
    expect(entries).toHaveLength(1);
    const row = entries[0]!;
    expect(row).toMatchObject({
      id: "demo",
      tool: "muse",
      kind: "local-native",
      tmuxSession: "h2a-demo",
      cwd: "/workspace/demo",
      label: "demo",
      convId: NEW_CONV,
      pid: 5555,
      pidStartTime: 98765,
      pidBootId: "22222222-2222-4222-8222-222222222222",
      lastSeenAt: "2026-12-21T21:00:00.000Z",
      pgid: 2222,
      pgidLeaderStartTime: 2000,
      pgidGroupToken: "tok-demo",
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
    expect(g["pinned"]).toEqual([{ convId: NEW_CONV, label: "demo", role: "conductor", profile: "muse" }]);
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
        title: "Demo",
        managerConvId: OLD_CONV,
        pinned: [{ convId: OLD_CONV, label: "demo", role: "conductor", profile: "claude" }],
        managers: [{ agentRef: OLD_CONV, roleRef: "conductor", profileRef: "claude" }],
      },
    ]);

    const result = await swapPaneTool({
      pane: "demo",
      profile: "vibe",
      command: "vibe",
      buildArgs: () => [],
      deps: {
        registryPath,
        configPath,
        probeNative: () => ({
          state: "found",
          session: { id: "h2a-demo", generation: "gen-1", incarnation: "inc-1", pid: 1111, status: "running", exit: null },
        }),
        respawnNative: () => ({ name: "h2a-demo", slug: "demo", pid: 6666, generation: "gen-1", incarnation: "inc-1", latestSeq: 1 }),
        now: () => "2026-12-21T21:05:00.000Z",
        readStartTime: () => 54321,
        readBoot: () => "33333333-3333-4333-8333-333333333333",
      },
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.warnings?.join("\n")).toContain("pinned pane swapped without --resume");
      expect(result.warnings?.join("\n")).toContain(OLD_CONV);
    }
    const entries = readEntries(registryPath);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tool).toBe("vibe");
    expect(entries[0]).not.toHaveProperty("convId");
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as {
      layout: { groups: Array<Record<string, unknown>> };
    };
    expect((cfg.layout.groups[0]!["pinned"] as Array<Record<string, unknown>>)[0]).toEqual({
      convId: OLD_CONV, label: "demo", role: "conductor", profile: "vibe",
    });
    expect((cfg.layout.groups[0]!["managers"] as Array<Record<string, unknown>>)[0]).toMatchObject({
      agentRef: OLD_CONV, profileRef: "vibe",
    });
  });

  it("swaps a local-tmux row via respawnTmux in place with no duplicate row", async () => {
    const { registryPath, configPath, claimRoot } = makeEnv();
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
        resumeClaimRoot: claimRoot,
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

  it("refuses --resume of a conversation live in another pane, and honours --force", async () => {
    const { registryPath, configPath, claimRoot } = makeEnv();
    writeRegistry(registryPath, [
      claudeNativeRow(),
      claudeNativeRow({
        id: "other", kind: "local-tmux", tmuxSession: "h2a-other", label: "other",
        convId: NEW_CONV, endedAt: undefined,
      }),
    ]);
    const respawnNative = vi.fn(() => ({
      name: "h2a-demo", slug: "demo", pid: 4444, agentPid: 5555, generation: "gen-1", incarnation: "inc-1", latestSeq: 1,
    }));
    const deps = {
      registryPath, configPath, resumeClaimRoot: claimRoot,
      probeNative: runningNativeProbe, respawnNative,
      liveness: { tmuxHasSession: () => true, bootId: "11111111-1111-4111-8111-111111111111" },
      readStartTime: () => 98765, readBoot: () => "22222222-2222-4222-8222-222222222222",
    };
    const refused = await swapPaneTool({
      pane: "demo", profile: "muse", command: "muse", convId: NEW_CONV, buildArgs: () => [], deps,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toContain("already has a live writer");
    expect(respawnNative).not.toHaveBeenCalled();
    expect(readEntries(registryPath)[0]!.tool).toBe("claude");

    const forced = await swapPaneTool({
      pane: "demo", profile: "muse", command: "muse", convId: NEW_CONV, force: true, buildArgs: () => [], deps,
    });
    expect(forced.ok).toBe(true);
    expect(respawnNative).toHaveBeenCalledTimes(1);
    expect(readEntries(registryPath)[0]).toMatchObject({ tool: "muse", convId: NEW_CONV });
  });

  it("refuses when the resume claim is already held, without guarding or respawning", async () => {
    const { registryPath, configPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    const guardWriters = vi.fn(async () => true);
    const respawnNative = vi.fn();
    const result = await swapPaneTool({
      pane: "demo", profile: "muse", command: "muse", convId: NEW_CONV, buildArgs: () => [],
      deps: {
        registryPath, configPath, respawnNative, guardWriters,
        acquireResumeClaim: vi.fn(() => undefined),
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("already being resumed");
    expect(guardWriters).not.toHaveBeenCalled();
    expect(respawnNative).not.toHaveBeenCalled();
  });

  it("refuses a stopped-by-owner conversation at the pre-respawn recheck", async () => {
    const { registryPath, configPath, claimRoot } = makeEnv();
    writeRegistry(registryPath, [
      claudeNativeRow(),
      claudeNativeRow({
        id: "stopped", kind: "local-tmux", tmuxSession: "h2a-stopped", label: "stopped",
        convId: NEW_CONV, endedAt: undefined, bootId: undefined, pgidBootId: undefined,
        restorePolicy: "manual", restorePolicyRevision: 2,
        stopIntent: {
          opId: "op-stop-9", revision: 2, state: "effect.succeeded",
          requestedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", convId: NEW_CONV,
        },
      }),
    ]);
    const respawnNative = vi.fn();
    const result = await swapPaneTool({
      pane: "demo", profile: "muse", command: "muse", convId: NEW_CONV, buildArgs: () => [],
      deps: {
        registryPath, configPath, resumeClaimRoot: claimRoot, respawnNative,
        liveness: { tmuxHasSession: () => false },
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("stopped-by-owner");
    expect(respawnNative).not.toHaveBeenCalled();
  });

  it("refuses on duplicate pin conv before building args or respawning (pin preflight)", async () => {
    const { registryPath, configPath, claimRoot } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    writeConfig(configPath, [{
      title: "Demo", managerConvId: OLD_CONV,
      pinned: [
        { convId: OLD_CONV, label: "demo", role: "conductor", profile: "claude" },
        { convId: NEW_CONV, label: "taken", profile: "codex" },
      ],
      managers: [{ agentRef: OLD_CONV, roleRef: "conductor", profileRef: "claude" }],
    }]);
    const buildArgs = vi.fn(() => []);
    const respawnNative = vi.fn();
    const result = await swapPaneTool({
      pane: "demo", profile: "muse", command: "muse", convId: NEW_CONV, buildArgs,
      deps: { registryPath, configPath, resumeClaimRoot: claimRoot, respawnNative },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("config pin preflight failed");
      expect(result.reason).toContain("duplicate-convId");
    }
    expect(buildArgs).not.toHaveBeenCalled();
    expect(respawnNative).not.toHaveBeenCalled();
    expect(readEntries(registryPath)[0]!.tool).toBe("claude");
  });

  it("turns buildArgs and respawn throws into clean refusals, and flags a swapped pane with a stale registry", async () => {
    const { registryPath, configPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    const noArgs = await swapPaneTool({
      pane: "demo", profile: "muse", command: "muse",
      buildArgs: () => { throw new Error("gateway inject refused"); },
      deps: { registryPath, configPath, probeNative: runningNativeProbe, respawnNative: vi.fn() },
    });
    expect(noArgs.ok).toBe(false);
    if (!noArgs.ok) {
      expect(noArgs.reason).toContain("cannot build launch arguments");
      expect(noArgs.swapped).toBeUndefined();
    }

    const respawnBoom = await swapPaneTool({
      pane: "demo", profile: "muse", command: "muse", buildArgs: () => [],
      deps: {
        registryPath, configPath, probeNative: runningNativeProbe,
        respawnNative: vi.fn(() => { throw new Error("host-soft-restart-unsupported: old host"); }),
      },
    });
    expect(respawnBoom.ok).toBe(false);
    if (!respawnBoom.ok) {
      expect(respawnBoom.reason).toContain("respawn failed");
      expect(respawnBoom.swapped).toBeUndefined();
    }
    expect(readEntries(registryPath)[0]!.tool).toBe("claude");

    const stale = await swapPaneTool({
      pane: "demo", profile: "muse", command: "muse", buildArgs: () => [],
      deps: {
        registryPath, configPath, probeNative: runningNativeProbe,
        respawnNative: vi.fn(() => {
          writeRegistry(registryPath, []);
          return { name: "h2a-demo", slug: "demo", pid: 4444, generation: "gen-1", incarnation: "inc-1", latestSeq: 1 };
        }),
      },
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.swapped).toBe(true);
      expect(stale.reason).toContain("already runs muse");
      expect(stale.reason).toContain("registry still names claude");
    }
  });

  it("applies the cwd override end to end, canonicalizes alias profiles, and persists launch pins", async () => {
    const { registryPath, configPath } = makeEnv();
    writeRegistry(registryPath, [claudeNativeRow()]);
    const respawnNative = vi.fn(() => ({
      name: "h2a-demo", slug: "demo", pid: 4444, agentPid: 5555, generation: "gen-1", incarnation: "inc-1", latestSeq: 1,
    }));
    const result = await swapPaneTool({
      pane: "demo", profile: "muse-code", command: "muse", cwd: "/workspace/other",
      launchPins: { model: "muse-wonder-full-1.0", effort: "xhigh" },
      buildArgs: () => [],
      deps: {
        registryPath, configPath, probeNative: runningNativeProbe, respawnNative,
        readStartTime: () => 98765, readBoot: () => "22222222-2222-4222-8222-222222222222",
        now: () => "2026-12-21T22:20:00.000Z",
      },
    });
    expect(result.ok).toBe(true);
    expect(respawnNative).toHaveBeenCalledWith(
      "muse", "muse", "/workspace/other", [], "demo",
      expect.objectContaining({ name: "h2a-demo" }), expect.anything(),
    );
    expect(readEntries(registryPath)[0]).toMatchObject({
      tool: "muse", cwd: "/workspace/other", model: "muse-wonder-full-1.0", effort: "xhigh",
    });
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
      registryPath, pane: "demo", tool: "muse", cwd: "/workspace/other", pid: 8888,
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
    const res = retoolRegistryEntryInPlace({ registryPath, pane: "demo", tool: "agy", now: "2026-12-21T22:05:00.000Z" });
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
      registryPath, pane: "demo", tool: "muse", pid: 9999, pidStartTime: 111, pidBootId: "66666666-6666-4666-8666-666666666666",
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

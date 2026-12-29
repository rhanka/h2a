import { execFile as execFileCb } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const renameProbe = vi.hoisted(() => ({
  renames: [] as Array<{ from: string; to: string; at: number }>,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = ((...args: Parameters<typeof actual.renameSync>) => {
    renameProbe.renames.push({ from: String(args[0]), to: String(args[1]), at: Date.now() });
    actual.renameSync(...args);
  }) as typeof actual.renameSync;
  return { ...actual, renameSync };
});

import type { RemoteCliConfig } from "../config.js";
import type { RegistryEntry } from "../registry.js";
import type { NativeInventory } from "./fleet.js";
import type { NativeTerminalClient } from "./client.js";
import type { NativeTerminalSessionState } from "./host.js";
import { buildRightPanelSnapshot, type RightPanelSession } from "./right-panel.js";
import {
  ConductorSeatCache, seatBatch, seatWorker, type ConductorSeat, type ConductorSeatReader,
} from "./right-panel-conductor-seats.js";
import type {
  DiscoveredSession,
  HostViewSnapshot,
  LayoutTab,
  RestorePlanResult,
} from "../restore-plan.js";
import {
  PartitionedSnapshotCache,
  RightPanelSnapshotRefresher,
  TrackJournalCache,
  TranscriptScanCache,
  buildLiveRightPanelSnapshot,
  sanitizeCachedSnapshot,
  resolveJournalOfRecord,
  resolvePanelLayout,
  resolvePinnedRowsForGroup,
  stationRestorableFromPlanForTest,
  type SiblingBinaryTarget,
  type SiblingExecFn,
} from "./right-panel-snapshot.js";

function conductorFixture(
  readConductorSeats: ConductorSeatReader, consultationMode = false,
  extraGroups: readonly { title: string; projects: string[]; open: boolean }[] = [],
) {
  const home = makeTempDir("h2a-panel-seat-");
  const h2aRoot = join(home, ".h2a");
  const registryPath = join(home, "registry.json");
  const path = join(home, "src", "orchard");
  const common = join(path, ".git");
  const conductor = "muse:meadow:harvest";
  const terminal = "h2a-muse-companion";
  const instances = [conductor, "agent:meadow:harvest", "agent:meadow:control"];
  const terminalIds = [undefined, terminal, "h2a-second-control"];
  const seen = new Date();
  const worktrees = ["fruit", "seed"].map((name) => {
    const tree = join(home, "src", name);
    const gitdir = join(common, "worktrees", name);
    mkdirSync(join(tree, "subfolder"), { recursive: true });
    mkdirSync(gitdir, { recursive: true });
    writeFileSync(join(tree, ".git"), `gitdir: ${gitdir}\n`);
    writeFileSync(join(gitdir, "commondir"), "../..\n");
    return join(tree, "subfolder");
  });
  mkdirSync(join(h2aRoot, "presence"), { recursive: true });
  const entries = instances.flatMap<RegistryEntry>((instance, index) => {
    const id = terminalIds[index];
    const cwd = index === 0 ? path : worktrees[index - 1]!;
    writeFileSync(join(h2aRoot, "presence", `${index}.json`), JSON.stringify({
      instance, heartbeatAt: seen.toISOString(), workspace: { path: cwd },
      ...(id ? { launchContext: { nativePty: { session: id } } } : {}),
    }));
    return id ? [{
      id, cwd, label: index === 1 ? "Muse companion" : "Control lane",
      ...(index === 2 ? { role: "control" } : {}),
      tmuxSession: id, tool: index === 1 ? "muse" : "codex",
      kind: "local-native" as const, source: "run" as const, sessionClass: "human" as const,
      enrolledAt: seen.toISOString(), lastSeenAt: seen.toISOString(),
    }] : [];
  });
  writeRegistry(registryPath, entries);
  let clockOffset = 0;
  const opts = {
    currentSessionId: terminal, home, h2aRoot, registryPath, consultationMode,
    config: { layout: { maxPerWindow: 12, sharedWindows: 2, groups: [
      { title: "Garden", projects: ["orchard", "fruit", "seed"], open: true },
      ...extraGroups,
    ] } },
    collectNative: async () => makeInventory(entries.map(({ id }) => makeNativeState(id))),
    listTmux: async () => ({ known: true as const, sessions: [] }),
    env: {},
    unmanagedProbe: { listProcesses: () => [], readCwd: () => undefined, readUid: () => undefined },
    listManagedTmuxPanes: async () => ({ known: true as const, panes: [] }),
    activeWriterProbes: {
      listClaudeSessions: () => [],
      listProcProcesses: () => [],
      listTmuxPanes: async () => ({ known: true as const, panes: [] }),
    },
    trackSources: [],
    readConductorSeats,
    conductorSeatClock: () => seen.getTime() + clockOffset,
  };
  return {
    conductor, terminal, path, h2aRoot,
    setClock: (offset: number) => { clockOffset = offset; },
    snapshot: (offset = 0, signal?: AbortSignal) => {
      clockOffset = offset;
      return buildLiveRightPanelSnapshot({ ...opts, nowMs: seen.getTime(), ...(signal ? { signal } : {}) });
    },
  };
}

const projectedSeats = (snapshot: Awaited<ReturnType<typeof buildLiveRightPanelSnapshot>>) =>
  snapshot.workspaces.flatMap((group) => group.conductorSeats ?? []);

it.each([false, true])("projects one seat for two worktrees without waiting for the reader (consultation=%s)", async (consultation) => {
  let settle!: (values: readonly ConductorSeat[]) => void;
  const read = vi.fn<ConductorSeatReader>(() => new Promise((resolve) => { settle = resolve; }));
  const fixture = conductorFixture(read, consultation);
  expect(projectedSeats(await fixture.snapshot())).toEqual([]);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(read.mock.calls[0]?.[0]).toBe(fixture.h2aRoot);
  expect(read.mock.calls[0]?.[1]).toEqual([fixture.path]);
  expect(projectedSeats(await fixture.snapshot())).toEqual([]);

  settle([{ conductor: fixture.conductor, terminal: fixture.terminal }]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const snapshot = await fixture.snapshot();
  expect(projectedSeats(snapshot)).toEqual([{
    project: "orchard", workspace: "orchard", conductor: fixture.conductor, sessionId: fixture.terminal, stale: false,
    projectAliases: ["fruit", "seed"],
  }]);
  const holder = snapshot.workspaces.flatMap((group) => group.sessions).find((row) => row.id === fixture.terminal);
  expect(holder).toMatchObject({ id: fixture.terminal });
  expect(holder).not.toHaveProperty("convId");
  expect(projectedSeats(sanitizeCachedSnapshot(snapshot))).toEqual([]);
  expect(projectedSeats(await fixture.snapshot(29_999))[0]?.stale).toBe(false);
  expect(read).toHaveBeenCalledOnce();
});

it.each([
  { value: { conductor: "muse:meadow:harvest" }, expected: [{ conductor: "muse:meadow:harvest" }] },
  { value: { conductor: "muse:meadow:harvest", reason: "terminal-keeper-unverified" },
    expected: [{ conductor: "muse:meadow:harvest", reason: "terminal-keeper-unverified" }] },
  { value: { conductor: "muse:meadow:harvest", reason: "contested", terminal: "h2a-muse-companion" },
    expected: [{ conductor: null, reason: "contested" }] },
  { value: { conductor: null, reason: "vacant" }, expected: [{ conductor: null, reason: "vacant" }] },
  { value: { conductor: null, reason: "unreadable" }, expected: [{ conductor: null, reason: "unreadable" }] },
  { value: { conductor: null }, expected: [] },
])("projects the seat reader result $value", async ({ value, expected }) => {
  const read = vi.fn<ConductorSeatReader>().mockResolvedValue([value]);
  const fixture = conductorFixture(read);
  await fixture.snapshot();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const seats = projectedSeats(await fixture.snapshot());
  expect(seats.map(({ conductor, reason }) => ({ conductor, ...(reason !== undefined ? { reason } : {}) }))).toEqual(expected);
  expect(seats.every((seat) => seat.sessionId === undefined)).toBe(true);
});

it("retains the last known holder across a timeout and rate limits retries", async () => {
  const read = vi.fn<ConductorSeatReader>();
  const fixture = conductorFixture(read);
  const holder = { conductor: fixture.conductor, terminal: fixture.terminal };
  read.mockResolvedValueOnce([holder]).mockRejectedValueOnce(Object.assign(new Error("seat timeout"), { code: "ETIMEDOUT" }));
  await fixture.snapshot();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(projectedSeats(await fixture.snapshot())[0]?.sessionId).toBe(fixture.terminal);
  expect(projectedSeats(await fixture.snapshot(30_000))[0]?.stale).toBe(false);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(projectedSeats(await fixture.snapshot(31_000))).toEqual([{
    project: "orchard", workspace: "orchard", conductor: fixture.conductor, sessionId: fixture.terminal, stale: true,
    projectAliases: ["fruit", "seed"],
  }]);
  expect(read).toHaveBeenCalledTimes(2);
});

it("publishes a successful repo while a peer read is pending", async () => {
  const root = makeTempDir("h2a-panel-seat-batch-");
  const paths = ["orchard", "slow"].map((name) => {
    const path = join(root, name);
    mkdirSync(join(path, ".git"), { recursive: true });
    return path;
  });
  const conductor = "agent:meadow:orchard";
  let finish!: () => void;
  const read = vi.fn<ConductorSeatReader>((_root, repos, _signal, publish) => {
    publish(repos.indexOf(paths[0]!), { conductor });
    return new Promise((resolve) => { finish = () => resolve([]); });
  });
  const cache = new ConductorSeatCache(root, read);
  cache.refresh(new Set(paths), () => 0);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(cache.observe(cache.repo(paths[0]!)!.key)?.value).toEqual({ conductor });
  expect(cache.observe(cache.repo(paths[1]!)!.key)).toBeUndefined();
  finish();
});

it("projects distinct checkout seats and repeats a shared holder across open and closed portfolios", async () => {
  const read = vi.fn<ConductorSeatReader>();
  const fixture = conductorFixture(read, false, [
    { title: "Other garden", projects: ["orchard", "orchard/orchard"], open: true },
    { title: "Closed garden", projects: ["orchard"], open: false },
  ]);
  const nested = join(fixture.path, "orchard");
  mkdirSync(join(nested, ".git"), { recursive: true });
  read.mockImplementation(async (_root, paths) => paths.map(path => path === nested
    ? { conductor: "agent:meadow:nested" }
    : { conductor: fixture.conductor, terminal: fixture.terminal }));
  await fixture.snapshot();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(read.mock.calls[0]?.[1]).toEqual(expect.arrayContaining([fixture.path, nested]));
  const { workspaces } = await fixture.snapshot();
  const seatsFor = (title: string) => workspaces.find(group => group.title === title)?.conductorSeats;
  const parent = expect.objectContaining({ project: "orchard", sessionId: fixture.terminal });
  expect(seatsFor("Garden")).toEqual([parent]);
  expect(seatsFor("Other garden")).toEqual(expect.arrayContaining([
    parent, expect.objectContaining({ project: "orchard/orchard", conductor: "agent:meadow:nested" }),
  ]));
  expect(seatsFor("Other garden")).toHaveLength(2);
  expect(seatsFor("Closed garden")).toEqual([parent]);
});

it("projects the same repository seat for checkout, subdirectory and linked-worktree projects", async () => {
  const read = vi.fn<ConductorSeatReader>(async (_root, paths) => paths.map(() => ({ conductor: null, reason: "vacant" })));
  const projects = ["radar", "radar/radar", "radar/.claude/worktrees/x", "radar/tmp/worktrees/y"];
  const fixture = conductorFixture(read, false, [{ title: "Radar", projects, open: true }]);
  const src = dirname(fixture.path);
  const common = join(src, "radar", ".git");
  mkdirSync(join(src, "radar", "radar"), { recursive: true });
  for (const project of projects.slice(2)) {
    const checkout = join(src, project);
    const gitDir = join(common, "worktrees", basename(project));
    mkdirSync(checkout, { recursive: true });
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(checkout, ".git"), `gitdir: ${gitDir}\n`);
    writeFileSync(join(gitDir, "commondir"), "../..\n");
  }
  await fixture.snapshot();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const { workspaces } = await fixture.snapshot();
  expect(workspaces.find(group => group.title === "Radar")?.conductorSeats).toEqual([{
    project: "radar", workspace: "radar", conductor: null, reason: "vacant", stale: false,
    projectAliases: projects.slice(1),
  }]);
});

it("uses the live seat clock and waits 30 seconds from batch completion with fixed snapshot time", async () => {
  let finish!: (values: readonly ConductorSeat[]) => void;
  const read = vi.fn<ConductorSeatReader>()
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue([]);
  const fixture = conductorFixture(read);
  await fixture.snapshot();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  fixture.setClock(5_000);
  finish([{ conductor: fixture.conductor }]);
  await new Promise<void>(resolve => setImmediate(resolve));
  await fixture.snapshot(34_999);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(read).toHaveBeenCalledOnce();
  await fixture.snapshot(35_000);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

it("marks an old observation stale only after the running refresh completes", async () => {
  let finish!: () => void;
  const read = vi.fn<ConductorSeatReader>();
  const fixture = conductorFixture(read);
  read.mockResolvedValueOnce([{ conductor: fixture.conductor }]).mockImplementationOnce(
    () => new Promise(resolve => { finish = () => resolve([]); }),
  );
  await fixture.snapshot();
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(projectedSeats(await fixture.snapshot(120_000))[0]?.stale).toBe(false);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(projectedSeats(await fixture.snapshot(180_000))[0]?.stale).toBe(false);
  finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(projectedSeats(await fixture.snapshot(180_000))[0]?.stale).toBe(true);
});

it("aborts a running seat reader when the panel stops", async () => {
  const stopped = new AbortController();
  const read = vi.fn<ConductorSeatReader>((_root, _paths, signal) =>
    new Promise(resolve => signal.addEventListener("abort", () => resolve([]), { once: true })));
  const fixture = conductorFixture(read);
  await fixture.snapshot(0, stopped.signal);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const childSignal = read.mock.calls[0]![2];
  expect(childSignal.aborted).toBe(false);
  stopped.abort();
  expect(childSignal.aborted).toBe(true);
});

it("purges unlisted paths and retains an unlisted repository observation for five minutes", async () => {
  const root = makeTempDir("h2a-panel-seat-prune-");
  const checkout = join(root, "orchard");
  const subfolder = join(checkout, "subfolder");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  mkdirSync(subfolder);
  const read = vi.fn<ConductorSeatReader>().mockResolvedValue([{ conductor: "agent:meadow:orchard" }]);
  const cache = new ConductorSeatCache(root, read);
  cache.refresh(new Set([checkout, subfolder]), () => 0);
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  const key = cache.repo(checkout)!.key;
  cache.refresh(new Set([subfolder]), () => 0);
  expect(cache.repo(checkout)).toBeUndefined();
  expect(cache.observe(key)?.value.conductor).toBe("agent:meadow:orchard");
  cache.refresh(new Set(), () => 0);
  expect(cache.repo(subfolder)).toBeUndefined();
  expect(cache.observe(key)?.value.conductor).toBe("agent:meadow:orchard");
  cache.refresh(new Set([subfolder]), () => 10_000);
  await vi.waitFor(() => expect(cache.repo(subfolder)?.key).toBe(key));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(cache.observe(key)?.value.conductor).toBe("agent:meadow:orchard");
  expect(read).toHaveBeenCalledOnce();
  cache.refresh(new Set(), () => 10_000);
  cache.refresh(new Set(), () => 309_999);
  expect(cache.observe(key)?.value.conductor).toBe("agent:meadow:orchard");
  cache.refresh(new Set(), () => 310_000);
  expect(cache.observe(key)).toBeUndefined();
  cache.refresh(new Set([checkout]), () => 310_000);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
});

it("keeps the holder after terminal proof fails and marks it stale if conductorView is missing", async () => {
  const root = makeTempDir("h2a-panel-seat-worker-");
  const checkout = join(root, "orchard");
  mkdirSync(join(checkout, ".git", "objects"), { recursive: true });
  mkdirSync(join(checkout, ".git", "refs"));
  writeFileSync(join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
  const paths = new Set([checkout]);
  const conductor = "muse:meadow:harvest";
  const terminal = "h2a-muse-companion";
  const reason = "terminal-session-unverified";
  const dataModule = (source: string) => "data:text/javascript," + encodeURIComponent(source);
  const viewModule = (value: ConductorSeat) => dataModule(
    `export const conductorView = () => (${JSON.stringify({ ...value, live: true, claimedBy: null })});`,
  );
  let conductorModule = viewModule({ conductor, terminal });
  const read: ConductorSeatReader = async (root, paths) => {
    const payload = {
      root, paths, conductorModule, source: seatWorker, workers: 1, timeout: 3_000,
      workspaceModule: dataModule("export const resolveLocalWorkspace = path => ({ id: 'fixture', path });"),
      permissions: ["--permission", "--allow-fs-read=*", "--allow-child-process"],
    };
    return new Promise((resolve, reject) => {
      const child = execFileCb(process.execPath, ["--input-type=module", "--eval", seatBatch, "4000"], (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout.trim().split("\n").filter(Boolean).map(line => (JSON.parse(line) as { value: ConductorSeat }).value));
      });
      child.stdin?.on("error", reject);
      child.stdin?.write(JSON.stringify(payload) + "\n");
    });
  };
  const cache = new ConductorSeatCache(root, read);
  const observation = () => {
    const repo = cache.repo(checkout);
    return repo && cache.observe(repo.key);
  };
  cache.refresh(paths, () => 0);
  await vi.waitFor(() => expect(observation()).toEqual({ value: { conductor, terminal }, stale: false }), { timeout: 4_500 });

  conductorModule = viewModule({ conductor, reason });
  cache.refresh(paths, () => 30_000);
  await vi.waitFor(() => expect(observation()).toEqual({ value: { conductor, reason }, stale: false }), { timeout: 4_500 });

  conductorModule = dataModule('export const conductorFor = () => ({ conductor: "legacy", live: true });');
  cache.refresh(paths, () => 60_000);
  await vi.waitFor(() => expect(observation()).toEqual({ value: { conductor, reason }, stale: true }), { timeout: 4_500 });
}, 15_000);

// These batch lifecycle tests use synthetic workers.
it("the seat batch keeps a successful result next to a failing and a timed-out worker", async () => {
  const payload = {
    paths: ["failure", "timeout", "success"], permissions: [], workers: 1, timeout: 1_000,
    source: `import { parentPort, workerData } from "node:worker_threads";
      if (workerData.checkout === "failure") throw new Error("fixture read failed");
      if (workerData.checkout === "timeout") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      parentPort.postMessage({ conductor: workerData.checkout });`,
  };
  const { error, stdout } = await new Promise<{ error: unknown; stdout: string }>(resolve => {
    const child = execFileCb(process.execPath, ["--input-type=module", "--eval", seatBatch, "8000"],
      { timeout: 9_000 }, (error, stdout) => resolve({ error, stdout }));
    child.stdin?.on("error", () => {});
    child.stdin?.write(JSON.stringify(payload) + "\n");
  });
  expect(error).toBeNull();
  expect(stdout.trim().split("\n").map(line => JSON.parse(line)))
    .toEqual([{ index: 2, value: { conductor: "success" } }]);
}, 10_000);

it.each(["stdin closed", "deadline"])("the batch exits on its own when %s", async (stop) => {
  const deadline = stop === "deadline" ? "1000" : "5000";
  const payload = {
    paths: ["fixture"], permissions: [], workers: 1, timeout: 10_000,
    source: `import { parentPort } from "node:worker_threads";
      parentPort.postMessage({ conductor: "fixture" });
      setInterval(() => {}, 1000);`,
  };
  const { code, stdout } = await new Promise<{ code: string | number | null | undefined; stdout: string }>(resolve => {
    const child = execFileCb(process.execPath, ["--input-type=module", "--eval", seatBatch, deadline],
      { timeout: 4_000 }, (error, stdout) => resolve({ code: error?.code, stdout }));
    child.stdin?.on("error", () => {});
    if (stop === "stdin closed") child.stdout?.once("data", () => child.stdin?.end());
    child.stdin?.write(JSON.stringify(payload) + "\n");
  });
  if (stop === "stdin closed") {
    expect(stdout).toContain('"conductor":"fixture"');
    expect(code).toBeUndefined();
  } else {
    expect(code).toBe(1);
  }
}, 8_000);

describe("pane role profiles", () => {
  it("should resolve each pin field independently and keep the explicit CONTROL supervisor role", () => {
    const home = makeTempDir("h2a-role-precedence-");
    const supervisor = { convId: "f0000000-0000-4000-8000-000000000001", label: "Supervisor" };
    const conductor = { convId: "f0000000-0000-4000-8000-000000000002", label: "Conductor" };
    const observer = { convId: "f0000000-0000-4000-8000-000000000003", label: "Observer" };
    const pinned = [{ ...supervisor, profile: "Contrôle de poste" }, { ...conductor, role: "PRINCIPAL" }, observer];
    const liveByConvId = new Map<string, RightPanelSession>(pinned.map(({ convId, label }) => [convId, {
      id: `fixture-${label.toLowerCase()}`, label, status: "running", role: "AGENTS", profile: "swarm",
    }]));
    const { pinned: rows } = resolvePinnedRowsForGroup({
      home, liveByConvId, registryEntries: [], group: {
        title: "Example projects", permanent: true, managerConvId: supervisor.convId,
        supervisorAssignmentRef: "example-supervisor", pinned,
        managers: [
          {
            tenantId: "example", agentRef: "example-observer", assignmentRef: "example-supervisor",
            targetWorkspaceId: null, roleRef: "CONTROL", profileRef: "archi", pinned: true,
            restoreTarget: { workspaceId: "orchard", scopeRef: "example-scope" },
          },
          {
            tenantId: "example", agentRef: conductor.convId, assignmentRef: "example-conductor",
            targetWorkspaceId: "orchard", roleRef: "CONDUCTOR", profileRef: "Assistant d’activité", pinned: false,
          },
        ],
      },
    });
    expect(rows.map(({ role, profile }) => [role, profile])).toEqual([
      ["control", "controle-poste"], ["principal", "assistant-activite"], ["agent", "swarm"],
    ]);
  });

  it.each([false, true])(
    "should prefer explicit pins, then manager bindings, then presence in consultation=%s",
    async (consultationMode) => {
      const home = makeTempDir("h2a-role-profiles-");
      const registryPath = join(home, "registry.json");
      const h2aRoot = join(home, ".h2a");
      mkdirSync(join(h2aRoot, "presence"), { recursive: true });
      const now = new Date("2026-01-01T00:00:00Z");
      const inputs = [
        { project: "orchard", role: "PRINCIPAL", profile: "archi" },
        { project: "garden", role: "CONTROL", profile: "Contrôle de poste" },
        { project: "greenhouse", role: "CONDUCTOR", profile: "swarm" },
      ];
      const entries: RegistryEntry[] = inputs.map(({ project, role, profile }, idx) => {
        const id = `h2a-${project}`;
        const cwd = join(home, "src", project);
        mkdirSync(cwd, { recursive: true });
        writeFileSync(join(h2aRoot, "presence", `${id}.json`), JSON.stringify({
          instance: `fixture-${project}`,
          heartbeatAt: now.toISOString(),
          role,
          profile,
          launchContext: { nativePty: { session: id } },
        }));
        return {
          id, cwd, label: project, tmuxSession: id, tool: "codex", kind: "local-native",
          source: "run", sessionClass: "human",
          enrolledAt: now.toISOString(), lastSeenAt: now.toISOString(),
          convId: `f0000000-0000-4000-8000-00000000000${idx}`,
        };
      });
      writeRegistry(registryPath, entries);

      const parentId = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
      const group = {
        schemaVersion: 1,
        id: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
        parentGroupId: parentId,
        title: "Example projects", name: "Example projects", order: 0, open: true,
        permanent: false, owner: { iss: "test", sub: "example" }, nodeId: "example-node",
        revision: "example-revision", members: [],
        projects: inputs.map(({ project }) => project),
        pinned: entries.map(({ convId, label }, idx) => ({
          convId: convId!, label: label!,
          ...(idx === 0 ? { role: "CONTROL", profile: "Contrôle de poste" } : {}),
        })),
        managers: entries.slice(0, 2).map(({ convId }, idx) => ({
          tenantId: "example-tenant", agentRef: convId!, assignmentRef: `example-${idx}`,
          roleRef: "CONDUCTOR", profileRef: "Assistant d’activité",
          targetWorkspaceId: inputs[idx]!.project, pinned: false,
        })),
      };
      const snapshot = await buildLiveRightPanelSnapshot({
        currentSessionId: entries[0]!.id,
        home, registryPath, h2aRoot, consultationMode,
        nowMs: now.getTime(),
        config: { layout: {
          maxPerWindow: 12, sharedWindows: 2,
          groups: [group, { id: parentId, title: "Example activity", order: 1 }],
        } },
        collectNative: async () => makeInventory(entries.map(({ id }) => makeNativeState(id))),
        listTmux: async () => ({ known: true, sessions: [] }),
        activeWriterProbes: {
          listClaudeSessions: () => [],
          listProcProcesses: () => [],
          listTmuxPanes: async () => ({ known: true, panes: [] }),
        },
        trackSources: [],
      });
      const projects = snapshot.workspaces.find(({ title }) => title === group.title)!;
      expect(projects).toMatchObject({ parentGroupId: parentId });
      expect(projects.workspaceAssignments).toEqual(group.managers.map(({ targetWorkspaceId, agentRef, assignmentRef }) => ({
        targetWorkspaceId, agentRef, assignmentRef,
      })));
      expect(projects.readOnlyReason).toBeUndefined();
      const rolesAndProfiles = [
        ["control", "controle-poste"],
        ["conductor", "assistant-activite"],
        ["conductor", "swarm"],
      ];
      expect(projects.pinned?.map(({ role, profile }) => [role, profile])).toEqual(rolesAndProfiles);
      expect(entries.map(({ id }) => {
        const session = projects.sessions.find((row) => row.id === id);
        return [session?.role, session?.profile];
      })).toEqual(rolesAndProfiles);
    },
  );

  it("should ignore a fresh presence whose pid is provably dead, before any reap", async () => {
    const home = makeTempDir("h2a-dead-pid-presence-");
    const registryPath = join(home, "registry.json");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    const now = new Date("2026-01-01T00:00:00Z");
    // 2^31-2 is above any Linux pid_max: the signal-0 probe reports it dead.
    const pids = { orchard: process.pid, garden: 2_147_483_646, greenhouse: undefined };
    const entries: RegistryEntry[] = Object.entries(pids).map(([project, pid]) => {
      const id = `h2a-${project}`;
      mkdirSync(join(home, "src", project), { recursive: true });
      writeFileSync(join(h2aRoot, "presence", `${id}.json`), JSON.stringify({
        instance: `fixture-${project}`, heartbeatAt: now.toISOString(), role: "CONDUCTOR",
        ...(pid !== undefined ? { pid } : {}),
        launchContext: { nativePty: { session: id } },
      }));
      return {
        id, cwd: join(home, "src", project), label: project, tmuxSession: id, tool: "codex",
        kind: "local-native", source: "run", sessionClass: "human",
        enrolledAt: now.toISOString(), lastSeenAt: now.toISOString(),
      };
    });
    writeRegistry(registryPath, entries);
    const snapshot = await buildLiveRightPanelSnapshot({
      currentSessionId: entries[0]!.id, home, registryPath, h2aRoot, nowMs: now.getTime(),
      collectNative: async () => makeInventory(entries.map(({ id }) => makeNativeState(id))),
      listTmux: async () => ({ known: true, sessions: [] }),
      activeWriterProbes: {
        listClaudeSessions: () => [],
        listProcProcesses: () => [],
        listTmuxPanes: async () => ({ known: true, panes: [] }),
      },
      trackSources: [],
    });
    const sessions = snapshot.workspaces.flatMap((workspace) => workspace.sessions);
    const roleOf = (id: string) => sessions.find((row) => row.id === id)?.role;
    expect(roleOf("h2a-orchard")).toBe("conductor");
    expect(roleOf("h2a-greenhouse")).toBe("conductor");
    expect(roleOf("h2a-garden")).not.toBe("conductor");
  });
});

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));
const TRACK_BIN = resolve(HERE, "../../../track/dist/cli/bin.js");

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("station snapshot cache writes", () => {
  const partition = { ownerKey: "owner", nodeId: "node" };
  const intervalMs = 4_000;
  const snapshot = (title: string) => buildRightPanelSnapshot({
    groups: [{ title, sessions: [] }], decisions: [],
  });

  function fixture() {
    const filePath = join(makeTempDir("station-snapshot-cache-"), "station-snapshot-cache.json");
    const options = { filePath, writeIntervalMs: intervalMs };
    return { filePath, options, cache: new PartitionedSnapshotCache(options) };
  }

  it("makes zero disk writes across 60 seconds of idle refreshes with ticking fields", async () => {
    vi.useFakeTimers();
    try {
      const { filePath, options, cache } = fixture();
      const idleSnapshot = (tick: number) => ({
        ...buildRightPanelSnapshot({
          groups: [{
            title: "Portfolio",
            conductorSeats: [{ workspace: "repo", conductor: `agent:seat:${tick}`, stale: tick > 0 }],
            sessions: [{
              id: "idle-session",
              label: "Idle session",
              status: "idle",
              mtimeMs: Date.now(),
              identityDetails: [{ id: "identity", text: `claude · ${tick} min`, whenSelected: true }],
              delegatedChildren: [{
                id: "claude-subagent-fold:parent",
                label: `1 closed (${tick}s ago)`,
                tool: "claude",
                state: "done",
                origin: "claude-subagent",
                fold: true,
              }],
            }],
          }],
          decisions: [],
        }),
        attentionCount: tick,
        collapsedLit: tick % 2 === 1,
      });
      cache.set(partition, Date.now(), idleSnapshot(0));
      await vi.advanceTimersByTimeAsync(intervalMs);
      const warmCache = new PartitionedSnapshotCache(options);
      // The writer replaces the file atomically, so each replacement changes its inode.
      const inode = statSync(filePath).ino;
      let loads = 0;
      const refresher = new RightPanelSnapshotRefresher({
        initialSnapshot: idleSnapshot(0),
        now: Date.now,
        load: async () => {
          loads++;
          const next = idleSnapshot(loads);
          warmCache.set(partition, Date.now(), next);
          return next;
        },
      });
      let writes = 0;
      let previousInode = inode;
      for (let i = 0; i < 60; i++) {
        await vi.advanceTimersByTimeAsync(1_000);
        await refresher.maybeRefresh();
        const nextInode = statSync(filePath).ino;
        if (nextInode !== previousInode) writes++;
        previousInode = nextInode;
      }
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(loads).toBe(60);
      expect(writes + Number(statSync(filePath).ino !== previousInode)).toBe(0);
      expect(warmCache.get(partition, Date.now())?.attentionCount).toBe(60);
    } finally {
      vi.useRealTimers();
    }
  });

  it("omits last activity timestamps from disk and ignores them when deciding to write", async () => {
    vi.useFakeTimers();
    try {
      const { filePath, cache } = fixture();
      const snapshotWithActivity = (lastActivityAt: number) => buildRightPanelSnapshot({
        groups: [{
          title: "Portfolio",
          sessions: [{ id: "live-1", label: "Live", status: "idle", lastActivityAt }],
          pinned: [{ convId: "conv-1", label: "Pinned", lastActivityAt }],
        }],
        decisions: [],
      });
      const nowMs = Date.now();
      cache.set(partition, nowMs, snapshotWithActivity(nowMs - 2));
      await vi.advanceTimersByTimeAsync(intervalMs);
      const inode = statSync(filePath).ino;
      expect(readFileSync(filePath, "utf8")).not.toContain('"lastActivityAt"');

      cache.set(partition, nowMs, snapshotWithActivity(nowMs - 1));
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(statSync(filePath).ino).toBe(inode);
      cache.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes under 50 KB/s with 30 sessions and rebuildable tracking data", async () => {
    vi.useFakeTimers();
    try {
      const { filePath, options, cache } = fixture();
      const sessions = Array.from({ length: 30 }, (_, i): RightPanelSession => ({
        id: `session-${i}`, label: `Lane ${i}`, status: "idle",
      }));
      const largeTrackItems = Array.from({ length: 1_000 }, (_, i) => ({
        id: `item-${i}`, title: "x".repeat(5_000), status: "open",
      }));
      cache.set(partition, Date.now(), buildRightPanelSnapshot({
        groups: [{ title: "Portfolio", sessions }], decisions: [], trackItems: largeTrackItems,
      }));
      await vi.advanceTimersByTimeAsync(intervalMs);
      let writtenBytes = statSync(filePath).size;
      let inode = statSync(filePath).ino;
      for (let second = 1; second <= 60; second++) {
        cache.set(partition, Date.now(), buildRightPanelSnapshot({
          groups: [{ title: "Portfolio", sessions: [
            { ...sessions[0]!, label: `Renamed lane ${second}` }, ...sessions.slice(1),
          ] }],
          decisions: [], trackItems: largeTrackItems,
        }));
        await vi.advanceTimersByTimeAsync(1_000);
        const stat = statSync(filePath);
        if (stat.ino !== inode) writtenBytes += stat.size;
        inode = stat.ino;
      }
      console.info(`Station cache fixture: ${writtenBytes} bytes / 60 seconds (30 sessions)`);
      expect(writtenBytes / 60).toBeLessThan(50_000);
      const persisted = new PartitionedSnapshotCache(options).get(partition, Date.now());
      expect(persisted?.workspaces[0]?.sessions).toHaveLength(30);
      expect(persisted?.workspaces[0]?.sessions[0]?.label).toBe("Renamed lane 60");
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds writes over 10 seconds of changes and persists the latest snapshot", async () => {
    vi.useFakeTimers();
    try {
      const { filePath, options, cache } = fixture();
      renameProbe.renames.length = 0;
      const startMs = Date.now();
      for (let i = 1; i <= 10; i++) {
        cache.set(partition, Date.now(), snapshot(`Portfolio ${i}`));
        await vi.advanceTimersByTimeAsync(1_000);
      }
      const writeTimes = renameProbe.renames
        .filter(({ to, at }) => to === filePath && at >= startMs && at <= startMs + 10_000)
        .map(({ at }) => at);
      expect(writeTimes).toHaveLength(2);
      for (let i = 1; i < writeTimes.length; i++) {
        expect(writeTimes[i]! - writeTimes[i - 1]!).toBeGreaterThanOrEqual(intervalMs);
      }
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(new PartitionedSnapshotCache(options).get(partition, Date.now())?.workspaces[0]?.title)
        .toBe("Portfolio 10");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([undefined, "{truncated"])("rebuilds after a cold cache load (%s)", async (contents) => {
    vi.useFakeTimers();
    try {
      const { filePath, options } = fixture();
      if (contents !== undefined) writeFileSync(filePath, contents);
      const cache = new PartitionedSnapshotCache(options);
      expect(cache.get(partition, Date.now())).toBeUndefined();
      cache.set(partition, Date.now(), snapshot("Rebuilt"));
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(new PartitionedSnapshotCache(options).get(partition, Date.now())?.workspaces[0]?.title)
        .toBe("Rebuilt");
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes the latest change at close and ignores late refreshes", async () => {
    vi.useFakeTimers();
    try {
      const { filePath, options, cache } = fixture();
      cache.set(partition, Date.now(), snapshot("First"));
      cache.set(partition, Date.now(), snapshot("Last before close"));
      expect(existsSync(filePath)).toBe(false);
      cache.close();
      const inode = statSync(filePath).ino;
      cache.set(partition, Date.now(), snapshot("Late refresh"));
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(statSync(filePath).ino).toBe(inode);
      expect(new PartitionedSnapshotCache(options).get(partition, Date.now())?.workspaces[0]?.title)
        .toBe("Last before close");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not write when a pending change reverts to the persisted content", async () => {
    vi.useFakeTimers();
    try {
      const { filePath, cache } = fixture();
      cache.set(partition, Date.now(), snapshot("Initial"));
      await vi.advanceTimersByTimeAsync(intervalMs);
      const inode = statSync(filePath).ino;
      cache.set(partition, Date.now(), snapshot("Temporary change"));
      cache.set(partition, Date.now(), snapshot("Initial"));
      await vi.advanceTimersByTimeAsync(intervalMs);
      cache.close();
      expect(statSync(filePath).ino).toBe(inode);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes the stale cache file when the persisted projection exceeds 4 MiB", async () => {
    vi.useFakeTimers();
    try {
      const { filePath, options, cache } = fixture();
      cache.set(partition, Date.now(), snapshot("Stale before overflow"));
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(existsSync(filePath)).toBe(true);

      const oversizedSessions = Array.from({ length: 90 }, (_, i): RightPanelSession => ({
        id: `oversized-${i}`,
        label: `Lane ${i} ${"x".repeat(50_000)}`,
        status: "idle",
      }));
      cache.set(partition, Date.now(), buildRightPanelSnapshot({
        groups: [{ title: "Oversized portfolio", sessions: oversizedSessions }],
        decisions: [],
      }));
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(existsSync(filePath)).toBe(false);
      expect(new PartitionedSnapshotCache(options).get(partition, Date.now())).toBeUndefined();

      cache.set(partition, Date.now(), snapshot("Recovered"));
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(new PartitionedSnapshotCache(options).get(partition, Date.now())?.workspaces[0]?.title)
        .toBe("Recovered");
    } finally {
      vi.useRealTimers();
    }
  });

  it("persists sessionCount across restart and writes on an isolated sessionCount change", async () => {
    vi.useFakeTimers();
    try {
      const { filePath, options, cache } = fixture();
      const snapshotWithCount = (sessionCount: number) => buildRightPanelSnapshot({
        groups: [{
          title: "Portfolio",
          sessionCount,
          sessions: [{ id: "live-1", label: "Live", status: "idle" }],
          restorable: [
            { id: "restorable-1", label: "Stopped", detail: "stopped", reason: "stopped" },
          ],
        }],
        decisions: [],
      });
      cache.set(partition, Date.now(), snapshotWithCount(3));
      await vi.advanceTimersByTimeAsync(intervalMs);
      const firstInode = statSync(filePath).ino;
      expect(
        new PartitionedSnapshotCache(options).get(partition, Date.now())?.workspaces[0]?.sessionCount,
      ).toBe(3);

      cache.set(partition, Date.now(), snapshotWithCount(4));
      await vi.advanceTimersByTimeAsync(intervalMs);
      expect(statSync(filePath).ino).not.toBe(firstInode);
      expect(
        new PartitionedSnapshotCache(options).get(partition, Date.now())?.workspaces[0]?.sessionCount,
      ).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });
});

function writeRegistry(path: string, entries: RegistryEntry[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const normalized = entries.map((e) => ({
    enrolledAt: e.enrolledAt ?? e.lastSeenAt,
    ...e,
  }));
  writeFileSync(path, JSON.stringify({ version: 1, entries: normalized }, null, 2), "utf8");
}

function makeNativeState(
  id: string,
  overrides: Partial<NativeTerminalSessionState> = {},
): NativeTerminalSessionState & { socketPath: string } {
  return {
    id,
    generation: "gen-1",
    incarnation: "inc-1",
    pid: process.pid,
    status: "running",
    latestSeq: 1,
    exit: null,
    stopSignal: null,
    controlled: false,
    socketPath: "/fake/host-1.sock",
    ...overrides,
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

async function runTrackFixture(
  trackDir: string,
  args: string[],
  cwd: string,
): Promise<string> {
  const { stdout } = await execFile(
    process.execPath,
    [TRACK_BIN, ...args, "--track-dir", trackDir],
    { cwd, timeout: 10_000 },
  );
  return stdout;
}

async function initTrackJournalWithRealEvents(repoRoot: string): Promise<{
  trackDir: string;
  decisionWithArtifactId: string;
  decisionWithItemLinkId: string;
  deferredDecisionId: string;
  settledDecisionId: string;
}> {
  const trackDir = join(repoRoot, ".track");
  mkdirSync(trackDir, { recursive: true });
  const env = { ...process.env, TRACK_ACTOR: "human:owner" };
  const execTrack = async (args: string[]) => {
    const { stdout } = await execFile(
      process.execPath,
      [TRACK_BIN, ...args, "--track-dir", trackDir],
      { cwd: repoRoot, env, timeout: 10_000 },
    );
    return stdout.trim();
  };

  await execTrack(["init"]);
  const item1Out = await execTrack([
    "item",
    "new",
    "--kind",
    "feature",
    "--title",
    "Target item with spec link",
    "--workspace",
    "core",
    "--accountable",
    "h2a-beta",
  ]);
  const item1Id = item1Out.match(/[0-9A-HJKMNP-TV-Z]{26}/)![0]!;
  await execTrack([
    "item",
    "link",
    item1Id,
    "--kind",
    "spec",
    "--locator",
    "docs/specs/item1-spec.md",
  ]);

  const optionsJson = JSON.stringify([
    { id: "opt-a", title: "Option A", summary: "Keep async sibling CLI" },
    { id: "opt-b", title: "Option B", summary: "Bundle directly" },
  ]);

  // Decision 1: pending, has rendered-view artifact (priority over item links) + claude.ai artifact
  const d1Out = await execTrack([
    "decision",
    "new",
    "--kind",
    "orientation",
    "--title",
    "Use async Track binary",
    "--workspace",
    "core",
    "--targets",
    item1Id,
    "--context",
    "Compare OQ-19 options",
    "--options-json",
    optionsJson,
    "--recommendation",
    "opt-a",
    "--rationale",
    "Preserves closed package payload",
  ]);
  const d1Id = d1Out.match(/[0-9A-HJKMNP-TV-Z]{26}/)![0]!;
  await execTrack([
    "decision",
    "add-artifact",
    d1Id,
    "--kind",
    "rendered-view",
    "--view-ref",
    "docs/dossiers/d1.md",
  ]);

  // Decision 2: pending, NO artifact on decision itself -> falls back to DECIDES target item links[] + RACI
  const d2Out = await execTrack([
    "decision",
    "new",
    "--kind",
    "commitment",
    "--title",
    "Follow item spec link",
    "--workspace",
    "core",
    "--targets",
    item1Id,
    "--context",
    "Uses target item link",
    "--options-json",
    optionsJson,
    "--recommendation",
    "opt-a",
    "--rationale",
    "Fallback to target item links",
  ]);
  const d2Id = d2Out.match(/[0-9A-HJKMNP-TV-Z]{26}/)![0]!;

  // Decision 3: deferred, chat: artifact (not openable)
  const d3Out = await execTrack([
    "decision",
    "new",
    "--kind",
    "orientation",
    "--title",
    "Deferred choice",
    "--workspace",
    "core",
    "--targets",
    item1Id,
    "--context",
    "Deferred context",
    "--options-json",
    optionsJson,
    "--recommendation",
    "opt-a",
    "--rationale",
    "Later",
  ]);
  const d3Id = d3Out.match(/[0-9A-HJKMNP-TV-Z]{26}/)![0]!;
  await execTrack([
    "decision",
    "add-artifact",
    d3Id,
    "--kind",
    "rendered-view",
    "--view-ref",
    "chat:thread-42",
  ]);
  await execTrack(["decision", "outcome", d3Id, "deferred"]);

  // Decision 4: settled (go) -> MUST be excluded
  const d4Out = await execTrack([
    "decision",
    "new",
    "--kind",
    "orientation",
    "--title",
    "Settled choice",
    "--workspace",
    "core",
    "--targets",
    item1Id,
    "--context",
    "Already decided",
    "--options-json",
    optionsJson,
    "--recommendation",
    "opt-a",
    "--rationale",
    "Done",
  ]);
  const d4Id = d4Out.match(/[0-9A-HJKMNP-TV-Z]{26}/)![0]!;
  await execTrack(["decision", "select", d4Id, "opt-a", "--outcome", "go"]);

  return {
    trackDir,
    decisionWithArtifactId: d1Id,
    decisionWithItemLinkId: d2Id,
    deferredDecisionId: d3Id,
    settledDecisionId: d4Id,
  };
}

describe("right-panel-snapshot — Étape 1/3/4/5 live projection & Track cache (02-L0.5a)", () => {
  it("cancels a running Track read at detach and does not start a follow-up subprocess", async () => {
    const repoRoot = makeTempDir("panel-track-detach-");
    const trackDir = join(repoRoot, ".track");
    mkdirSync(trackDir);
    writeFileSync(join(trackDir, "events.jsonl"), "");
    const ready = join(repoRoot, "track-started");
    const controller = new AbortController();
    const cache = new TrackJournalCache({
      signal: controller.signal,
      timeoutMs: 1500,
      target: {
        command: process.execPath,
        prefixArgs: ["-e", 'require("fs").writeFileSync(process.argv[1], "ready"); setInterval(() => {}, 1000);', "--", ready],
      },
    });
    const read = cache.runCachedJson({ trackDir, args: [] });
    try {
      await expect.poll(() => existsSync(ready), { timeout: 1000 }).toBe(true);
    } finally {
      controller.abort();
    }
    const detachedAt = performance.now();
    expect(await read).toMatchObject({ ok: false });
    expect(performance.now() - detachedAt).toBeLessThan(500);
    rmSync(ready);
    expect(await cache.runCachedJson({ trackDir, args: [] })).toMatchObject({ ok: false });
    expect(existsSync(ready)).toBe(false);
  });

  it("carries known progress and start times and omits unknown activity times", async () => {
    const home = makeTempDir("h2a-panel-activity-");
    const registryPath = join(home, "registry.json");
    const cwd = join(home, "src", "orchard");
    const convId = "f0000000-0000-4000-8000-000000000001";
    const nowMs = 1_800_000_000_000;
    const nowIso = new Date(nowMs).toISOString();
    const startedAt = nowMs - 60_000;
    const progressAt = nowMs - 1_000;
    const ids = ["h2a-orchard", "h2a-unknown"];
    const subagentDir = join(home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), convId, "subagents");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(subagentDir, { recursive: true });
    const transcript = join(subagentDir, "agent-child.jsonl");
    writeFileSync(transcript, "");
    utimesSync(transcript, new Date(progressAt), new Date(progressAt));
    writeRegistry(registryPath, ids.map((id, index) => ({
      id, cwd, tmuxSession: id, tool: index === 0 ? "claude" : "codex",
      ...(index === 0 ? { convId } : {}),
      kind: "local-native", source: "run", sessionClass: "human",
      enrolledAt: nowIso, lastSeenAt: nowIso,
    })));

    const snapshot = await buildLiveRightPanelSnapshot({
      home, env: {}, registryPath, h2aRoot: join(home, ".h2a"), nowMs,
      config: { layout: { maxPerWindow: 12, sharedWindows: 1, groups: [{ title: "Orchard", projects: ["orchard"] }] } },
      collectNative: async () => makeInventory([
        makeNativeState("h2a-orchard", { startedAt }),
        makeNativeState("h2a-unknown"),
      ]),
      listTmux: async () => ({ known: true, sessions: [] }),
      unmanagedProbe: { listProcesses: () => [], readUid: () => undefined, readCwd: () => undefined },
      trackSources: [],
    });

    const sessions = snapshot.workspaces.flatMap((workspace) => workspace.sessions);
    const parent = sessions.find((row) => row.id === "h2a-orchard");
    expect(parent?.lastActivityAt).toBe(startedAt);
    expect(parent?.delegatedChildren).toContainEqual(expect.objectContaining({
      origin: "claude-subagent", lastActivityAt: progressAt,
    }));
    const unknown = sessions.find((row) => row.id === "h2a-unknown");
    expect(unknown).toBeDefined();
    expect(unknown).not.toHaveProperty("lastActivityAt");
  });

  it("projects 15 sessions in one explicit group (uncapped) + 3 ungrouped projects in stable 'other' tab, excluding delegated", async () => {
    const home = makeTempDir("h2a-panel-snap-");
    const registryPath = join(home, "registry.json");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });

    const entries: RegistryEntry[] = [];
    const nativeStates: Array<NativeTerminalSessionState & { socketPath: string }> = [];

    // 15 live human sessions in project "core" (exceeds restore's maxPerWindow=12!)
    for (let i = 1; i <= 15; i += 1) {
      const id = `h2a-core-${String(i).padStart(2, "0")}`;
      const cwd = join(home, "src", "core");
      mkdirSync(cwd, { recursive: true });
      entries.push({
        id,
        tool: "claude",
        kind: "local-native",
        cwd,
        label: `core-${String(i).padStart(2, "0")}`,
        tmuxSession: id,
        source: "run",
        sessionClass: "human",
        lastSeenAt: new Date(1_700_000_000_000 + i * 1_000).toISOString(),
      });
      nativeStates.push(makeNativeState(id, { controlled: i === 2 }));
    }

    // 1 delegated background job in "core" -> MUST NOT appear in top-level sessions
    entries.push({
      id: "h2a-core-job-1",
      tool: "claude",
      kind: "local-native",
      cwd: join(home, "src", "core"),
      label: "worker-delegated",
      tmuxSession: "h2a-core-job-1",
      source: "run",
      role: "job",
      delegationOrigin: "mcp:h2a_run",
      delegatorInstance: "inst-core-1",
      lastSeenAt: new Date(1_700_000_099_000).toISOString(),
    });
    nativeStates.push(makeNativeState("h2a-core-job-1"));

    // 3 ungrouped projects with varying recency (zeta newest, alpha oldest)
    const ungrouped = [
      { project: "zeta", mtime: 1_700_000_900_000 },
      { project: "alpha", mtime: 1_700_000_100_000 },
      { project: "mid", mtime: 1_700_000_500_000 },
    ];
    for (const u of ungrouped) {
      const id = `h2a-${u.project}`;
      const cwd = join(home, "src", u.project);
      mkdirSync(cwd, { recursive: true });
      entries.push({
        id,
        tool: "codex",
        kind: "local-native",
        cwd,
        label: u.project,
        tmuxSession: id,
        source: "run",
        sessionClass: "human",
        lastSeenAt: new Date(u.mtime).toISOString(),
      });
      nativeStates.push(makeNativeState(id));
    }

    writeRegistry(registryPath, entries);

    const config: RemoteCliConfig = {
      layout: {
        maxPerWindow: 12,
        sharedWindows: 2,
        groups: [{ title: "Core Group", projects: ["core"] }],
      },
    };

    const snap1 = await buildLiveRightPanelSnapshot({
      currentSessionId: "h2a-core-01",
      home,
      // Hermetic seams (same as the S2 closed-portfolio case below):
      // without them the snapshot scans the REAL host process table and
      // any foreign agent CLI on this machine leaks into `other`.
      env: {},
      unmanagedProbe: {
        listProcesses: () => [],
        readUid: () => undefined,
        readCwd: () => undefined,
      },
      config,
      registryPath,
      h2aRoot,
      collectNative: async () => makeInventory(nativeStates),
      trackSources: [],
      draftDoubles: {
        compatGuardForSession: (id) => id === "h2a-core-03",
        draftCapabilityForSession: () => "refused-no-draft-adapter",
        draftRecoveryForSession: (id) =>
          id === "h2a-core-04" ? "saved-for-recovery" : "none",
      },
    });

    expect(snap1.degraded).toBe(false);
    expect(snap1.workspaces.map((w) => w.title)).toEqual(["Core Group", "other"]);
    // Uncapped: all 15 human sessions appear; delegated worker is excluded
    expect(snap1.workspaces[0]!.sessions).toHaveLength(15);
    expect(
      snap1.workspaces.flatMap((w) => w.sessions).some((s) => s.label === "worker-delegated"),
    ).toBe(false);
    // Stable 'other' tab ordered by project name (alpha, mid, zeta), not recency
    expect(snap1.workspaces[1]!.sessions.map((s) => s.label)).toEqual([
      "alpha",
      "mid",
      "zeta",
    ]);

    // Step 5 projection fields: displayedHere, controlledElsewhere, compatGuard, draftCapability, draftRecovery
    const s1 = snap1.workspaces[0]!.sessions.find((s) => s.id === "h2a-core-01")!;
    const s2 = snap1.workspaces[0]!.sessions.find((s) => s.id === "h2a-core-02")!;
    const s3 = snap1.workspaces[0]!.sessions.find((s) => s.id === "h2a-core-03")!;
    const s4 = snap1.workspaces[0]!.sessions.find((s) => s.id === "h2a-core-04")!;
    expect(s1.displayedHere).toBe(true);
    expect(s1.controlledElsewhere).toBe(false);
    expect(s2.displayedHere).toBe(false);
    expect(s2.controlledElsewhere).toBe(true);
    expect(s3.compatGuard).toBe(true);
    expect(s4.draftRecovery).toBe("saved-for-recovery");
    expect(s1.draftCapability).toBe("refused-no-draft-adapter");

    // Change recency so alpha becomes newest: 'other' tab order MUST stay alpha, mid, zeta
    entries.find((e) => e.id === "h2a-alpha")!.lastSeenAt = new Date(
      1_700_009_999_000,
    ).toISOString();
    writeRegistry(registryPath, entries);

    const snap2 = await buildLiveRightPanelSnapshot({
      currentSessionId: "h2a-core-01",
      home,
      env: {},
      unmanagedProbe: {
        listProcesses: () => [],
        readUid: () => undefined,
        readCwd: () => undefined,
      },
      config,
      registryPath,
      h2aRoot,
      collectNative: async () => makeInventory(nativeStates),
      trackSources: [],
    });
    expect(snap2.workspaces[1]!.sessions.map((s) => s.label)).toEqual([
      "alpha",
      "mid",
      "zeta",
    ]);
  });

  it("reads real Track CLI JSON on fixture journal, caches on (size, mtime), coalesces concurrent reads, and degrades only failed source", async () => {
    const root = makeTempDir("h2a-panel-track-");
    const repoA = join(root, "repo-a");
    const repoB = join(root, "repo-b");
    const repoMissing = join(root, "repo-missing");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(repoMissing, { recursive: true });

    const [fixtureA, fixtureB] = await Promise.all([
      initTrackJournalWithRealEvents(repoA),
      initTrackJournalWithRealEvents(repoB),
    ]);
    const eventsBeforeA = statSync(join(fixtureA.trackDir, "events.jsonl"));

    let callsA = 0;
    let callsB = 0;
    const realTarget: SiblingBinaryTarget = {
      command: process.execPath,
      prefixArgs: [TRACK_BIN],
    };
    const countingExec: SiblingExecFn = async (cmd, args, opts) => {
      const dirIdx = args.indexOf("--track-dir");
      const dir = dirIdx >= 0 ? args[dirIdx + 1] : "";
      if (dir === fixtureA.trackDir) callsA += 1;
      if (dir === fixtureB.trackDir) callsB += 1;
      try {
        const { stdout, stderr } = await execFile(cmd, [...args], {
          timeout: opts.timeoutMs,
          cwd: opts.cwd,
          env: opts.env,
          maxBuffer: 8 * 1024 * 1024,
        });
        return { ok: true, stdout, stderr };
      } catch (err) {
        const e = err as NodeJS.ErrnoException & { code?: string | number };
        return { ok: false, reason: "error", message: String(e.message ?? err) };
      }
    };

    const cache = new TrackJournalCache({
      target: realTarget,
      exec: countingExec,
    });

    // Concurrent calls for the same journal coalesce into a single read pass
    const [r1, r2] = await Promise.all([
      cache.readDecisions({
        project: "repo-a",
        trackDir: fixtureA.trackDir,
        repoRoot: repoA,
        workspace: "core",
      }),
      cache.readDecisions({
        project: "repo-a",
        trackDir: fixtureA.trackDir,
        repoRoot: repoA,
        workspace: "core",
      }),
    ]);
    expect(r1.degraded).toBe(false);
    expect(r2.degraded).toBe(false);
    const callsAfterFirstA = callsA;
    expect(callsAfterFirstA).toBeGreaterThan(0);

    // 10 refreshes at constant revision launch ZERO second reads
    for (let i = 0; i < 10; i += 1) {
      const cached = await cache.readDecisions({
        project: "repo-a",
        trackDir: fixtureA.trackDir,
        repoRoot: repoA,
        workspace: "core",
      });
      expect(cached.degraded).toBe(false);
    }
    expect(callsA).toBe(callsAfterFirstA);

    // Verify real Track JSON derivation: pending + deferred kept, settled excluded,
    // artifact priority on d1, DECIDES -> item show link fallback on d2, chat: not-openable on d3
    const byId = new Map(r1.decisions.map((d) => [d.id, d]));
    expect(byId.has(fixtureA.settledDecisionId)).toBe(false);
    expect(byId.get(fixtureA.decisionWithArtifactId)?.dossierLink).toBe(
      join(repoA, "docs/dossiers/d1.md"),
    );
    expect(byId.get(fixtureA.decisionWithItemLinkId)?.dossierLink).toBe(
      join(repoA, "docs/specs/item1-spec.md"),
    );
    expect(byId.get(fixtureA.deferredDecisionId)?.outcome).toBe("deferred");
    expect(byId.get(fixtureA.deferredDecisionId)?.dossierLink).toBe("chat:thread-42");
    expect(byId.get(fixtureA.deferredDecisionId)?.dossierLinkClass).toBe("not-openable");

    // Read repoB and missing repoMissing: missing degrades ONLY repoMissing
    const resB = await cache.readDecisions({
      project: "repo-b",
      trackDir: fixtureB.trackDir,
      repoRoot: repoB,
      workspace: "core",
    });
    const resMissing = await cache.readDecisions({
      project: "repo-missing",
      trackDir: join(repoMissing, ".track"),
      repoRoot: repoMissing,
      workspace: "core",
    });
    expect(resB.degraded).toBe(false);
    expect(resMissing.degraded).toBe(true);
    const callsAfterFirstB = callsB;

    // Modify ONLY repoA journal -> ONLY repoA re-reads, repoB stays cached
    await runTrackFixture(
      fixtureA.trackDir,
      [
        "decision",
        "add-artifact",
        fixtureA.decisionWithArtifactId,
        "--kind",
        "mockup",
        "--view-ref",
        "https://claude.ai/artifacts/abc",
      ],
      repoA,
    );
    await cache.readDecisions({
      project: "repo-a",
      trackDir: fixtureA.trackDir,
      repoRoot: repoA,
      workspace: "core",
    });
    await cache.readDecisions({
      project: "repo-b",
      trackDir: fixtureB.trackDir,
      repoRoot: repoB,
      workspace: "core",
    });
    expect(callsA).toBeGreaterThan(callsAfterFirstA);
    expect(callsB).toBe(callsAfterFirstB);

    // Readers performed zero writes on repoB's events.jsonl
    const eventsAfterB = statSync(join(fixtureB.trackDir, "events.jsonl"));
    expect(eventsAfterB.size).toBe(eventsBeforeA.size);
  }, 20_000);

  it("degrades cleanly when the track binary is missing (ENOENT) without crashing", async () => {
    const root = makeTempDir("h2a-panel-notrack-");
    const trackDir = join(root, ".track");
    mkdirSync(trackDir, { recursive: true });
    writeFileSync(join(trackDir, "events.jsonl"), "", "utf8");

    const cache = new TrackJournalCache({
      target: { command: "/nonexistent/track-binary-missing", prefixArgs: [] },
    });
    const res = await cache.readDecisions({
      project: "p",
      trackDir,
      repoRoot: root,
    });
    expect(res.degraded).toBe(true);
    expect(res.decisions).toEqual([]);
  });

  it("resolves linked worktree .git file back to main checkout's journal of record", () => {
    const root = makeTempDir("h2a-panel-wt-");
    const mainRepo = join(root, "main-repo");
    const wtRepo = join(root, "wt-1");
    const wtGitDir = join(mainRepo, ".git", "worktrees", "wt-1");
    mkdirSync(wtGitDir, { recursive: true });
    mkdirSync(wtRepo, { recursive: true });
    writeFileSync(join(wtGitDir, "commondir"), "../..\n", "utf8");
    writeFileSync(join(wtRepo, ".git"), `gitdir: ${wtGitDir}\n`, "utf8");

    const resolved = resolveJournalOfRecord("wt-1", wtRepo);
    expect(resolved.repoRoot).toBe(mainRepo);
    expect(resolved.trackDir).toBe(join(mainRepo, ".track"));

    // Explicit rightPanel.trackDirs override wins over main checkout
    const customDir = join(root, "custom-track");
    const overridden = resolveJournalOfRecord("wt-1", wtRepo, { "wt-1": customDir });
    expect(overridden.trackDir).toBe(customDir);

    // Boundary containment: never walk above stopAboveDir or non-existent projectCwd
    mkdirSync(join(root, ".git"), { recursive: true });
    const isolatedRoot = join(root, "src");
    const bareProj = join(isolatedRoot, "bare-proj");
    mkdirSync(bareProj, { recursive: true });
    expect(resolveJournalOfRecord("bare-proj", bareProj, undefined, isolatedRoot).trackDir).toBe(
      join(bareProj, ".track"),
    );
    const missingProj = join(isolatedRoot, "missing-proj");
    expect(resolveJournalOfRecord("missing-proj", missingProj, undefined, isolatedRoot).trackDir).toBe(
      join(missingProj, ".track"),
    );
  });

  it("refreshes marker on source change without child output within <= 2 s and satisfies < 50 ms p95 budget on 50 sessions / 3 journals", async () => {
    const home = makeTempDir("h2a-panel-budget-");
    const registryPath = join(home, "registry.json");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });

    const entries: RegistryEntry[] = [];
    const nativeStates: Array<NativeTerminalSessionState & { socketPath: string }> = [];
    for (let i = 1; i <= 50; i += 1) {
      const proj = `proj-${(i % 3) + 1}`;
      const id = `h2a-s-${String(i).padStart(2, "0")}`;
      const cwd = join(home, "src", proj);
      mkdirSync(cwd, { recursive: true });
      entries.push({
        id,
        tool: "claude",
        kind: "local-native",
        cwd,
        label: `sess-${i}`,
        tmuxSession: id,
        source: "run",
        sessionClass: "human",
        lastSeenAt: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      });
      nativeStates.push(makeNativeState(id));
    }
    writeRegistry(registryPath, entries);

    const journals = [1, 2, 3].map((idx) => {
      const repoRoot = join(home, "src", `proj-${idx}`);
      const trackDir = join(repoRoot, ".track");
      mkdirSync(trackDir, { recursive: true });
      writeFileSync(join(trackDir, "events.jsonl"), `{"seq":${idx}}\n`, "utf8");
      return { project: `proj-${idx}`, trackDir, repoRoot };
    });

    const stubExec: SiblingExecFn = async () => ({
      ok: true,
      stdout: JSON.stringify([
        {
          id: "d-1",
          title: "Pending decision",
          workspace: "proj-1",
          outcome: "pending",
          openQuestionCount: 0,
          artifacts: [{ kind: "rendered-view", viewRef: "docs/d1.md" }],
        },
      ]),
      stderr: "",
    });
    const cache = new TrackJournalCache({
      target: { command: "track", prefixArgs: [] },
      exec: stubExec,
    });

    // Warm cache (first read populates cache)
    await buildLiveRightPanelSnapshot({
      currentSessionId: "h2a-s-01",
      home,
      registryPath,
      h2aRoot,
      collectNative: async () => makeInventory(nativeStates),
      trackCache: cache,
      trackSources: journals,
    });

    // Measure 30 snapshot builds at steady-state revision: p95 must be < 50 ms
    const durations: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      const t0 = performance.now();
      await buildLiveRightPanelSnapshot({
        currentSessionId: "h2a-s-01",
        home,
        registryPath,
        h2aRoot,
        collectNative: async () => makeInventory(nativeStates),
        trackCache: cache,
        trackSources: journals,
      });
      durations.push(performance.now() - t0);
    }
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.floor(durations.length * 0.95)]!;
    expect(p95).toBeLessThan(50);

    // Refresher updates marker when source changes (no child output needed) within <= 2s fake clock
    let now = 10_000;
    let blocked = false;
    const updates: boolean[] = [];
    const refresher = new RightPanelSnapshotRefresher({
      now: () => now,
      minIntervalMs: 1_000,
      initialSnapshot: {
        workspaces: [],
        decisions: [],
        attentionCount: 0,
        collapsedLit: false,
        degraded: false,
      },
      load: async (seen) =>
        buildLiveRightPanelSnapshot({
          currentSessionId: "h2a-s-01",
          home,
          registryPath,
          h2aRoot,
          nowMs: now,
          seenDecisionKeys: seen,
          collectNative: async () => makeInventory(nativeStates),
          trackSources: [],
        }),
      onUpdate: (snap) => updates.push(snap.collapsedLit),
    });

    await refresher.maybeRefresh(true);
    expect(refresher.getSnapshot().collapsedLit).toBe(false);

    // Another session turns blocked in presence store
    blocked = true;
    void blocked;
    writeFileSync(
      join(h2aRoot, "presence", "s-02.json"),
      JSON.stringify({
        sessionId: "p-2",
        instance: "inst-2",
        startedAt: new Date(now - 5_000).toISOString(),
        heartbeatAt: new Date(now).toISOString(),
        state: "live",
        workStatus: "blocked",
        launchContext: { nativePty: { session: "h2a-s-02" } },
      }),
      "utf8",
    );

    now += 1_000;
    await refresher.maybeRefresh();
    expect(refresher.getSnapshot().collapsedLit).toBe(true);
    expect(updates.at(-1)).toBe(true);
    refresher.dispose();
  });
});

describe("S2 canal des restaurables (plan 09-S2)", () => {
  let uuidSeq = 0;
  function nextUuid(): string {
    uuidSeq += 1;
    return `22222222-2222-4222-8222-2222222222${String(uuidSeq).padStart(2, "0")}`;
  }

  function deadEntry(
    home: string,
    over: Partial<RegistryEntry> & { id: string; project: string },
  ): RegistryEntry {
    const cwd = join(home, "src", over.project);
    mkdirSync(cwd, { recursive: true });
    return {
      tool: "claude",
      kind: "local-native",
      source: "run",
      sessionClass: "human",
      enrolledAt: "2026-11-20T10:00:00.000Z",
      lastSeenAt: "2026-11-20T10:00:00.000Z",
      label: over.id,
      tmuxSession: `h2a-${over.id}`,
      convId: nextUuid(),
      ...over,
      cwd,
    } as RegistryEntry;
  }

  it("should carry every dead session of the restore plan under `restorable`, with one reason each, from one host photo", async () => {
    const home = makeTempDir("h2a-panel-s2-");
    const registryPath = join(home, "registry.json");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });

    let collectCalls = 0;
    const nativeStates = [makeNativeState("h2a-live-one"), makeNativeState("h2a-live-two")];
    const collectNative = async () => {
      collectCalls += 1;
      return makeInventory(nativeStates);
    };

    const scanned: Array<{
      project: string;
      mtimeMs: number;
      tool: "claude";
      sid: string;
      cwd: string;
      origin: "scan";
      restoreClass: "unclassified";
    }> = [
      {
        project: "scanproj",
        mtimeMs: 1_700_000_000_000,
        tool: "claude",
        sid: "scan-sid-1",
        cwd: join(home, "src", "scanproj"),
        origin: "scan",
        restoreClass: "unclassified",
      },
      {
        project: "scanproj",
        mtimeMs: 1_700_000_001_000,
        tool: "claude",
        sid: "scan-sid-2",
        cwd: join(home, "src", "scanproj"),
        origin: "scan",
        restoreClass: "unclassified",
      },
    ];
    let scanCalls = 0;

    const entries: RegistryEntry[] = [
      // The one live session: a live line, never a restorable row.
      deadEntry(home, {
        id: "live-one",
        project: "h2a",
        tmuxSession: "h2a-live-one",
        lastSeenAt: "2026-11-20T10:09:00.000Z",
      }),
      // A second live session beyond the explicit cap: still a live line,
      // never a `launch-cap` row.
      deadEntry(home, {
        id: "live-two",
        project: "h2a",
        tmuxSession: "h2a-live-two",
        lastSeenAt: "2026-11-20T10:05:30.000Z",
      }),
      // Selected dead claude session: launched, with tokens.
      deadEntry(home, {
        id: "dead-claude",
        project: "h2a",
        lastSeenAt: "2026-11-20T10:08:00.000Z",
      }),
      // Beyond the explicit cap: same motif, gesture offered.
      deadEntry(home, {
        id: "dead-claude-2",
        project: "h2a",
        lastSeenAt: "2026-11-20T10:07:00.000Z",
      }),
      // No resolved conversation: motif, never a gesture.
      deadEntry(home, {
        id: "dead-unresolved",
        project: "h2a",
        convId: undefined,
        lastSeenAt: "2026-11-20T10:06:00.000Z",
      }),
      // One identity on two hosts: motif, never a gesture.
      deadEntry(home, {
        id: "ambig-native",
        project: "ambig",
        kind: "local-native",
        label: "ambig",
        tmuxSession: "h2a-ambig",
        lastSeenAt: "2026-11-20T10:05:00.000Z",
      }),
      deadEntry(home, {
        id: "ambig-tmux",
        project: "ambig",
        kind: "local-tmux",
        label: "ambig",
        tmuxSession: "h2a-ambig",
        lastSeenAt: "2026-11-20T10:05:00.000Z",
      }),
      // tmux view unknown: no relaunch of the tmux session by the station.
      deadEntry(home, {
        id: "unknown-one",
        project: "site",
        kind: "local-tmux",
        tmuxSession: "h2a-unknown",
        lastSeenAt: "2026-11-20T10:04:00.000Z",
      }),
      // Selected dead session in the shared pool: takes the second
      // shared slot, so dead-shared-b falls beyond the cap below. (It
      // used to model an unverified-argv motif via tool "gemini", but a
      // tool outside the closed RegistryTool set is unreadable at the
      // registry reader and never reaches the plan; that motif is
      // pinned at the row-builder level further down.)
      deadEntry(home, {
        id: "dead-shared-a",
        project: "shared-a",
        lastSeenAt: "2026-11-20T10:03:00.000Z",
      }),
      // Beyond the shared pool: same motif, gesture offered.
      deadEntry(home, {
        id: "dead-shared-b",
        project: "shared-b",
        lastSeenAt: "2026-11-20T10:02:00.000Z",
      }),
      // Not human sessions of the layout: never listed.
      {
        ...deadEntry(home, { id: "delegated-one", project: "h2a" }),
        role: "job",
        delegationOrigin: "mcp:h2a_run",
        delegatorInstance: "inst-1",
      },
      {
        ...deadEntry(home, { id: "remote-one", project: "rem" }),
        kind: "remote",
      } as RegistryEntry,
    ];
    writeRegistry(registryPath, entries);

    const config: RemoteCliConfig = {
      layout: {
        maxAgeHours: 48,
        maxPerWindow: 2,
        sharedWindows: 1,
        multiSession: { scanproj: 1 },
        multiSessionDefault: 0,
        // NB-10: a config group with neither a live line nor a restorable
        // row never becomes a tab.
        groups: [{ title: "core", projects: ["h2a"] }, { title: "empty", projects: ["nope"] }],
      },
    };

    const scanCache = new TranscriptScanCache();
    const baseOpts = {
      currentSessionId: "h2a-live-one",
      home,
      // Hermetic seams: never the shared env.H2A_ROOT store or the real
      // host process table (see the closed-portfolio case below).
      env: {},
      unmanagedProbe: {
        listProcesses: () => [],
        readUid: () => undefined,
        readCwd: () => undefined,
      },
      config,
      registryPath,
      h2aRoot,
      collectNative,
      listTmux: async () => ({ known: false as const, reason: "no tmux in station" }),
      trackSources: [],
      scanCache,
      scanReader: () => {
        scanCalls += 1;
        return [...scanned];
      },
    };
    const snap = await buildLiveRightPanelSnapshot({ ...baseOpts, nowMs: 1_000 });
    // One photo and one plan per snapshot: one inventory read per refresh,
    // while the transcript scan stays cached at the same clock.
    await buildLiveRightPanelSnapshot({ ...baseOpts, nowMs: 1_000 });
    await buildLiveRightPanelSnapshot({ ...baseOpts, nowMs: 1_000 });
    expect(collectCalls).toBe(3);
    expect(scanCalls).toBe(1);

    const byTitle = new Map(snap.workspaces.map((w) => [w.title, w]));
    // ARCH.md §1 L1.3: every configured local portfolio stays reachable even
    // when empty, in config order, with synthetic `other` last.
    expect(snap.workspaces.map((w) => w.title)).toEqual(["core", "empty", "other"]);
    expect(byTitle.get("empty")!.isConfiguredGroup).toBe(true);
    expect(byTitle.get("other")!.isConfiguredGroup).toBe(false);
    // The live sessions stay live lines.
    expect(byTitle.get("core")!.sessions.map((s) => s.id)).toEqual(["h2a-live-one", "h2a-live-two"]);

    const coreRestorable = byTitle.get("core")!.restorable ?? [];
    const row = (key: string) => coreRestorable.find((r) => r.key === key)!;
    expect(row("registry:dead-claude")).toMatchObject({
      label: "dead-claude",
      reason: "launch",
      state: "queued",
    });
    expect(row("registry:dead-claude").relaunch).toEqual({
      args: [
        "run",
        "claude",
        join(home, "src", "h2a"),
        "--resume",
        entries.find((e) => e.id === "dead-claude")!.convId!,
        "--name",
        "dead-claude",
        "--no-attach",
      ],
      env: ["H2A_SESSION_HOST=native"],
      cwd: join(home, "src", "h2a"),
      name: "h2a-dead-claude",
    });
    // Beyond the explicit cap: same motif, gesture kept outside the file.
    expect(row("registry:dead-claude-2")).toMatchObject({
      reason: "launch-cap",
      state: "deferred",
    });
    expect(row("registry:dead-claude-2").relaunch).toBeDefined();
    expect(row("registry:dead-unresolved")).toMatchObject({
      reason: "unresolved-conversation",
      state: "ended",
    });
    expect(row("registry:dead-unresolved").relaunch).toBeUndefined();

    const other = byTitle.get("other")!.restorable ?? [];
    const otherRow = (key: string) => other.find((r) => r.key === key)!;
    // Identity on two hosts: one row per classification, same motif, no
    // gesture. The project is ungrouped, so both rows sit under `other`.
    const ambigRows = other.filter((r) => r.reason === "dual-host");
    expect(ambigRows).toHaveLength(2);
    for (const ambig of ambigRows) {
      expect(ambig.relaunch).toBeUndefined();
      expect(ambig.state).toBe("ended");
    }

    expect(otherRow("registry:dead-shared-b")).toMatchObject({
      reason: "launch-cap",
      state: "deferred",
    });
    expect(otherRow("registry:dead-shared-b").relaunch).toBeDefined();
    // Transcript scans are unclassified by construction: both rows carry the
    // raw plan code. (`per-project-scan-cap` is mapped the same way when the
    // plan emits it; the scan never reaches the grouping caps.)
    for (const key of ["scan:scanproj:scan-sid-1", "scan:scanproj:scan-sid-2"]) {
      expect(otherRow(key).reason).toBe("unclassified-scan");
      expect(otherRow(key).state).toBe("ended");
      expect(otherRow(key).relaunch).toBeUndefined();
    }

    // The tmux session under an unknown view is listed, never relaunched;
    // the selected shared-pool session carries its launch gesture.
    expect(otherRow("registry:unknown-one")).toMatchObject({
      reason: "unknown-view",
      state: "ended",
    });
    expect(otherRow("registry:unknown-one").relaunch).toBeUndefined();
    expect(otherRow("registry:dead-shared-a")).toMatchObject({
      reason: "launch",
      state: "queued",
    });
    expect(otherRow("registry:dead-shared-a").relaunch).toBeDefined();

    const allKeys = snap.workspaces.flatMap((w) => [
      ...w.sessions.map((s) => s.id),
      ...(w.restorable ?? []).map((r) => r.key),
    ]);
    // B-8: a live session is never listed as restorable — neither the
    // selected native `attach` under an unknown tmux view nor a live line
    // beyond the cap.
    expect(allKeys).not.toContain("registry:live-one");
    expect(allKeys).not.toContain("registry:live-two");
    // Neither the delegated row nor the remote row is ever listed.
    expect(allKeys).not.toContain("registry:delegated-one");
    expect(allKeys).not.toContain("registry:remote-one");
  });

  it("lists a selected session whose tool has no verified resume argv with its motif and no gesture", () => {
    // No current registry or scan input can produce this classification:
    // every enrollable RegistryTool has a verified argv, tools outside
    // the closed set are unreadable at the registry reader, and scan
    // sessions are refused as unclassified. The row table must still
    // fail closed for a future tool, so pin it directly at the builder.
    const home = makeTempDir("h2a-panel-unverified-");
    const cwd = join(home, "src", "h2a");
    mkdirSync(cwd, { recursive: true });
    const sid = "44444444-4444-4444-8444-444444444444";
    const session: DiscoveredSession = {
      project: "h2a",
      mtimeMs: 1_700_000_000_000,
      tool: "claude",
      sid,
      cwd,
      origin: "registry",
      label: "future-tool",
      hostKind: "local-native",
      registryId: "future-tool",
      managedName: "h2a-future-tool",
      restoreClass: "human",
    };
    (session as { tool: string }).tool = "gemini";
    const tab: LayoutTab = {
      cwd,
      label: "future-tool",
      tool: "gemini",
      sid,
      origin: "registry",
      hostKind: "local-native",
      managedName: "h2a-future-tool",
    };
    const plan: RestorePlanResult = {
      ok: true,
      windows: [{ title: "core", tabs: [tab] }],
      total: 1,
      dropped: 0,
      classifications: [{
        outcome: "selected",
        key: "registry:future-tool",
        label: "future-tool",
        project: "h2a",
        windowTitle: "core",
        tab,
        session,
      }],
      reconciledConvIdUpdates: new Map(),
      unresolvedSkipEntries: [],
      ambiguousDualHostNames: [],
      remoteBackedLabels: [],
      remoteBackedCount: 0,
      registryConflicts: [],
    };
    const hostView: HostViewSnapshot = {
      tmux: { known: true, sessions: [] },
      native: { known: true, complete: true, sessions: [] },
    };
    const layoutCfg = resolvePanelLayout({
      layout: { maxPerWindow: 12, sharedWindows: 1, groups: [{ title: "core", projects: ["h2a"] }] },
    });
    const rows = [...stationRestorableFromPlanForTest({ layoutCfg, plan, hostView }).values()].flat();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key: "registry:future-tool",
      reason: "resume-argv-unverified",
      state: "ended",
    });
    expect(rows[0]!.relaunch).toBeUndefined();
  });

  it("should throttle the transcript scan to one read per 60 s of injected clock", async () => {
    const home = makeTempDir("h2a-panel-scan-");
    const registryPath = join(home, "registry.json");
    writeRegistry(registryPath, []);
    const config: RemoteCliConfig = {
      layout: { maxPerWindow: 1, sharedWindows: 1, groups: [] },
    };
    let scanCalls = 0;
    const scanCache = new TranscriptScanCache();
    const opts = {
      currentSessionId: "",
      home,
      config,
      registryPath,
      collectNative: async () => makeInventory([]),
      trackSources: [] as never[],
      scanCache,
      scanReader: () => {
        scanCalls += 1;
        return [];
      },
    };
    await buildLiveRightPanelSnapshot({ ...opts, nowMs: 1_000 });
    await buildLiveRightPanelSnapshot({ ...opts, nowMs: 60_999 });
    expect(scanCalls).toBe(1);
    await buildLiveRightPanelSnapshot({ ...opts, nowMs: 61_000 });
    expect(scanCalls).toBe(2);
  });

  it("keeps closed portfolios (open: false) with accurate sessionCount and non-launching restorable rows", async () => {
    const home = makeTempDir("h2a-panel-closed-portfolio-");
    const registryPath = join(home, "registry.json");
    const entries: RegistryEntry[] = [
      {
        id: "open-1",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "proj-open"),
        tmuxSession: "h2a-open-1",
        label: "open-1",
        convId: "11111111-1111-4111-8111-111111111101",
        enrolledAt: "2026-11-28T10:00:00.000Z",
        lastSeenAt: "2026-11-28T10:00:00.000Z",
        source: "run",
        sessionClass: "human",
      },
      {
        id: "closed-dead-1",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "a12-abcdefgh"),
        tmuxSession: "h2a-closed-dead-1",
        label: "ab-1",
        convId: "11111111-1111-4111-8111-111111111102",
        enrolledAt: "2026-11-28T10:00:00.000Z",
        lastSeenAt: "2026-11-28T10:00:00.000Z",
        source: "run",
        sessionClass: "human",
      },
      {
        id: "closed-dead-2",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "client-ops"),
        tmuxSession: "h2a-closed-dead-2",
        label: "ab-2",
        convId: "11111111-1111-4111-8111-111111111103",
        enrolledAt: "2026-11-28T09:59:00.000Z",
        lastSeenAt: "2026-11-28T09:59:00.000Z",
        source: "run",
        sessionClass: "human",
      },
    ];
    writeRegistry(registryPath, entries);

    const config: RemoteCliConfig = {
      layout: {
        maxAgeHours: 48,
        maxPerWindow: 12,
        sharedWindows: 1,
        multiSession: {},
        multiSessionDefault: 2,
        groups: [
          { title: "portfolio 1", projects: ["proj-open"], open: true },
          { title: "portfolio 4", projects: ["a12-abcdefgh", "client-ops"], open: false },
          { title: "portfolio 5", projects: ["empty-closed"], open: false },
        ],
      },
    };
    const scanCache = new TranscriptScanCache();
    const snap = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home,
      // Hermetic seams: without them the snapshot reads the shared
      // `env.H2A_ROOT` store and scans the REAL host process table, so any
      // foreign agent CLI on the machine (a parallel functional test's fake
      // CLI in CI) leaks in as an unmanaged live session under `other`.
      env: {},
      h2aRoot: join(home, ".h2a"),
      unmanagedProbe: {
        listProcesses: () => [],
        readUid: () => undefined,
        readCwd: () => undefined,
      },
      config,
      registryPath,
      collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache,
      scanReader: () => [],
      nowMs: 1_000,
    });
    const byTitle = new Map(snap.workspaces.map((w) => [w.title, w]));
    expect(snap.workspaces.map((w) => w.title)).toEqual(["portfolio 1", "portfolio 4", "portfolio 5"]);
    expect(byTitle.get("portfolio 1")?.open).toBe(true);
    expect(byTitle.get("portfolio 1")?.restorable?.[0]?.reason).toBe("launch");
    expect(byTitle.get("portfolio 4")?.open).toBe(false);
    expect(byTitle.get("portfolio 4")?.sessionCount).toBe(2);
    expect(byTitle.get("portfolio 4")?.restorable?.every((r) => r.reason === "portfolio-closed" && r.relaunch === undefined)).toBe(true);
    expect(byTitle.get("portfolio 5")?.open).toBe(false);
    expect(byTitle.get("portfolio 5")?.sessionCount).toBe(0);
  });

  it("projects parent-linked sub-agents and registered h2a subagents under their conductor without promoting them to top-level sessions (L2)", async () => {
    const home = makeTempDir("h2a-panel-subagents-");
    const h2aRoot = join(home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });
    const registryPath = join(home, "registry.json");
    const nowIso = new Date().toISOString();

    writeFileSync(
      join(h2aRoot, "presence", "sess-cond.json"),
      JSON.stringify({
        sessionId: "sess-cond",
        instance: "claude:swarm:01",
        host: "claude",
        pid: process.pid,
        name: "swarm",
        startedAt: nowIso,
        heartbeatAt: nowIso,
        state: "live",
        launchContext: {
          cwd: join(home, "src", "swarm"),
          command: "h2a mcp-serve",
          nativePty: { session: "h2a-swarm" },
        },
      }),
    );
    writeFileSync(
      join(h2aRoot, "registry", "subagents.jsonl"),
      [
        JSON.stringify({
          id: "claude:swarm:01~Planner",
          parentInstance: "claude:swarm:01",
          name: "Planner",
          createdAt: nowIso,
        }),
        JSON.stringify({
          id: "claude:swarm:01~Revoked",
          parentInstance: "claude:swarm:01",
          name: "Revoked",
          createdAt: nowIso,
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(h2aRoot, "registry", "subagent-audit.jsonl"),
      JSON.stringify({
        subagent: "claude:swarm:01~Revoked",
        type: "revoked",
        at: nowIso,
      }) + "\n",
    );

    const entries: RegistryEntry[] = [
      {
        id: "h2a-swarm",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-swarm",
        label: "swarm",
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      {
        id: "sub-job-1",
        tool: "codex",
        kind: "local-native",
        cwd: join(home, "src", "swarm"),
        tmuxSession: "h2a-sub-job-1",
        label: "builder-sub",
        role: "job",
        jobState: "running",
        sessionClass: "background",
        delegationOrigin: "cli:h2a-delegate",
        parent: "claude:swarm:01",
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
      },
    ];
    writeRegistry(registryPath, entries);

    const config: RemoteCliConfig = {
      layout: {
        maxAgeHours: 48,
        maxPerWindow: 12,
        sharedWindows: 1,
        multiSession: {},
        multiSessionDefault: 3,
        groups: [{ title: "portfolio 1", projects: ["swarm"] }],
      },
    };
    const snap = await buildLiveRightPanelSnapshot({
      currentSessionId: "h2a-swarm",
      home,
      h2aRoot,
      config,
      registryPath,
      collectNative: async () =>
        makeInventory([
          makeNativeState("h2a-swarm"),
          makeNativeState("h2a-sub-job-1"),
        ]),
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache: new TranscriptScanCache(),
      scanReader: () => [],
      nowMs: 1_000,
    });

    const sessions = snap.workspaces[0]!.sessions;
    expect(sessions.map((s) => s.id)).toEqual(["h2a-swarm"]);
    expect(sessions[0]!.delegatedChildren).toEqual([
      {
        id: "sub-job-1",
        label: "builder-sub",
        role: "builder",
        tool: "codex",
        state: "running",
        origin: "cli:h2a-delegate",
        sessionId: "h2a-sub-job-1",
        nativeBinding: {
          sessionId: "h2a-sub-job-1",
          socketPath: "/fake/host-1.sock",
          generation: "gen-1",
          incarnation: "inc-1",
          pid: process.pid,
        },
      },
      {
        id: "claude:swarm:01~Planner",
        label: "Planner",
        tool: "claude",
        state: "registered",
        origin: "h2a-subagent",
      },
    ]);
    expect(snap.workspaces[0]!.restorable ?? []).toEqual([]);
  });

  it("projects stopped-by-owner without relaunch tokens and hydrates progressive portfolios lazily (L3)", async () => {
    const home = makeTempDir("h2a-panel-l3-");
    const registryPath = join(home, "registry.json");
    const nowIso = new Date().toISOString();
    const entries: RegistryEntry[] = [
      {
        id: "h2a-a1",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "alpha"),
        tmuxSession: "h2a-a1",
        label: "a1",
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
      },
      {
        id: "h2a-b-stopped",
        tool: "claude",
        kind: "local-native",
        cwd: join(home, "src", "beta"),
        tmuxSession: "h2a-b-stopped",
        label: "b-stopped",
        convId: "11111111-1111-4111-8111-000000000099",
        enrolledAt: nowIso,
        lastSeenAt: nowIso,
        source: "run",
        sessionClass: "human",
        restorePolicy: "manual",
        restorePolicyUpdatedAt: nowIso,
      },
    ];
    writeRegistry(registryPath, entries);

    const config: RemoteCliConfig = {
      layout: {
        maxAgeHours: 48,
        maxPerWindow: 12,
        sharedWindows: 1,
        multiSession: {},
        multiSessionDefault: 3,
        groups: [
          { title: "portfolio 1", projects: ["alpha"], open: true },
          { title: "portfolio 2", projects: ["beta"], open: true },
          { title: "portfolio 3", projects: ["gamma"], open: false },
        ],
      },
    };

    const hydrated: Array<{ title: string; loaded?: boolean; rows: number }[]> = [];
    let settleAll!: () => void;
    const doneAll = new Promise<void>((resolve) => {
      settleAll = resolve;
    });

    const initial = await buildLiveRightPanelSnapshot({
      currentSessionId: "h2a-a1",
      home,
      config,
      registryPath,
      collectNative: async () => makeInventory([makeNativeState("h2a-a1")]),
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache: new TranscriptScanCache(),
      progressivePortfolios: {
        initialTab: "portfolio 1",
        scanReaderAsync: async () => [],
        onPortfolioHydrated: (partial) => {
          hydrated.push(
            partial.workspaces.map((w) => ({
              title: w.title,
              ...(w.loaded !== undefined ? { loaded: w.loaded } : {}),
              rows: (w.restorable ?? []).length,
            })),
          );
          if (partial.workspaces.every((w) => w.loaded !== false)) settleAll();
        },
      },
      nowMs: 1_000,
    });

    expect(initial.workspaces.find((w) => w.title === "portfolio 1")?.loaded).toBe(true);
    expect(initial.workspaces.find((w) => w.title === "portfolio 2")?.loaded).toBe(false);
    expect(initial.workspaces.find((w) => w.title === "portfolio 3")?.open).toBe(false);
    expect(initial.workspaces.find((w) => w.title === "portfolio 3")?.loaded).toBe(true);

    await doneAll;
    const last = hydrated.at(-1)!;
    expect(last.every((w) => w.loaded === true)).toBe(true);

    const fullSnap = await buildLiveRightPanelSnapshot({
      currentSessionId: "h2a-a1",
      home,
      config,
      registryPath,
      collectNative: async () => makeInventory([makeNativeState("h2a-a1")]),
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache: new TranscriptScanCache(),
      scanReader: () => [],
      nowMs: 1_000,
    });
    const p2 = fullSnap.workspaces.find((w) => w.title === "portfolio 2");
    expect(p2?.restorable).toEqual([
      {
        key: "registry:h2a-b-stopped",
        label: "b-stopped",
        project: "beta",
        reason: "stopped-by-owner",
        state: "ended",
      },
    ]);
  });
});

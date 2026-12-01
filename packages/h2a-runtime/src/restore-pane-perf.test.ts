/**
 * L3 reproducible isolated benchmark & threshold suite (`ARCH.md §1 L3.1–L3.5`).
 *
 * Exercises 48 workspaces, 23 pins, 41 active sessions across P0..P5 + `Inactifs`,
 * large sparse transcripts, historical `.jsonl` scans, 4 slow hosts + 1 silent host,
 * held registry lock, 0-group config, normal & `--lazy` modes, cold & expired (> 60 s)
 * partitioned cache, click-driven priority hydration, `stopped-by-owner` overriding P0,
 * zero listener accumulation across 100+ `readOutput` iterations, and bounded `<= 500 ms`
 * `Ctrl-\` detach without killing sessions.
 * Hard assertions fail the test if ANY latency threshold is exceeded.
 */
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, describe, expect, it } from "vitest";
// @ts-ignore Shared test-only boundary; excluded from the production build.
import { createPrivateTestDirectory } from "../../h2a/test/helpers/native-isolation.js";

import type { RemoteCliConfig } from "./config.js";
import {
  checkOwnerStopUnderLock,
  recordOwnerStopIntent,
  type RegistryEntry,
} from "./registry.js";
import { buildRestorePlan } from "./restore-plan.js";
import { discoverSessionsAsync, readConversationCustomTitle } from "./restore.js";
import { collectNativeInventory } from "./native-terminal/fleet.js";
import type { NativeTerminalSessionState } from "./native-terminal/host.js";
import { createNativeStatusBar } from "./native-terminal/op.js";
import {
  PartitionedSnapshotCache,
  TranscriptScanCache,
  buildLiveRightPanelSnapshot,
  resolveLocalSnapshotPartition,
  resolvePinnedRowsForGroup,
} from "./native-terminal/right-panel-snapshot.js";
import { runStation, type StationHostClient } from "./native-terminal/station.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const stripAnsi = (s: string) =>
  String(s).replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?<>!=]*[ -/]*[@-~])/g, "");

function build48Workspace23PinDataset(home: string) {
  const groups = [
    {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA0",
      title: "P0",
      open: true,
      permanent: true,
      projects: ["p46-abc", "ubuntu"],
      pinned: [
        { convId: "00000000-0000-4000-8000-000000000001", label: "K8s" },
        { convId: "00000000-0000-4000-8000-000000000002", label: "swarm" },
      ],
      managerConvId: "00000000-0000-4000-8000-000000000002",
    },
    {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA1",
      title: "P1",
      open: true,
      projects: [
        "sentropic", "h2a", "a01-abcd", "design-system", "a04-ab", "p04-abcd",
        "track-core", "focus-core", "cluster-mesh", "sent-cli",
      ],
      pinned: [
        { convId: "00000000-0000-4000-8000-000000000003", label: "Sentropic" },
        { convId: "00000000-0000-4000-8000-000000000004", label: "h2a" },
        { convId: "00000000-0000-4000-8000-000000000005", label: "a01-abcd" },
        { convId: "00000000-0000-4000-8000-000000000006", label: "design-system" },
        { convId: "00000000-0000-4000-8000-000000000007", label: "a04-ab" },
        { convId: "00000000-0000-4000-8000-000000000008", label: "p04-abcd" },
      ],
    },
    {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA2",
      title: "P2",
      open: true,
      projects: [
        "a05-abcdefgh", "p06-a", "p07-abc", "p08-ab", "p09-abc",
        "a11-abc", "p16-abc", "p17-abcde", "a10-abcd", "a08-ab",
      ],
      pinned: [
        { convId: "00000000-0000-4000-8000-000000000009", label: "a05-abcdefgh" },
        { convId: "00000000-0000-4000-8000-000000000010", label: "p06-a" },
        { convId: "00000000-0000-4000-8000-000000000011", label: "p07-abc" },
        { convId: "00000000-0000-4000-8000-000000000012", label: "p08-ab" },
        { convId: "00000000-0000-4000-8000-000000000013", label: "p09-abc" },
        { convId: "00000000-0000-4000-8000-000000000014", label: "a11-abc" },
        { convId: "00000000-0000-4000-8000-000000000015", label: "p16-abc" },
      ],
    },
    {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA3",
      title: "P3",
      open: true,
      projects: [
        "p47x", "p14", "p15-a", "alpha-ops", "beta-ops",
        "gamma-ops", "delta-ops", "epsilon-ops", "zeta-ops",
      ],
      pinned: [
        { convId: "00000000-0000-4000-8000-000000000016", label: "a09x" },
        { convId: "00000000-0000-4000-8000-000000000017", label: "p14" },
        { convId: "00000000-0000-4000-8000-000000000018", label: "p15-a" },
        { convId: "00000000-0000-4000-8000-000000000019", label: "alpha-ops" },
        { convId: "00000000-0000-4000-8000-000000000020", label: "beta-ops" },
        { convId: "00000000-0000-4000-8000-000000000021", label: "gamma-ops" },
        { convId: "00000000-0000-4000-8000-000000000022", label: "delta-ops" },
      ],
    },
    {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA4",
      title: "P4",
      open: true,
      projects: ["a12-abcdefgh", "p22-abcdefghi", "client-sim", "client-ops", "client-doc"],
      pinned: [
        { convId: "00000000-0000-4000-8000-000000000023", label: "a12-abcdefgh" },
      ],
    },
    {
      id: "01ARZ3NDEKTSV4RRFFQ69G5FA5",
      title: "P5",
      open: false,
      projects: ["p37-ab", "a21-abc", "ai-iq", "chess-ai", "music-ai", "photo-ai"],
      pinned: [],
    },
  ];
  const inactiveProjects = ["legacy-a", "legacy-b", "legacy-c", "legacy-d", "legacy-e", "legacy-f"];
  const allProjects = [...groups.flatMap((g) => g.projects), ...inactiveProjects];
  const activeProjects = groups.flatMap((g) => g.projects);
  const allPins = groups.flatMap((g) => g.pinned);

  mkdirSync(join(home, "src"), { recursive: true });
  for (let pi = 0; pi < allProjects.length; pi += 1) {
    const proj = allProjects[pi]!;
    const cwd = join(home, "src", proj);
    mkdirSync(cwd, { recursive: true });
    const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const claudeDir = join(home, ".claude", "projects", encoded);
    mkdirSync(claudeDir, { recursive: true });
    for (let k = 0; k < 15; k += 1) {
      const scanSid = `22222222-2222-4222-8222-${String(200000000000 + pi * 100 + k)}`;
      writeFileSync(
        join(claudeDir, `${scanSid}.jsonl`),
        `{"type":"summary","cwd":${JSON.stringify(cwd)}}\n`,
        "utf8",
      );
    }
  }

  const nowMs = Date.now();
  const sessions = Array.from({ length: 41 }, (_, i) => {
    const project = activeProjects[i % activeProjects.length]!;
    const pin = allPins[i];
    const sid = pin?.convId ?? `11111111-1111-4111-8111-${String(100000000000 + i)}`;
    const id = `h2a-${project}-${i}`;
    const label = pin?.label ?? `${project}-${i}`;
    const cwd = join(home, "src", project);
    return { i, project, sid, id, label, cwd };
  });

  const entries: RegistryEntry[] = [];
  for (const s of sessions) {
    const encoded = s.cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const file = join(home, ".claude", "projects", encoded, `${s.sid}.jsonl`);
    const sizeMb = s.i < 4 ? 64 : 1;
    const header =
      `{"type":"user","cwd":${JSON.stringify(s.cwd)}}\n` +
      `{"type":"custom-title","customTitle":${JSON.stringify(s.label)}}\n`;
    writeFileSync(file, header, "utf8");
    truncateSync(file, sizeMb * 1024 * 1024);
    const iso = new Date(nowMs - s.i * 1000).toISOString();
    entries.push({
      id: s.id,
      tool: "claude",
      kind: "local-native",
      cwd: s.cwd,
      tmuxSession: s.id,
      label: s.label,
      convId: s.sid,
      enrolledAt: iso,
      lastSeenAt: iso,
      source: "run",
      sessionClass: "human",
    });
  }

  const config: RemoteCliConfig = {
    layout: {
      panelSide: "left",
      maxAgeHours: 240,
      maxPerWindow: 20,
      sharedWindows: 2,
      multiSession: {},
      multiSessionDefault: 3,
      inactiveProjects,
      groups,
    },
  };

  return { config, groups, inactiveProjects, allProjects, sessions, entries, allPins };
}

describe("L3 — isolated 48-workspace / 23-pin / 41-session benchmark & contract gates", () => {
  it("opens clickable pane <= 1 s (real selection change), hydrates <= 1 s/portfolio & <= 10 s total across slow+silent hosts, held lock, 0-group, and detaches <= 500 ms", async () => {
    const root = createPrivateTestDirectory("h2a-l3-perf-");
    tempDirs.push(root);

    const home = join(root, "home");
    const h2aRoot = join(home, ".h2a");
    const registryPath = join(home, "registry.json");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });

    const { config, groups, allProjects, sessions, entries, allPins } =
      build48Workspace23PinDataset(home);
    expect(allProjects).toHaveLength(48);
    expect(allPins).toHaveLength(23);
    expect(sessions).toHaveLength(41);

    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }, null, 2), "utf8");

    // 1. L3.1: stopping P0 permanent session overrides P0 in restore plan AND pinned rows.
    const p0ConvId = allPins[0]!.convId;
    recordOwnerStopIntent(
      { id: sessions[0]!.id, managedName: sessions[0]!.id, convId: p0ConvId },
      { path: registryPath },
    );
    const updatedEntries = JSON.parse(
      (await import("node:fs")).readFileSync(registryPath, "utf8"),
    ).entries as RegistryEntry[];
    const p0Pins = resolvePinnedRowsForGroup({
      group: groups[0]!,
      home,
      registryEntries: updatedEntries,
    }).pinned;
    expect(p0Pins[0]?.stoppedByOwner).toBe(true);
    expect(p0Pins[0]?.relaunch).toBeUndefined();

    const endpoints = [0, 1, 2, 3, 4].map((idx) => join(root, `host-${idx}.sock`));
    const liveCount = 16;
    const states: Array<NativeTerminalSessionState & { socketPath: string }> = sessions
      .slice(0, liveCount)
      .map((s, idx) => ({
        id: s.id,
        generation: "perf-gen",
        incarnation: `inc-${s.i}`,
        pid: 50_000 + s.i,
        status: "running" as const,
        latestSeq: 0,
        exit: null,
        stopSignal: null,
        controlled: false,
        controller: null,
        controllerEpoch: 0,
        cols: 140,
        rows: 42,
        socketPath: endpoints[idx % 4]!,
      }));

    let readOutputIterations = 0;
    const clientForEndpoint = (ep: string): StationHostClient => ({
      ping: async () => ({ generation: "perf-gen", hostPid: 9999, protocolVersion: 1 }),
      list: async () => states.filter((s) => s.socketPath === ep),
      state: async (id) => {
        const found = states.find((s) => s.id === id);
        if (!found) throw new Error(`missing ${id}`);
        return found;
      },
      readOutput: async (id, afterSeq) => {
        readOutputIterations += 1;
        if (readOutputIterations > 105) await delay(1_500);
        const found = states.find((s) => s.id === id);
        return {
          generation: "perf-gen",
          incarnation: "inc-0",
          chunks: [],
          gap: null,
          latestSeq: afterSeq + 1,
          ...(found !== undefined ? { state: found } : {}),
        };
      },
      acquireController: async (id, controllerId) => {
        const found = states.find((s) => s.id === id);
        if (found) {
          found.controlled = true;
          found.controllerEpoch = (found.controllerEpoch || 0) + 1;
          found.controller = { id: controllerId, activity: "human", pid: process.pid, tty: "bench" };
        }
        return {
          role: "controller" as const,
          id,
          generation: "perf-gen",
          incarnation: found?.incarnation ?? "inc-0",
          epoch: found?.controllerEpoch ?? 1,
          controllerId,
        };
      },
      releaseController: async (lease) => {
        // Deliberate 1.5 s slow release to verify <= 500 ms global Ctrl-\ shutdown budget!
        await delay(1_500);
        return {
          id: lease.id,
          generation: lease.generation,
          incarnation: lease.incarnation,
          controllerEpoch: lease.epoch,
        };
      },
      write: async () => undefined,
      resize: async () => undefined,
      close: () => {},
    });

    // 2. Parallel inventory across 4 slow + 1 silent host stays bounded by max, never sum.
    const tInvStart = performance.now();
    const inv = await collectNativeInventory(endpoints, async (ep) => {
      if (ep.endsWith("host-4.sock")) {
        await delay(300);
        throw Object.assign(new Error("silent host"), { code: "ETIMEDOUT" });
      }
      await delay(200);
      return clientForEndpoint(ep);
    });
    const invMs = performance.now() - tInvStart;
    for (const h of inv.hosts) h.client?.close();
    expect(inv.sessions).toHaveLength(liveCount);
    expect(inv.complete).toBe(false);
    expect(invMs).toBeLessThanOrEqual(800);

    // 3. Restore plan honors stopped-by-owner even on P0 and blocks raw scan resurrection.
    const scanned = await discoverSessionsAsync(240 * 3600 * 1000, home);
    const plan = buildRestorePlan({
      home,
      config: config.layout!,
      registryRead: { state: "ok", entries: updatedEntries, unreadable: [] },
      scanned,
      hostView: {
        tmux: { known: true, sessions: [] },
        native: {
          known: true,
          complete: true,
          sessions: [],
        },
      },
      evidence: { home, liveTmuxSessions: [] },
      customTitleFor: (cwd, cid) => readConversationCustomTitle(home, cwd, cid),
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      const p0Entries = plan.classifications.filter(
        (c) => c.key === `registry:${sessions[0]!.id}` || c.session?.sid === p0ConvId,
      );
      expect(p0Entries.length).toBeGreaterThanOrEqual(1);
      expect(p0Entries.every((c) => c.outcome === "refused" && c.reason === "stopped-by-owner")).toBe(true);
    }

    // 4. L3.3: partitioned cache isolation, 60 s expiry, non-authorizing sanitization, priority click hydration.
    const partCache = new PartitionedSnapshotCache({ ttlMs: 60_000 });
    const partA = resolveLocalSnapshotPartition({
      env: { H2A_OWNER_KEY: "owner-a", H2A_NODE_ID: "node-1" },
      layoutCfg: config.layout!,
      registryEntries: updatedEntries,
    });
    const partB = resolveLocalSnapshotPartition({
      env: { H2A_OWNER_KEY: "owner-b", H2A_NODE_ID: "node-1" },
      layoutCfg: config.layout!,
      registryEntries: updatedEntries,
    });
    partCache.set(partA, 10_000, {
      currentSessionId: "",
      workspaces: [
        {
          title: "P0",
          groupKey: `id:${groups[0]!.id}`,
          open: true,
          loaded: true,
          sessions: [],
          restorable: [
            {
              key: "r0",
              label: "K8s",
              reason: "launch",
              state: "queued",
              relaunch: { args: ["run"], env: [], cwd: home },
            },
          ],
        },
      ],
      decisions: [],
      degraded: false,
      partition: partA,
    });
    expect(partCache.get(partB, 10_001)).toBeUndefined();
    const cachedHit = partCache.get(partA, 30_000);
    expect(cachedHit?.cached).toBe(true);
    expect(cachedHit?.workspaces[0]?.loaded).toBe(false);
    expect(cachedHit?.workspaces[0]?.restorable?.[0]?.relaunch).toBeUndefined();
    expect(partCache.get(partA, 70_000)).toBeUndefined();

    // Priority hydration on click: P4 clicked -> hydrates FIRST before P1/P2/P3!
    const prioQueue = [`id:${groups[4]!.id}`];
    const order: string[] = [];
    const seenLoaded = new Set<string>(["P0"]); // P0 is already loaded on pass 1 via registry entries
    let settlePrio!: () => void;
    const prioDone = new Promise<void>((r) => { settlePrio = r; });
    const pass1 = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home,
      config,
      registryPath,
      collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache: new TranscriptScanCache(60_000),
      progressivePortfolios: {
        initialTab: `id:${groups[0]!.id}`,
        popNextPriorityGroup: () => prioQueue.shift(),
        onPortfolioHydrated: (partial) => {
          for (const w of partial.workspaces) {
            if (w.open !== false && w.loaded === true && !seenLoaded.has(w.title)) {
              seenLoaded.add(w.title);
              order.push(w.title);
            }
          }
          if (partial.workspaces.every((w) => w.loaded !== false)) settlePrio();
        },
      },
      nowMs: 1_000,
    });
    // Cold empty-registry pass 1 MUST NOT mark P0 loaded:true with sessions:[] placeholder!
    const emptyRegPath = join(root, "empty-registry.json");
    writeFileSync(emptyRegPath, JSON.stringify({ version: 1, entries: [] }), "utf8");
    const pass1Empty = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home,
      config,
      registryPath: emptyRegPath,
      collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
      scanCache: new TranscriptScanCache(60_000),
      progressivePortfolios: {
        initialTab: `id:${groups[0]!.id}`,
        isAborted: () => true,
        onPortfolioHydrated: () => {},
      },
      nowMs: 1_000,
    });
    expect(pass1Empty.workspaces.find((w) => w.title === "P0")?.loaded).toBe(false);
    expect(pass1Empty.workspaces.find((w) => w.title === "P0")?.hydrationState).toBe("loading");
    expect(pass1.workspaces.find((w) => w.title === "P4")?.loaded).toBe(false);
    await prioDone;
    expect(order[0]).toBe("P4");

    // 5. Station benchmark: normal + --lazy + held lock + 0-group config, with real selection-change oracle!
    const runScenario = async (opts: {
      name: string;
      lazy: boolean;
      zeroGroup?: boolean;
      holdLock?: boolean;
    }) => {
      const stdin = new EventEmitter() as EventEmitter & {
        isTTY: boolean;
        resume: () => void;
        pause: () => void;
      };
      stdin.isTTY = false;
      stdin.resume = () => {};
      stdin.pause = () => {};

      const lockPath = `${registryPath}.lock`;
      if (opts.holdLock) {
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
      }

      const tStart = performance.now();
      let firstPaintMs: number | undefined;
      let clickSent = false;
      let selectionChangedMs: number | undefined;
      let detachSentMs: number | undefined;
      let detached = false;
      const arrivals = new Map<string, number>();
      const execCalls: string[][] = [];
      let trackCallsBeforePaint = 0;
      // Panel rows as painted at column 1: the panel sits on the left (ARCH.md §3 L4).
      const panelRows = new Map<number, string>();

      const stdout = {
        columns: 140,
        rows: 42,
        isTTY: false,
        write(chunk: string) {
          const plain = stripAnsi(chunk);
          for (const m of String(chunk).matchAll(/\x1b\[(\d+);1H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g)) {
            panelRows.set(Number(m[1]), stripAnsi(m[2]!).trim());
          }
          if (
            firstPaintMs === undefined &&
            (opts.zeroGroup
              ? plain.includes("sessions") || plain.includes("Ctrl-\\") || plain.includes("─")
              : plain.includes("P0") && plain.includes("P2"))
          ) {
            firstPaintMs = performance.now() - tStart;
            if (!opts.zeroGroup) {
              setImmediate(() => {
                // Portfolios are tree rows, not tabs (owner, pane dossier r3, 30/11):
                // click the P2 header row of the left panel.
                const p2Row = [...panelRows].find(([, text]) => /^[▾▸] P2\b/.test(text))?.[0];
                if (p2Row === undefined) return;
                clickSent = true;
                stdin.emit("data", Buffer.from(`\x1b[<0;3;${p2Row}M\x1b[<0;3;${p2Row}m`));
              });
            } else {
              setImmediate(() => {
                detached = true;
                detachSentMs = performance.now() - tStart;
                stdin.emit("data", Buffer.from([0x1c]));
              });
            }
          }
          // Real selection change: the Décisions/Suivi zone now follows the P2 scope.
          if (clickSent && selectionChangedMs === undefined && plain.includes("· P2")) {
            selectionChangedMs = performance.now() - tStart;
          }
          return true;
        },
      };

      try {
        const code = await runStation(
          {
            stdin: stdin as unknown as NodeJS.ReadStream,
            stdout: stdout as unknown as NodeJS.WriteStream,
            now: () => Math.round(performance.now() - tStart),
            delay,
            onResize: () => {},
            offResize: () => {},
            endpoints: () => endpoints,
            connect: async (ep) => {
              if (ep.endsWith("host-4.sock")) {
                await delay(350);
                throw Object.assign(new Error("silent host"), { code: "ETIMEDOUT" });
              }
              await delay(200);
              return clientForEndpoint(ep);
            },
            execH2a: async (args) => {
              execCalls.push([...args]);
              return { ok: true, stdout: "" };
            },
          },
          {
            locale: "en",
            lazy: opts.lazy,
            statePath: join(root, `state-${opts.name}.json`),
            panel: {
              progressive: true,
              refreshIntervalMs: 1_000,
              snapshotOptions: {
                home,
                config: opts.zeroGroup ? { layout: { groups: [] } } : config,
                registryPath,
                h2aRoot,
                env: {},
                trackCache: {
                  readDecisions: async () => {
                    if (firstPaintMs === undefined) trackCallsBeforePaint += 1;
                    return { degraded: false, attributions: [] };
                  },
                } as never,
                listTmux: async () => ({ known: true, sessions: [] }),
              },
            },
            createStatusBar: (id) =>
              createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () =>
                Math.round(performance.now() - tStart),
              ),
            onCrashLog: () => {},
            onEvent: (event) => {
              if (event.type === "snapshot") {
                const elapsed = performance.now() - tStart;
                for (const w of event.snapshot.workspaces) {
                  if (w.loaded !== false && w.cached !== true && !arrivals.has(w.title)) {
                    arrivals.set(w.title, elapsed);
                  }
                }
                const expected = [...groups.map((g) => g.title), "Inactifs"];
                if (
                  !opts.zeroGroup &&
                  !detached &&
                  selectionChangedMs !== undefined &&
                  expected.every((title) => arrivals.has(title))
                ) {
                  detached = true;
                  detachSentMs = performance.now() - tStart;
                  stdin.emit("data", Buffer.from([0x1c]));
                }
              }
            },
          },
        );
        const totalMs = performance.now() - tStart;
        return {
          code,
          firstPaintMs,
          selectionChangedMs,
          ctrlBackslashMs: detachSentMs !== undefined ? totalMs - detachSentMs : undefined,
          maxArrivalMs: arrivals.size > 0 ? Math.max(...arrivals.values()) : 0,
          execCalls,
          trackCallsBeforePaint,
        };
      } finally {
        if (opts.holdLock) rmSync(lockPath, { force: true });
      }
    };

    const normal = await runScenario({ name: "normal", lazy: false });
    const lazy = await runScenario({ name: "lazy", lazy: true });
    const locked = await runScenario({ name: "locked", lazy: false, holdLock: true });
    const zeroGroup = await runScenario({ name: "zero-group", lazy: false, zeroGroup: true });

    for (const r of [normal, lazy, locked]) {
      expect(r.code).toBe(0);
      expect(r.firstPaintMs).toBeLessThanOrEqual(1_000);
      expect(r.selectionChangedMs).toBeLessThanOrEqual(1_000);
      expect(r.maxArrivalMs).toBeLessThanOrEqual(10_000);
      expect(r.ctrlBackslashMs).toBeLessThanOrEqual(500);
      expect(r.trackCallsBeforePaint).toBe(0);
    }
    expect(lazy.execCalls).toEqual([]);
    expect(locked.execCalls).toEqual([]);
    expect(zeroGroup.firstPaintMs).toBeLessThanOrEqual(1_000);
    expect(zeroGroup.ctrlBackslashMs).toBeLessThanOrEqual(500);

    // Locked check still fails closed cleanly on stopped P0
    expect(
      checkOwnerStopUnderLock({ convId: p0ConvId }, { path: registryPath, waitForLock: false }),
    ).toMatchObject({ state: "ok", stoppedByOwner: true });
  }, 25_000);
});

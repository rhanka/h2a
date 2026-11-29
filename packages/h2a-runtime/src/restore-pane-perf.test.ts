/**
 * L3 reproducible isolated benchmark & threshold suite (Track 01M8M1CTG9GJ8JR6BGSY0WHVT5).
 *
 * Exercises 41 sessions across 5 portfolios + `inactifs`, large sparse transcripts,
 * historical `.jsonl` scans, parallel slow multi-host sockets, progressive lazy
 * portfolio loading, and immediate Ctrl-\ detach under in-flight `readOutput`.
 * Hard assertions fail the test if any latency threshold is exceeded.
 */
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, describe, expect, it } from "vitest";
// @ts-ignore Shared test-only boundary; excluded from the production build.
import { createPrivateTestDirectory } from "../../h2a/test/helpers/native-isolation.js";

import type { RemoteCliConfig } from "./config.js";
import type { RegistryEntry } from "./registry.js";
import { buildRestorePlan } from "./restore-plan.js";
import { discoverSessionsAsync, readConversationCustomTitle } from "./restore.js";
import { collectNativeInventory } from "./native-terminal/fleet.js";
import type { NativeTerminalSessionState } from "./native-terminal/host.js";
import { createNativeStatusBar } from "./native-terminal/op.js";
import { runStation, type StationHostClient } from "./native-terminal/station.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("L3 — isolated 41-session / 6-portfolio performance & stopped-by-owner gate", () => {
  it("opens clickable pane <= 1 s, hydrates each portfolio <= 1 s (total <= 10 s), and detaches < 500 ms", async () => {
    const root = createPrivateTestDirectory("h2a-l3-perf-");
    tempDirs.push(root);

    const home = join(root, "home");
    const h2aRoot = join(home, ".h2a");
    const registryPath = join(home, "registry.json");
    const statePath = join(home, "station-state.json");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(home, "src"), { recursive: true });

    const groups = [
      { title: "portfolio 1", projects: ["sentropic", "stp-apps", "h2a", "design-system", "engram", "sentbase", "k8s", "swarm"] },
      { title: "portfolio 2", projects: ["st-assistant", "surch", "openerp", "opendb", "graphlm"] },
      { title: "portfolio 3", projects: ["i-cond", "geo-cond", "tkm", "ellio", "dev-mtl", "influence", "matchid"] },
      { title: "portfolio 4", projects: ["ab-assistant", "airbus-laptop", "airbus-sim", "airbus-ops"] },
      { title: "portfolio 5", projects: ["cam-ai", "pokemon", "ai-iq"] },
      { title: "inactifs", projects: ["legacy-a", "legacy-b", "legacy-c", "legacy-d", "legacy-e", "legacy-f"] },
    ];
    const projects = groups.flatMap((g) => g.projects);
    const sessions = Array.from({ length: 41 }, (_, i) => {
      const project = projects[i % projects.length]!;
      const sid = `11111111-1111-4111-8111-${String(100000000000 + i)}`;
      const id = `h2a-${project}-${i}`;
      const label = `${project}-${i}`;
      const cwd = join(home, "src", project);
      return { i, project, sid, id, label, cwd };
    });

    for (const proj of projects) {
      const cwd = join(home, "src", proj);
      mkdirSync(cwd, { recursive: true });
      const encoded = cwd.replace(/[^a-zA-Z0-9]/g, "-");
      const claudeDir = join(home, ".claude", "projects", encoded);
      mkdirSync(claudeDir, { recursive: true });
      for (let k = 0; k < 25; k += 1) {
        const scanSid = `22222222-2222-4222-8222-${String(200000000000 + projects.indexOf(proj) * 100 + k)}`;
        writeFileSync(
          join(claudeDir, `${scanSid}.jsonl`),
          `{"type":"summary","cwd":${JSON.stringify(cwd)}}\n`,
          "utf8",
        );
      }
    }

    const nowMs = Date.now();
    const entries: RegistryEntry[] = [];
    for (const s of sessions) {
      const encoded = s.cwd.replace(/[^a-zA-Z0-9]/g, "-");
      const file = join(home, ".claude", "projects", encoded, `${s.sid}.jsonl`);
      const sizeMb = s.i < 4 ? 64 : 2;
      const header =
        s.i === 0
          ? `{"type":"user","cwd":${JSON.stringify(s.cwd)}}\n`
          : `{"type":"user","cwd":${JSON.stringify(s.cwd)}}\n{"type":"custom-title","customTitle":${JSON.stringify(s.label)}}\n`;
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
        ...(s.i >= 4 ? { convId: s.sid } : {}),
        enrolledAt: iso,
        lastSeenAt: iso,
        source: "run",
        sessionClass: "human",
        ...(s.i === 20 ? { restorePolicy: "manual" as const, restorePolicyUpdatedAt: iso } : {}),
      });
    }
    writeFileSync(registryPath, JSON.stringify({ version: 1, entries }, null, 2), "utf8");

    const config: RemoteCliConfig = {
      layout: {
        maxAgeHours: 240,
        maxPerWindow: 20,
        sharedWindows: 2,
        multiSession: {},
        multiSessionDefault: 3,
        groups,
      },
    };

    const endpoints = [0, 1, 2, 3].map((idx) => join(root, `host-${idx}.sock`));
    const liveCount = 15;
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
        cols: 120,
        rows: 40,
        socketPath: endpoints[idx % endpoints.length]!,
      }));

    const clientForEndpoint = (ep: string): StationHostClient => ({
      ping: async () => ({ generation: "perf-gen", hostPid: 9999, protocolVersion: 1 }),
      list: async () => states.filter((s) => s.socketPath === ep),
      state: async (id) => {
        const found = states.find((s) => s.id === id);
        if (!found) throw new Error(`missing ${id}`);
        return found;
      },
      readOutput: async (id, afterSeq) => {
        if (afterSeq >= 0) await delay(800);
        const found = states.find((s) => s.id === id);
        return {
          generation: "perf-gen",
          incarnation: "inc-0",
          chunks: [],
          gap: null,
          latestSeq: 0,
          ...(found !== undefined ? { state: found } : {}),
        };
      },
      acquireController: async (id, controllerId) => ({
        role: "controller" as const,
        id,
        generation: "perf-gen",
        incarnation: "inc-0",
        epoch: 1,
        controllerId,
      }),
      releaseController: async (lease) => ({
        id: lease.id,
        generation: lease.generation,
        incarnation: lease.incarnation,
        controllerEpoch: lease.epoch,
      }),
      write: async () => undefined,
      resize: async () => undefined,
      close: () => {},
    });

    // 1. Parallel endpoint inventory stays bounded by max(host latency), never sum.
    const tInvStart = performance.now();
    const inv = await collectNativeInventory(endpoints, async (ep) => {
      await delay(250);
      return clientForEndpoint(ep);
    });
    const invMs = performance.now() - tInvStart;
    for (const h of inv.hosts) h.client?.close();
    expect(inv.sessions).toHaveLength(liveCount);
    expect(invMs).toBeLessThanOrEqual(750);

    // 2. Verify stopped-by-owner exclusion in buildRestorePlan on the 41-session state.
    const scanned = await discoverSessionsAsync(240 * 3600 * 1000, home);
    const plan = buildRestorePlan({
      home,
      config: {
        maxAgeHours: 240,
        maxPerWindow: 20,
        sharedWindows: 2,
        multiSession: {},
        multiSessionDefault: 3,
        groups,
      },
      registryRead: { state: "ok", entries, unreadable: [] },
      scanned,
      hostView: {
        tmux: { known: true, sessions: [] },
        native: {
          known: true,
          complete: true,
          sessions: states.map((s) => ({ name: s.id, controlled: false })),
        },
      },
      evidence: { home, liveTmuxSessions: [] },
      customTitleFor: (cwd, cid) => readConversationCustomTitle(home, cwd, cid),
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(
        plan.classifications.find((c) => c.key === `registry:${sessions[20]!.id}`),
      ).toMatchObject({ outcome: "refused", reason: "stopped-by-owner" });
    }

    // 3. Measure Station open-to-clickable <= 1s, <= 1s/portfolio lazy arrival,
    //    <= 10s total lazy completion, and instant Ctrl-\ detach.
    const stdin = new EventEmitter() as EventEmitter & {
      isTTY: boolean;
      resume: () => void;
      pause: () => void;
    };
    stdin.isTTY = false;
    stdin.resume = () => {};
    stdin.pause = () => {};

    const tStart = performance.now();
    let firstPaintMs: number | undefined;
    let clickHandledMs: number | undefined;
    let detachSentMs: number | undefined;
    let clickSent = false;
    let detached = false;
    const portfolioArrivals = new Map<string, number>();

    const stdout = {
      columns: 160,
      rows: 40,
      isTTY: false,
      write(chunk: string) {
        const plain = String(chunk).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
        if (firstPaintMs === undefined && plain.includes("portfolio 1")) {
          firstPaintMs = performance.now() - tStart;
          setImmediate(() => {
            clickSent = true;
            stdin.emit("data", Buffer.from("\x1b[<0;158;2M\x1b[<0;158;2m"));
          });
        }
        if (clickSent && clickHandledMs === undefined && plain.includes("[portfolio 1]")) {
          clickHandledMs = performance.now() - tStart;
        }
        return true;
      },
    };

    const code = await runStation(
      {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        now: () => Math.round(performance.now() - tStart),
        delay: (ms) => delay(ms),
        onResize: () => {},
        offResize: () => {},
        endpoints: () => endpoints,
        connect: async (ep) => {
          await delay(250);
          return clientForEndpoint(ep);
        },
        execH2a: async () => ({ ok: true, stdout: "" }),
      },
      {
        locale: "en",
        lazy: true,
        statePath,
        panel: {
          progressive: true,
          refreshIntervalMs: 1_000,
          snapshotOptions: {
            home,
            config,
            registryPath,
            h2aRoot,
            env: {},
            trackSources: [],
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
              if (w.loaded !== false && !portfolioArrivals.has(w.title)) {
                portfolioArrivals.set(w.title, elapsed);
              }
            }
            if (
              !detached &&
              groups.every((g) => portfolioArrivals.has(g.title)) &&
              event.snapshot.workspaces.some((w) => w.sessions.length > 0)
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

    expect(code).toBe(0);
    expect(firstPaintMs).toBeDefined();
    expect(firstPaintMs!).toBeLessThanOrEqual(1_000);
    expect(clickHandledMs).toBeDefined();
    expect(clickHandledMs!).toBeLessThanOrEqual(1_000);

    const arrivalTimes = groups.map((g) => portfolioArrivals.get(g.title)!);
    expect(arrivalTimes.every((t) => Number.isFinite(t))).toBe(true);
    let prev = 0;
    for (const at of arrivalTimes) {
      expect(at - prev).toBeLessThanOrEqual(1_000);
      prev = at;
    }
    expect(Math.max(...arrivalTimes)).toBeLessThanOrEqual(10_000);
    expect(detachSentMs).toBeDefined();
    expect(totalMs - detachSentMs!).toBeLessThanOrEqual(500);
  }, 15_000);
});

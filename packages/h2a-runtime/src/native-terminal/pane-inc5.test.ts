/**
 * L5 end-to-end acceptance on owner copies (`ARCH.md §3 L5`, rows 4–5):
 * single creation per generation under a two-station race, durable owner
 * stops (even swarm), station ordered queue, legacy tmux deferral, and the
 * hermetic `--windows` redirect (zero OS windows, zero tmux).
 *
 * Isolated HOME + scratch per test, simulated PTYs (mock execH2a, injected
 * inventories). Never touches the live poste: no restore/stop/launch on
 * real state, no /tmp (runner TMPDIR), no network.
 */
import { execFile as execFileCb } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { LayoutGroup, RemoteCliConfig } from "../config.js";
import type { LocalPin } from "../config.js";
import { O2_PENDING_REASON, planL5Launches, type L5Head } from "../portfolio-l5.js";
import { prune, type RegistryEntry } from "../registry.js";
import { restore } from "../restore.js";
import {
  copyOwnerDataset,
  migratedOwnerLayout,
  removeScratch,
} from "../l5-acceptance-fixtures.js";
import {
  runStation,
  type StationCliRequest,
  type StationEvent,
  type StationOptions,
  type StationRuntime,
  type StationStatusBar,
} from "./station.js";
import type { ActiveWriterProbes } from "./active-writers.js";

const execFile = promisify(execFileCb);
const HERE = dirname(fileURLToPath(import.meta.url));

const scratchRoots: string[] = [];
const savedEnv = { ...process.env };
afterEach(() => {
  process.env.HOME = savedEnv.HOME;
  process.env.REMOTE_CLI_CONFIG_HOME = savedEnv.REMOTE_CLI_CONFIG_HOME;
  process.env.PATH = savedEnv.PATH;
  if (savedEnv.REMOTE_CLI_CONFIG_HOME === undefined) delete process.env.REMOTE_CLI_CONFIG_HOME;
  while (scratchRoots.length > 0) removeScratch(scratchRoots.pop()!);
});

function isoRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), `${prefix}-`));
  scratchRoots.push(root);
  return root;
}

function useHome(home: string): void {
  process.env.HOME = home;
  process.env.REMOTE_CLI_CONFIG_HOME = home;
}

function deadHead(convId: string, generation = 3): L5Head {
  return { convId, generation, state: "dead", deathProof: "pty-reaped", admitted: true };
}

// ---------------------------------------------------------------------------
// Terminal fakes (adapted from the station.test.ts harness).
// ---------------------------------------------------------------------------

class FakeInput extends EventEmitter {
  isTTY = true;
  isRaw = false;
  readonly resume = vi.fn();
  readonly pause = vi.fn();
  readonly setRawMode = vi.fn((raw: boolean) => {
    this.isRaw = raw;
  });

  type(data: string | Buffer): void {
    this.emit("data", Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
  }
}

class FakeOutput {
  columns: number;
  rows: number;
  isTTY = true;
  readonly chunks: string[] = [];

  constructor(columns = 160, rows = 40) {
    this.columns = columns;
    this.rows = rows;
  }

  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }

  text(): string {
    return this.chunks.join("");
  }
}

class PlainStatusBar implements StationStatusBar {
  childRows(): number | undefined {
    return undefined;
  }
  async probe(): Promise<void> {}
  onResize(): void {}
  flushAfterOutputBatch(): void {}
  flushPendingSequence(): string {
    return "";
  }
  resumeAfterReset(): void {}
  dispose(): void {}
  peekRestoreSequence(): string {
    return "";
  }
  restoreSequence(): string {
    return "";
  }
  transformChildOutput(data: string): string {
    return data;
  }
  setRightPanel(): void {}
  setOnBeforeActivate(): void {}
  setRightPanelMarkerProvider(): void {}
  setSelectedDelegatedNamesProvider(): void {}
  isActive(): boolean {
    return false;
  }
  paint(): void {}
  onRightPanelGeometryChange(): void {}
  restoreChildStateSequence(): string {
    return "";
  }
}

type MiniStationOpts = {
  layoutConfig?: RemoteCliConfig;
  entries: RegistryEntry[];
  station?: Partial<StationOptions>;
  execOutcome?: { ok: true; stdout: string } | { ok: false; code: "exit-nonzero"; stdout: string; stderr: string };
};

/** Minimal hermetic station driver: no live hosts, mock execH2a, isolated HOME. */
class MiniStation {
  readonly home = isoRoot("l5-station");
  readonly stdin = new FakeInput();
  readonly stdout = new FakeOutput();
  readonly execCalls: StationCliRequest[] = [];
  readonly events: StationEvent[] = [];
  readonly #opts: MiniStationOpts;
  now = 1_000_000;

  constructor(opts: MiniStationOpts) {
    this.#opts = opts;
    for (const entry of opts.entries) {
      mkdirSync(entry.cwd, { recursive: true });
    }
    mkdirSync(join(this.home, ".h2a", "presence"), { recursive: true });
    writeFileSync(
      join(this.home, "registry.json"),
      JSON.stringify({ version: 1, entries: opts.entries }, null, 2),
    );
  }

  get registryPath(): string {
    return join(this.home, "registry.json");
  }

  get h2aRoot(): string {
    return join(this.home, ".h2a");
  }

  runtime(): StationRuntime {
    return {
      stdin: this.stdin as unknown as NodeJS.ReadStream,
      stdout: this.stdout as unknown as NodeJS.WriteStream,
      now: () => this.now,
      delay: async (ms: number) => {
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(ms, 25)));
      },
      onResize: () => {},
      offResize: () => {},
      endpoints: () => [],
      connect: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      execH2a: async (request: StationCliRequest) => {
        this.execCalls.push(request);
        await new Promise<void>((resolve) => setImmediate(resolve));
        return this.#opts.execOutcome ?? { ok: true, stdout: "{}" };
      },
    };
  }

  /** Fully hermetic writer probes: no tmux, /proc, or Claude session reads. */
  static readonly EMPTY_PROBES: ActiveWriterProbes = {
    listTmuxPanes: async () => ({ known: true as const, panes: [] }),
    listProcProcesses: () => [],
    listClaudeSessions: () => [],
  };

  options(): StationOptions {
    return {
      createStatusBar: () => new PlainStatusBar(),
      statePath: join(this.home, "state", "station-state.json"),
      locale: "en",
      tty: "/dev/pts/9",
      pid: 9001,
      panel: {
        width: 32,
        refreshIntervalMs: 1_000,
        snapshotOptions: {
          home: this.home,
          ...(this.#opts.layoutConfig ? { config: this.#opts.layoutConfig } : {}),
          registryPath: this.registryPath,
          h2aRoot: this.h2aRoot,
          env: {},
          trackSources: [],
          activeWriterProbes: MiniStation.EMPTY_PROBES,
        },
      },
      onEvent: (event) => {
        this.events.push(event);
      },
      ...this.#opts.station,
    };
  }

  /**
   * Run until `execCalls.length >= count` (or timeout), then detach and
   * return the exit code. `count = 0` waits for the first snapshot + settle.
   */
  async runUntilExecCount(count: number, timeoutMs = 10_000): Promise<number> {
    const codeP = runStation(this.runtime(), this.options());
    const guard = setTimeout(() => {
      this.stdin.type(Buffer.from([0x1c]));
    }, timeoutMs);
    try {
      const start = Date.now();
      for (;;) {
        if (this.execCalls.length >= count) break;
        if (count === 0 && this.events.some((e) => e.type === "snapshot")) {
          await new Promise((r) => setTimeout(r, 250));
          break;
        }
        if (Date.now() - start > timeoutMs) {
          throw new Error(`mini-station timeout waiting for ${String(count)} exec calls (got ${String(this.execCalls.length)})`);
        }
        await new Promise((r) => setTimeout(r, 10));
      }
      // Let the pump settle past the last queued exec before detaching.
      await new Promise((r) => setTimeout(r, 150));
      this.stdin.type(Buffer.from([0x1c]));
      const code = await codeP;
      return code;
    } finally {
      clearTimeout(guard);
    }
  }
}

function resumedConvIds(calls: readonly StationCliRequest[]): string[] {
  const out: string[] = [];
  for (const call of calls) {
    const at = call.args.findIndex((a) => a === "--resume");
    if (at >= 0 && at + 1 < call.args.length) out.push(call.args[at + 1] as string);
  }
  return out;
}

describe("L5 acceptance row 4: one creation per generation under a two-station race", () => {
  function ownerPlanInput(h2aRoot: string) {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    return {
      migrated,
      base: {
        decoded: migrated.decoded,
        envelopeOk: true,
        registryEntries: [] as RegistryEntry[],
        heads: migrated.copies.rows.map((r) => deadHead(r.convId, 3)),
        owner: "owner",
        nodeId: "node",
        h2aRoot,
        verifiedLocalOwner: true,
        inactiveProjects: migrated.inactiveProjects,
        resolveWorkspace: (_group: LayoutGroup, pin: LocalPin): string | undefined =>
          migrated.copies.byConvId.get(pin.convId)?.project,
      },
    };
  }

  it("two sequential stations yield 23 launches then zero (same generation)", () => {
    const h2aRoot = isoRoot("l5-race");
    const first = ownerPlanInput(h2aRoot);
    scratchRoots.push(first.migrated.copies.root);
    const planA = planL5Launches(first.base);
    expect(planA.launches).toHaveLength(23);
    const second = ownerPlanInput(h2aRoot);
    scratchRoots.push(second.migrated.copies.root);
    const planB = planL5Launches(second.base);
    expect(planB.launches).toHaveLength(0);
    expect(planB.blocked).toHaveLength(23);
    for (const b of planB.blocked) {
      expect(b.reason).toBe("generation-already-claimed");
    }
    // Per-conversation total across both stations is at most 1.
    const counts = new Map<string, number>();
    for (const id of [...planA.launchLog, ...planB.launchLog]) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    for (const [, n] of counts) expect(n).toBeLessThanOrEqual(1);
  });

  it("two racing PROCESSES yield exactly one winner per generation", async () => {
    const distEntry = join(HERE, "..", "..", "dist", "portfolio-l5.js");
    if (!existsSync(distEntry)) {
      throw new Error("run `npm run build` before the cross-process race test");
    }
    const h2aRoot = isoRoot("l5-race-proc");
    const code = [
      `import { atomicClaimL5 } from ${JSON.stringify(pathToFileURL(distEntry).href)};`,
      `const r = atomicClaimL5(process.env.L5_H2A_ROOT, { owner: "o", nodeId: "n", agent: "swarm", scope: "s", generation: "g9" });`,
      `console.log(r.claimed ? "WON" : "LOST:" + r.reason);`,
    ].join("\n");
    const runOne = () =>
      execFile(
        process.execPath,
        ["--input-type=module", "-e", code],
        { env: { ...process.env, L5_H2A_ROOT: h2aRoot }, timeout: 30_000 },
      );
    const [a, b] = await Promise.all([runOne(), runOne()]);
    const outcomes = [a.stdout.trim(), b.stdout.trim()].sort();
    expect(outcomes).toEqual(["LOST:generation-already-claimed", "WON"]);
  });
});

describe("L5 acceptance row 4: owner stops are never relaunched (even swarm)", () => {
  const SWARM = "f0000000-0000-4000-8000-000000000931";
  const K8S = "f0000000-0000-4000-8000-000000001074";
  const SENTROPIC = "f0000000-0000-4000-8000-000000000149";

  function stoppedEntry(convId: string, id: string): RegistryEntry {
    return {
      id,
      tool: "claude",
      kind: "local-native",
      cwd: "/home/test/src/proj",
      source: "run",
      sessionClass: "human",
      convId,
      label: id,
      lastSeenAt: "2026-11-29T00:00:00.000Z",
      enrolledAt: "2026-11-29T00:00:00.000Z",
      restorePolicy: "manual",
      restorePolicyUpdatedAt: "2026-11-29T00:01:00.000Z",
      restorePolicyRevision: 1,
      stopIntent: { opId: "stop-1", revision: 1, state: "effect.succeeded", convId },
    } as RegistryEntry;
  }

  function planWithEntries(entries: RegistryEntry[]) {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    const plan = planL5Launches({
      decoded: migrated.decoded,
      envelopeOk: true,
      registryEntries: entries,
      heads: migrated.copies.rows.map((r) => deadHead(r.convId, 3)),
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-stop"),
      verifiedLocalOwner: true,
      inactiveProjects: migrated.inactiveProjects,
      resolveWorkspace: (_group, pin) => migrated.copies.byConvId.get(pin.convId)?.project,
    });
    return { migrated, plan };
  }

  it("a stopped pin yields zero while the rest of the order passes", () => {
    const { plan } = planWithEntries([stoppedEntry(SENTROPIC, "sentropic")]);
    expect(plan.launchLog).not.toContain(SENTROPIC);
    expect(plan.launches).toHaveLength(22);
    expect(plan.blocked.find((b) => b.pin.convId === SENTROPIC)?.reasons).toContain("stopped-by-owner");
    // Order still starts with the P0 supervisor.
    expect(plan.launchLog.slice(0, 2)).toEqual([SWARM, K8S]);
  });

  it("a stopped swarm itself yields zero while K8s and the order pass", () => {
    const { plan } = planWithEntries([stoppedEntry(SWARM, "swarm")]);
    expect(plan.launchLog).not.toContain(SWARM);
    expect(plan.launches).toHaveLength(22);
    expect(plan.launchLog[0]).toBe(K8S);
  });

  it("a hook enroll for the stopped conversation does not lift the stop", () => {
    const hookEntry = {
      id: "hook-1",
      tool: "claude",
      kind: "local",
      cwd: "/home/test/src/sentropic",
      source: "hook",
      sessionClass: "human",
      convId: SENTROPIC,
      label: "hook",
      lastSeenAt: "2026-11-29T00:05:00.000Z",
      enrolledAt: "2026-11-29T00:05:00.000Z",
    } as RegistryEntry;
    const { plan } = planWithEntries([stoppedEntry(SENTROPIC, "sentropic"), hookEntry]);
    expect(plan.launchLog).not.toContain(SENTROPIC);
    expect(plan.launches).toHaveLength(22);
  });

  it("prune() keeps manual entries on an isolated registry", () => {
    const root = isoRoot("l5-prune");
    const registryPath = join(root, "registry.json");
    const old = "2020-01-01T00:00:00.000Z";
    writeFileSync(
      registryPath,
      JSON.stringify({
        version: 1,
        entries: [
          { ...stoppedEntry(SENTROPIC, "sentropic"), lastSeenAt: old, enrolledAt: old },
          {
            id: "ancient",
            tool: "claude",
            kind: "local-native",
            cwd: "/home/test/src/old",
            source: "run",
            sessionClass: "human",
            convId: "f0000000-0000-4000-8000-000000000821",
            label: "ancient",
            lastSeenAt: old,
            enrolledAt: old,
          },
        ],
      }),
    );
    const pruned = prune(48, { path: registryPath });
    expect(pruned).toBe(1);
    const after = JSON.parse(readFileSync(registryPath, "utf8")) as { entries: RegistryEntry[] };
    expect(after.entries.map((e) => e.id)).toEqual(["sentropic"]);
  });

  it("close/open cycles never lift a stop; only a named Resume re-arms", () => {
    // Closed group: its pins are portfolio-closed (zero), stops included.
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    const closed = migrated.decoded.map((d) =>
      d.group.title === "Portfolio activités"
        ? { ...d, group: { ...d.group, open: false } }
        : d,
    );
    const entries = [stoppedEntry("f0000000-0000-4000-8000-000000000480", "p47x")];
    const resolveWorkspace = (_group: LayoutGroup, pin: LocalPin): string | undefined =>
      migrated.copies.byConvId.get(pin.convId)?.project;
    const base = {
      decoded: closed,
      envelopeOk: true,
      registryEntries: entries,
      heads: migrated.copies.rows.map((r) => deadHead(r.convId, 3)),
      owner: "owner",
      nodeId: "node",
      h2aRoot: isoRoot("l5-reopen"),
      verifiedLocalOwner: true,
      inactiveProjects: migrated.inactiveProjects,
      resolveWorkspace,
    };
    const whileClosed = planL5Launches(base);
    expect(whileClosed.launchLog).toHaveLength(23 - 7);
    // Reopen with the stop still durable: the stopped pin stays at zero.
    const reopened = migrated.decoded;
    const afterReopen = planL5Launches({ ...base, decoded: reopened, h2aRoot: isoRoot("l5-reopen2") });
    expect(afterReopen.launchLog).not.toContain("f0000000-0000-4000-8000-000000000480");
    expect(afterReopen.launches).toHaveLength(22);
    // Named Resume re-arms auto: the pin launches again.
    const resumed = planL5Launches({
      ...base,
      decoded: reopened,
      registryEntries: [],
      h2aRoot: isoRoot("l5-resume"),
    });
    expect(resumed.launches).toHaveLength(23);
  });
});

describe("L5 acceptance row 5: station ordered queue, zero launch in consultation", () => {
  const SWARM = "f0000000-0000-4000-8000-000000000931";
  const K8S = "f0000000-0000-4000-8000-000000001074";

  function ownerStation(): { station: MiniStation; expected: string[] } {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    const layoutConfig: RemoteCliConfig = {
      layout: {
        maxPerWindow: 30,
        sharedWindows: 2,
        groups: migrated.groups,
      },
    };
    const station = new MiniStation({ layoutConfig, entries: [] });
    const entries: RegistryEntry[] = migrated.copies.rows.map((r, i) => ({
      id: `l5-${i}`,
      tool: "claude",
      kind: "local-tmux",
      cwd: join(station.home, "src", r.project),
      label: r.rcName,
      tmuxSession: `h2a-l5-${i}`,
      source: "run",
      sessionClass: "human",
      convId: r.convId,
      lastSeenAt: "2026-11-29T00:00:00.000Z",
      enrolledAt: "2026-11-29T00:00:00.000Z",
    }) as RegistryEntry);
    for (const entry of entries) mkdirSync(entry.cwd, { recursive: true });
    writeFileSync(station.registryPath, JSON.stringify({ version: 1, entries }, null, 2));
    const byPortfolio = migrated.copies.byPortfolio;
    const expected = [
      SWARM,
      K8S,
      ...(byPortfolio.get("P1") ?? []).map((r) => r.convId),
      ...(byPortfolio.get("P2") ?? []).map((r) => r.convId),
      ...(byPortfolio.get("P3") ?? []).map((r) => r.convId),
      ...(byPortfolio.get("P4") ?? []).map((r) => r.convId),
    ];
    return { station, expected };
  }

  async function queuedPin(change: "replace" | "keep" | "locked") {
    const oldId = "f0000000-0000-4000-8000-000000000701";
    const nextId = "f0000000-0000-4000-8000-000000000702";
    const station = new MiniStation({
      entries: [],
      station: {
        onEvent(event) {
          station.events.push(event);
          // Simulate another process committing the layout before snapshot refresh.
          if (event.type === "relaunch" && event.phase === "queued" && event.key === "pinned:" + oldId) {
            if (change === "replace") saveLayout(nextId);
            if (change === "locked") writeFileSync(join(configDir, "config.json.lock"), "");
          }
        },
      },
    });
    // Only snapshotOptions.home identifies this layout. The process config stays separate.
    const configDir = join(station.home, ".config", "sentropic", "h2a");
    const cwd = join(station.home, "src", "orchard");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const saveLayout = (convId: string) => writeFileSync(join(configDir, "config.json"), JSON.stringify({
      layout: { groups: [{ title: "Orchard", projects: ["orchard"], pinned: [{ convId, label: "Lead" }] }] },
    }));
    saveLayout(oldId);
    writeFileSync(station.registryPath, JSON.stringify({ version: 1, entries: [{
      id: "orchard", tool: "claude", kind: "local-tmux", cwd, label: "Lead", tmuxSession: "h2a-orchard",
      source: "run", sessionClass: "human", convId: oldId,
      lastSeenAt: "2026-11-29T00:00:00.000Z", enrolledAt: "2026-11-29T00:00:00.000Z",
    }] }));
    expect(await station.runUntilExecCount(change === "keep" ? 1 : 0)).toBe(0);
    const events = station.events.filter(e => e.type === "relaunch" && e.key === "pinned:" + oldId);
    expect(events).toContainEqual(expect.objectContaining({ phase: "queued" }));
    if (change === "keep") {
      expect(resumedConvIds(station.execCalls)).toEqual([oldId]);
      return;
    }
    expect(resumedConvIds(station.execCalls)).not.toContain(oldId);
    expect(events).toContainEqual(expect.objectContaining({ phase: "failed", code: "plan-refused" }));
  }

  it("staleQueuedPinCannotRelaunch", () => queuedPin("replace"));
  it("a queued pin waits out a layout conflict without dispatch", () => queuedPin("locked"));
  it("an unchanged queued pin still relaunches", () => queuedPin("keep"));

  it("queues the 23 owner pins in startup order through the real station file", async () => {
    const { station, expected } = ownerStation();
    expect(expected).toHaveLength(23);
    // Generous bound: each pinned success triggers a snapshot refresh today.
    const code = await station.runUntilExecCount(23, 25_000);
    expect(code).toBe(0);
    expect(resumedConvIds(station.execCalls)).toEqual(expected);
    // Every creation forces the native host (recorded kind was local-tmux).
    for (const call of station.execCalls) {
      expect(call.env?.["H2A_SESSION_HOST"]).toBe("native");
      expect(call.args).not.toContain("--tmux");
      expect(call.args).toContain("--no-attach");
    }
    const queued = station.events.filter((e) => e.type === "relaunch" && e.phase === "queued");
    expect(queued).toHaveLength(23);
  }, 30_000);

  it("queues zero in consultation (--lazy) while displaying all pins", async () => {
    const migrated = migratedOwnerLayout();
    scratchRoots.push(migrated.copies.root);
    const layoutConfig: RemoteCliConfig = {
      layout: { maxPerWindow: 30, sharedWindows: 2, groups: migrated.groups },
    };
    const station = new MiniStation({ layoutConfig, entries: [], station: { lazy: true } });
    const entries: RegistryEntry[] = migrated.copies.rows.map((r, i) => ({
      id: `l5-${i}`,
      tool: "claude",
      kind: "local-tmux",
      cwd: join(station.home, "src", r.project),
      label: r.rcName,
      tmuxSession: `h2a-l5-${i}`,
      source: "run",
      sessionClass: "human",
      convId: r.convId,
      lastSeenAt: "2026-11-29T00:00:00.000Z",
      enrolledAt: "2026-11-29T00:00:00.000Z",
    }) as RegistryEntry);
    for (const entry of entries) mkdirSync(entry.cwd, { recursive: true });
    writeFileSync(station.registryPath, JSON.stringify({ version: 1, entries }, null, 2));
    const code = await station.runUntilExecCount(0);
    expect(code).toBe(0);
    expect(station.execCalls).toHaveLength(0);
    const snapshots = station.events.filter((e) => e.type === "snapshot");
    expect(snapshots.length).toBeGreaterThan(0);
    const last = snapshots[snapshots.length - 1]!;
    if (last.type !== "snapshot") throw new Error("expected snapshot");
    const pins = last.snapshot.workspaces.flatMap((w) => w.pinned ?? []);
    expect(pins).toHaveLength(23);
  }, 30_000);

  it("skips stopped, O2-gated, and duplicate pins with zero exec while others proceed", async () => {
    const A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const C = "cccccccc-cccc-cccc-cccc-cccccccccccc";
    const D = "dddddddd-dddd-dddd-dddd-dddddddddddd";
    const layoutConfig: RemoteCliConfig = {
      layout: {
        maxPerWindow: 12,
        sharedWindows: 2,
        groups: [
          {
            title: "G1",
            projects: ["pa", "pb"],
            open: true,
            pinned: [
              { convId: A, label: "a" },
              { convId: B, label: "b" },
            ],
          },
          {
            title: "G2",
            projects: ["pc", "pd"],
            open: true,
            pinned: [
              { convId: C, label: "c" },
              { convId: A, label: "a-dup" },
              { convId: D, label: "d" },
            ],
          },
        ],
      },
    };
    const station = new MiniStation({ layoutConfig, entries: [] });
    const mk = (project: string, convId: string, label: string, over: Record<string, unknown> = {}): RegistryEntry =>
      ({
        id: `l5-${label}`,
        tool: "claude",
        kind: "local-tmux",
        cwd: join(station.home, "src", project),
        label,
        tmuxSession: `h2a-l5-${label}`,
        source: "run",
        sessionClass: "human",
        convId,
        lastSeenAt: "2026-11-29T00:00:00.000Z",
        enrolledAt: "2026-11-29T00:00:00.000Z",
        ...over,
      }) as RegistryEntry;
    const entries = [
      mk("pa", A, "a"),
      mk("pb", B, "b", {
        restorePolicy: "manual",
        stopIntent: { opId: "o", revision: 1, state: "effect.succeeded", convId: B },
      }),
      mk("pc", C, "c", { delegatorInstance: "third-party" }),
      mk("pd", D, "d"),
    ];
    for (const entry of entries) mkdirSync(entry.cwd, { recursive: true });
    writeFileSync(station.registryPath, JSON.stringify({ version: 1, entries }, null, 2));
    // A is duplicated across G1/G2 (0), B is stopped (0), C is third-party (0): only D launches.
    const code = await station.runUntilExecCount(1);
    expect(code).toBe(0);
    // Settle: no further execs may arrive for the gated pins.
    await new Promise((r) => setTimeout(r, 400));
    expect(resumedConvIds(station.execCalls)).toEqual([D]);
  }, 30_000);

  it("defers live legacy tmux sessions with a visible notice and zero takeover", async () => {
    const layoutConfig: RemoteCliConfig = {
      layout: {
        maxPerWindow: 12,
        sharedWindows: 2,
        groups: [{ title: "G", projects: ["pa"], open: true, pinned: [{ convId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", label: "a" }] }],
      },
    };
    const station = new MiniStation({
      layoutConfig,
      entries: [],
      station: {
        legacyTmuxProbe: {
          list: async () => [
            { name: "h2a-legacy", live: true },
            { name: "other", live: true },
          ],
        },
      },
    });
    // No registry rows: the pin is unresolved (zero exec regardless).
    const code = await station.runUntilExecCount(0);
    expect(code).toBe(0);
    expect(station.execCalls).toHaveLength(0);
    const notices = station.events.filter((e) => e.type === "notice");
    expect(notices.map((n) => (n.type === "notice" ? n.key : ""))).toContain(
      "station.notice.legacyTmuxDeferred",
    );
    expect(station.stdout.text()).toContain("différée(s)");
  }, 30_000);
});

describe("L5 acceptance row 5: hermetic --windows redirect (zero OS windows, zero tmux)", () => {
  function pinLayoutConfig(): RemoteCliConfig {
    return {
      layout: {
        maxPerWindow: 12,
        sharedWindows: 2,
        groups: [
          {
            title: "Sentropic",
            projects: ["myproj"],
            open: true,
            pinned: [{ convId: "f0000000-0000-4000-8000-000000000149", label: "s" }],
          },
        ],
      },
    };
  }

  function setupHome(): { home: string; entry: RegistryEntry } {
    const home = isoRoot("l5-restore");
    useHome(home);
    const cfgDir = join(home, ".config", "sentropic", "h2a");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify(pinLayoutConfig(), null, 2));
    const cwd = join(home, "src", "myproj");
    mkdirSync(cwd, { recursive: true });
    const entry = {
      id: "l5-s",
      tool: "claude",
      kind: "local-tmux",
      cwd,
      label: "s",
      tmuxSession: "h2a-l5-s",
      source: "run",
      sessionClass: "human",
      convId: "f0000000-0000-4000-8000-000000000149",
      lastSeenAt: new Date().toISOString(),
      enrolledAt: new Date().toISOString(),
    } as RegistryEntry;
    return { home, entry };
  }

  function shadowGnome(): { log: string } {
    const dir = isoRoot("l5-bin");
    const log = join(dir, "gnome.log");
    const script = join(dir, "gnome-terminal");
    writeFileSync(script, `#!/bin/sh\necho "SPAWNED $@" >> ${JSON.stringify(log)}\nexit 1\n`);
    chmodSync(script, 0o755);
    process.env.PATH = `${dir}:${process.env.PATH ?? ""}`;
    process.env.FAKE_GNOME_LOG = log;
    return { log };
  }

  it("defers pin layouts to the native station with zero gnome-terminal spawns", () => {
    const { entry } = setupHome();
    const { log } = shadowGnome();
    const err: string[] = [];
    const result = restore({
      registryRead: { state: "ok", entries: [entry], unreadable: [] },
      scanned: [],
      hostView: {
        tmux: { known: true, sessions: [] },
        native: { known: true, sessions: [] },
      },
      stderr: { write: (chunk: string) => err.push(String(chunk)) } as unknown as NodeJS.WriteStream,
    });
    expect(result.total).toBeGreaterThanOrEqual(1);
    expect(result.ledger.some((l) => l.outcome === "deferred:l5-native-station")).toBe(true);
    expect(result.ledger.every((l) => !l.outcome.startsWith("failed:"))).toBe(true);
    expect(existsSync(log)).toBe(false);
    expect(err.join("")).toContain("0 fenêtre par épingle");
  });

  it("dry-run previews the same motifs with zero effect", () => {
    const { entry } = setupHome();
    const err: string[] = [];
    const stderr = { write: (chunk: string) => err.push(String(chunk)) } as unknown as NodeJS.WriteStream;
    const seeds = {
      registryRead: { state: "ok" as const, entries: [entry], unreadable: [] },
      scanned: [],
      hostView: {
        tmux: { known: true as const, sessions: [] },
        native: { known: true as const, sessions: [] },
      },
      stderr,
    };
    const preview = restore({ ...seeds, dryRun: true });
    const live = restore(seeds);
    expect(preview.total).toBeGreaterThanOrEqual(1);
    expect(preview.total).toBe(live.total);
    expect(preview.ledger.some((l) => l.outcome === "deferred:dry-run")).toBe(true);
  });
});

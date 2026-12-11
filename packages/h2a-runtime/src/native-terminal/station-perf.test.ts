/**
 * #796 perf harness: a real station (real clock, real timers) over fixture
 * sessions, measuring keystroke-to-echo latency and idle work (snapshot loads,
 * panel paints, host reads, process CPU) with an idle and a busy right panel.
 *
 * The host answers `readOutput` at once, as the real host does (`Host.readOutput`
 * is synchronous): the pane discovers output by polling, so the echo latency
 * below is the station's own polling latency, not a network wait.
 *
 * Budgets are regression gates, not benchmarks: the printed STATION_PERF
 * lines carry the measured numbers for the report.
 */
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { NativeTerminalControllerLease, NativeTerminalReplay, NativeTerminalSessionState } from "./host.js";
import { NativeTerminalRemoteError } from "./protocol.js";
import { buildRightPanelSnapshot, type RightPanelSnapshot } from "./right-panel.js";
import { RightPanelSnapshotRefresher } from "./right-panel-snapshot.js";
import { runStation, type StationEvent, type StationHostClient, type StationRuntime, type StationStatusBar } from "./station.js";

const remoteError = (message: string): NativeTerminalRemoteError =>
  new NativeTerminalRemoteError({ code: "operation-failed", message });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class PerfSession {
  readonly chunks: Array<{ seq: number; data: string }> = [];
  latestSeq = 0;
  controllerId: string | null = null;
  controllerEpoch = 0;
  reads = 0;
  constructor(readonly id: string) {}
  emit(data: string): void {
    this.latestSeq += 1;
    this.chunks.push({ seq: this.latestSeq, data });
  }
  leaseFor(controllerId: string): NativeTerminalControllerLease {
    return { role: "controller", id: this.id, generation: "gen-perf", incarnation: "inc-1", controllerId, epoch: this.controllerEpoch };
  }
  state(): NativeTerminalSessionState {
    return {
      id: this.id, generation: "gen-perf", incarnation: "inc-1", pid: 4242, status: "running",
      latestSeq: this.latestSeq, exit: null, stopSignal: null,
      controlled: this.controllerId !== null, controllerEpoch: this.controllerEpoch,
      controller: this.controllerId === null ? null : { pid: 9001, tty: "/dev/pts/9", since: "2026-11-21T08:00:00.000Z" },
      lastHumanActivityAt: null,
    } as NativeTerminalSessionState;
  }
}

class PerfHost {
  readonly sessions = new Map<string, PerfSession>();
  readonly clients = new Set<PerfClient>();
  add(id: string): PerfSession {
    const session = new PerfSession(id);
    session.emit(`${id} ready\r\n`);
    this.sessions.set(id, session);
    return session;
  }
  connect(): PerfClient {
    const client = new PerfClient(this);
    this.clients.add(client);
    return client;
  }
}

class PerfClient implements StationHostClient {
  readonly held = new Map<string, NativeTerminalControllerLease>();
  closed = false;
  constructor(readonly host: PerfHost) {}
  #session(id: string): PerfSession {
    const session = this.host.sessions.get(id);
    if (!session) throw remoteError(`unknown terminal session: ${id}`);
    return session;
  }
  #requireLease(lease: NativeTerminalControllerLease): PerfSession {
    const session = this.#session(lease.id);
    if (lease.epoch !== session.controllerEpoch || lease.controllerId !== session.controllerId) {
      throw remoteError("stale terminal controller lease");
    }
    return session;
  }
  async ping() {
    return { generation: "gen-perf", hostPid: 7000, protocolVersion: 1 as const };
  }
  async list() {
    return [...this.host.sessions.values()].map((s) => s.state());
  }
  async state(id: string) {
    return this.#session(id).state();
  }
  async readOutput(id: string, afterSeq: number): Promise<NativeTerminalReplay> {
    const session = this.#session(id);
    session.reads += 1;
    return {
      generation: "gen-perf", incarnation: "inc-1",
      chunks: session.chunks.filter((c) => c.seq > afterSeq),
      gap: null, latestSeq: session.latestSeq, state: session.state(),
    } as NativeTerminalReplay;
  }
  async acquireController(id: string, controllerId: string): Promise<NativeTerminalControllerLease> {
    const session = this.#session(id);
    if (session.controllerId !== null) throw remoteError(`terminal session already has a controller: ${id}`);
    session.controllerEpoch += 1;
    session.controllerId = controllerId;
    const lease = session.leaseFor(controllerId);
    this.held.set(id, lease);
    return lease;
  }
  async releaseController(lease: NativeTerminalControllerLease) {
    const session = this.#requireLease(lease);
    session.controllerEpoch += 1;
    session.controllerId = null;
    this.held.delete(lease.id);
    return { id: session.id, generation: "gen-perf", incarnation: "inc-1", controllerEpoch: session.controllerEpoch };
  }
  async write(lease: NativeTerminalControllerLease, data: string): Promise<void> {
    this.#requireLease(lease);
    // PTY echo: the bytes come back asynchronously, almost at once.
    const timer = setTimeout(() => this.host.sessions.get(lease.id)?.emit(data), 1);
    timer.unref?.();
  }
  async resize(): Promise<void> {}
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.host.clients.delete(this);
    for (const lease of this.held.values()) {
      const session = this.host.sessions.get(lease.id);
      if (session && session.controllerId === lease.controllerId && session.controllerEpoch === lease.epoch) {
        session.controllerEpoch += 1;
        session.controllerId = null;
      }
    }
    this.held.clear();
  }
}

class PerfInput extends EventEmitter {
  isTTY = false;
  isRaw = false;
  resume(): void {}
  pause(): void {}
  setRawMode(raw: boolean): void { this.isRaw = raw; }
  type(data: string | Buffer): void {
    this.emit("data", Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
  }
}

class PerfOutput {
  columns = 160;
  rows = 40;
  isTTY = false;
  readonly chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    return true;
  }
  text(): string { return this.chunks.join(""); }
  mark(): { writes: number; bytes: number } {
    return { writes: this.chunks.length, bytes: this.chunks.reduce((n, c) => n + c.length, 0) };
  }
}

/** Counting status bar: probe/paint calls are idle-work evidence. */
class CountingBar implements StationStatusBar {
  probes = 0;
  paints = 0;
  constructor(readonly stdout: PerfOutput) {}
  childRows(): number | undefined { return this.stdout.rows; }
  async probe(): Promise<void> { this.probes += 1; }
  onResize(): void {}
  flushAfterOutputBatch(): void {}
  flushPendingSequence(): string { return ""; }
  resumeAfterReset(): void {}
  dispose(): void {}
  peekRestoreSequence(): string { return ""; }
  restoreSequence(): string { return ""; }
  transformChildOutput(data: string): string { return data; }
  setRightPanel(): void {}
  setOnBeforeActivate(): void {}
  setRightPanelMarkerProvider(): void {}
  setSelectedDelegatedNamesProvider(): void {}
  isActive(): boolean { return false; }
  paint(): void { this.paints += 1; }
  onRightPanelGeometryChange(): void {}
  restoreChildStateSequence(): string { return ""; }
}

const SESSION_IDS = Array.from({ length: 36 }, (_, i) => `h2a-perf-${String(i).padStart(2, "0")}`);

function fixtureSnapshot(currentSessionId: string | undefined, variant: number): RightPanelSnapshot {
  const groups = [0, 1, 2].map((g) => ({
    title: `group-${g}`,
    sessions: SESSION_IDS.slice(g * 12, g * 12 + 12).map((id, i) => ({
      id,
      label: variant === 0 ? `perf ${id}` : `perf ${id} v${variant}`,
      status: "running" as const,
      mtimeMs: 1_700_000_000_000 + g * 100 + i,
      project: `proj-${g}`,
    })),
  }));
  return buildRightPanelSnapshot({
    currentSessionId: currentSessionId ?? "",
    groups,
    decisions: Array.from({ length: 24 }, (_, d) => ({
      id: `decision-${d}`,
      title: variant === 0 ? `Decision ${d}` : `Decision ${d} v${variant}`,
      kind: "decision" as const,
      outcome: "pending" as const,
      actorIds: [SESSION_IDS[d % SESSION_IDS.length]!],
    })),
    degraded: false,
  });
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

type PerfRun = {
  loads: number;
  reads: number;
  probes: number;
  barPaints: number;
  writes: number;
  bytes: number;
  cpuRatio: number;
  echoMs: number[];
};

async function runPerfStation(busyPanel: boolean): Promise<PerfRun> {
  const home = mkdtempSync(join(tmpdir(), "h2a-station-perf-"));
  tempDirs.push(home);
  mkdirSync(join(home, ".h2a", "presence"), { recursive: true });
  const registryPath = join(home, "registry.json");
  writeFileSync(registryPath, JSON.stringify({ version: 1, entries: [] }));

  const host = new PerfHost();
  for (const id of SESSION_IDS) host.add(id);

  const stdin = new PerfInput();
  const stdout = new PerfOutput();
  const bars: CountingBar[] = [];
  const events: StationEvent[] = [];
  let loads = 0;
  let variant = 0;

  const runtime: StationRuntime = {
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    now: () => Date.now(),
    delay: (ms) => new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
    onResize: () => {},
    offResize: () => {},
    endpoints: () => ["/fake/perf.sock"],
    connect: async () => host.connect(),
  };

  const stationDone = runStation(runtime, {
    createStatusBar: () => {
      const bar = new CountingBar(stdout);
      bars.push(bar);
      return bar;
    },
    locale: "en",
    tty: "/dev/pts/9",
    pid: 9001,
    onCrashLog: () => {},
    panel: {
      width: 40,
      refreshIntervalMs: 1_000,
      snapshotOptions: {
        home,
        config: { layout: { groups: [{ title: "group-0", projects: ["proj-0"] }] } },
        registryPath,
        h2aRoot: join(home, ".h2a"),
        env: {},
        trackSources: [],
      },
      loadSnapshot: ({ currentSessionId }) => {
        loads += 1;
        if (busyPanel) variant += 1;
        return fixtureSnapshot(currentSessionId, busyPanel ? variant : 0);
      },
    },
    onEvent: (event) => events.push(event),
  });

  // Wait until the first session is displayed, then let startup settle.
  const deadline = Date.now() + 5_000;
  while (!events.some((e) => e.type === "displayed")) {
    if (Date.now() > deadline) throw new Error("station-perf: no session displayed");
    await sleep(5);
  }
  // Warm-up: startup paints and first loads run once here so the measured
  // window sees steady state (and steady JIT), not launch cost.
  await sleep(1_500);

  const displayedEvent = events.find((e) => e.type === "displayed");
  const displayedSession = host.sessions.get(
    displayedEvent?.type === "displayed" ? displayedEvent.sessionId : SESSION_IDS[0]!,
  )!;
  const bar = bars[0]!;
  const markLoads = loads;
  const markReads = displayedSession.reads;
  const markProbes = bar.probes;
  const markPaints = bar.paints;
  const markOut = stdout.mark();
  const cpu0 = process.cpuUsage();
  const wall0 = performance.now();

  await sleep(10_000); // idle window: no input, no PTY output

  const cpu1 = process.cpuUsage(cpu0);
  const wallMs = performance.now() - wall0;
  const out1 = stdout.mark();
  const idle = {
    loads: loads - markLoads,
    reads: displayedSession.reads - markReads,
    probes: bar.probes - markProbes,
    barPaints: bar.paints - markPaints,
    writes: out1.writes - markOut.writes,
    bytes: out1.bytes - markOut.bytes,
    cpuRatio: (cpu1.user + cpu1.system) / 1_000 / wallMs,
  };

  // Keystroke-to-echo: one marker at a time, idle gap before each so the
  // follow loop is in its backed-off state when the key is typed.
  const echoMs: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    await sleep(600);
    const marker = `echo${["A", "B", "C", "D", "E"][i]}x`;
    const t0 = performance.now();
    stdin.type(marker);
    while (!stdout.text().includes(marker)) {
      if (performance.now() - t0 > 3_000) throw new Error(`station-perf: echo ${marker} never painted`);
      await sleep(1);
    }
    echoMs.push(performance.now() - t0);
  }

  stdin.type(Buffer.from([0x1c]));
  const code = await stationDone;
  expect(code).toBe(0);
  return { ...idle, echoMs };
}

function stats(values: number[]): { median: number; max: number } {
  const sorted = [...values].sort((a, b) => a - b);
  return { median: sorted[Math.floor(sorted.length / 2)]!, max: sorted[sorted.length - 1]! };
}

describe("#796 station idle CPU and keystroke latency budgets", () => {
  it("idle right panel: unchanged snapshots stop reloading and repainting, echo stays fast", async () => {
    const run = await runPerfStation(false);
    const echo = stats(run.echoMs);
    console.log(
      `STATION_PERF idle loads=${run.loads} reads=${run.reads} probes=${run.probes} ` +
      `barPaints=${run.barPaints} writes=${run.writes} bytes=${run.bytes} ` +
      `cpuRatio=${run.cpuRatio.toFixed(4)} echoMedianMs=${echo.median.toFixed(1)} echoMaxMs=${echo.max.toFixed(1)} ` +
      `echoAllMs=${run.echoMs.map((v) => v.toFixed(1)).join(",")}`,
    );
    // Base interval is 1 s: without the idle backoff the 10 s window loads ~10
    // times, and each unchanged load repaints the panel and the status bar.
    expect(run.loads, "idle snapshot loads in 10 s").toBeLessThanOrEqual(5);
    // Unchanged content must not reach the terminal again.
    expect(run.writes, "idle terminal writes in 10 s").toBeLessThanOrEqual(2);
    expect(run.barPaints, "idle status-bar paints in 10 s").toBeLessThanOrEqual(4);
    // Process CPU over the idle window (user+system over wall). Measured on this
    // fixture: 0.0103-0.0110 before the fix, 0.0055-0.0077 after it (the CI
    // runner sits at the high end), so the ceiling keeps a real margin both ways.
    expect(run.cpuRatio, "idle CPU ratio").toBeLessThan(0.009);
    // A keystroke wakes the follow loop instead of waiting out the idle pause.
    expect(echo.max, "worst keystroke-to-echo latency").toBeLessThan(120);
    expect(echo.median, "median keystroke-to-echo latency").toBeLessThan(60);
  }, 60_000);

  it("busy right panel: changing snapshots keep refreshing and painting", async () => {
    const run = await runPerfStation(true);
    const echo = stats(run.echoMs);
    console.log(
      `STATION_PERF busy loads=${run.loads} reads=${run.reads} probes=${run.probes} ` +
      `barPaints=${run.barPaints} writes=${run.writes} bytes=${run.bytes} ` +
      `cpuRatio=${run.cpuRatio.toFixed(4)} echoMedianMs=${echo.median.toFixed(1)} echoMaxMs=${echo.max.toFixed(1)} ` +
      `echoAllMs=${run.echoMs.map((v) => v.toFixed(1)).join(",")}`,
    );
    // Freshness guard: a panel whose content changes must not be starved.
    expect(run.loads, "busy snapshot loads in 10 s").toBeGreaterThanOrEqual(8);
    expect(run.writes, "busy terminal writes in 10 s").toBeGreaterThanOrEqual(5);
    expect(echo.max, "worst keystroke-to-echo latency (busy panel)").toBeLessThan(120);
  }, 60_000);

  it("refresher: unchanged loads back off deterministically, a change resets the cadence", async () => {
    let now = 0;
    let loads = 0;
    let updates = 0;
    let variant = 0;
    const refresher = new RightPanelSnapshotRefresher({
      now: () => now,
      minIntervalMs: 100,
      initialSnapshot: fixtureSnapshot("", 0),
      load: async () => {
        loads += 1;
        return fixtureSnapshot("", variant);
      },
      onUpdate: () => {
        updates += 1;
      },
    });
    await refresher.maybeRefresh(true);
    const afterFirst = loads;
    // Tick every 100 ms for 5 simulated seconds with unchanged content.
    for (let t = 0; t < 5_000; t += 100) {
      now += 100;
      await refresher.maybeRefresh();
    }
    const idleLoads = loads - afterFirst;
    console.log(`STATION_PERF refresher idleLoads5s=${idleLoads} idleEvents5s=${updates}`);
    // 50 ticks at the base interval: the backoff must stretch the cadence.
    expect(idleLoads, "unchanged loads over 5 s at 100 ms base").toBeLessThanOrEqual(10);
    // Every completed load is published: the load refreshed the station marks,
    // and the station is the one that skips an unchanged repaint.
    expect(updates, "published loads").toBe(loads);
    // A content change is picked up at the next due tick and the cadence
    // returns to the base interval at once.
    variant = 7;
    now += 1_000;
    await refresher.maybeRefresh();
    expect(refresher.getSnapshot().workspaces[0]?.sessions[0]?.label).toContain("v7");
    expect(updates, "published loads after the change").toBe(loads);
    const beforeTick = loads;
    now += 100;
    variant = 8;
    await refresher.maybeRefresh();
    expect(loads, "load one base interval after a change").toBeGreaterThan(beforeTick);
    refresher.dispose();
  });
});

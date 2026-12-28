import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import xtermMod from "@xterm/headless";
import { frameFromRetained } from "@sentropic/cluster-mesh/workstation/terminal";

import type { RemoteCliConfig } from "../config.js";
import { paneLaneIdentifiers } from "../pane-core/sessions.js";
import {
  finalizeOwnerStopIntent,
  loadRegistry,
  ownerStoppedRestartIdentity,
  recordOwnerStopIntent,
  type RegistryEntry,
} from "../registry.js";
import { readProcessStartTime } from "../proc-identity.js";
import type { DiscoveredSession } from "../restore-plan.js";
import type {
  NativeTerminalControllerIdentity,
  NativeTerminalControllerLease,
  NativeTerminalReplay,
  NativeTerminalSessionState,
} from "./host.js";
import { createNativeStatusBar } from "./op.js";
import { loadHeadlessTerminal } from "./headless-terminal.js";
import { NativeTerminalRemoteError, type NativePaneStopFence } from "./protocol.js";
import {
  buildRightPanelSnapshot,
  type RightPanelDecision,
  type RightPanelSessionStatus,
  type RightPanelSnapshot,
} from "./right-panel.js";
import {
  buildLiveRightPanelSnapshot,
  resolvePinnedRowsForGroup,
  sanitizeCachedSnapshot,
} from "./right-panel-snapshot.js";
import type { SessionViewStatusBar } from "./session-view.js";
import type { DraftRecoveryRecord } from "./draft-recovery-view.js";
import {
  runStation,
  type StationCliRequest,
  type StationCliResult,
  type StationDraftOutcome,
  type StationDraftRef,
  type StationEvent,
  type StationHostClient,
  type StationOptions,
  type StationPanelOptions,
  type StationRuntime,
  type StationSessionDraftStatus,
  type StationStatusBar,
} from "./station.js";
import { STATION_STATE_FILE_NAME, readStationState } from "./station-state.js";
import type { UnmanagedSessionProbe } from "./unmanaged-sessions.js";

/**
 * Hermetic default for every Harness snapshot: without an explicit probe
 * the snapshot scans the REAL host process table, so any agent CLI on
 * the machine running the suite (including the agent running it) leaks
 * in as an unmanaged live session and shifts rows, caps and prompts.
 * Tests of unmanaged rows inject their own probe.
 */
const NO_UNMANAGED_PROBE: UnmanagedSessionProbe = {
  listProcesses: () => [],
  readUid: () => undefined,
  readCwd: () => undefined,
};

const XtermTerminal = (
  (xtermMod as unknown as { default?: typeof xtermMod }).default ?? xtermMod
).Terminal;
type HeadlessTerm = InstanceType<typeof XtermTerminal>;

async function writeTerm(term: HeadlessTerm, data: string): Promise<void> {
  if (data.length === 0) return;
  await new Promise<void>((resolve) => term.write(data, resolve));
}

// ---------------------------------------------------------------------------
// Fake fleet: several owner hosts, each with its own sessions and lease table.
// It mirrors the host contract the station relies on (nt/host.ts): one
// controller per session, epoch-fenced leases, leases dropped on disconnect.
// ---------------------------------------------------------------------------

const remoteError = (message: string): NativeTerminalRemoteError =>
  new NativeTerminalRemoteError({ code: "operation-failed", message });

class FakeSession {
  readonly id: string;
  readonly host: FakeHost;
  incarnation = "inc-1";
  pid = 4242;
  /** S2 D1 designation: the facet and foreground group the host publishes. */
  facet: "shell" | "cli" | "other" | "unknown" | undefined;
  foregroundProcessGroup: number | null | undefined;
  status: NativeTerminalSessionState["status"] = "running";
  exit: NativeTerminalSessionState["exit"] = null;
  stopSignal: string | null = null;
  controllerId: string | null = null;
  controllerEpoch = 0;
  controller: NativeTerminalControllerIdentity | null = null;
  lastHumanActivityAt: number | null = null;
  manualPin: boolean | undefined;
  readonly chunks: Array<{ seq: number; data: string }> = [];
  latestSeq = 0;
  /** Bytes that reached the PTY, in order. */
  readonly writes: string[] = [];
  readonly resizes: Array<{ cols: number; rows: number }> = [];
  acquireRequests = 0;

  constructor(host: FakeHost, id: string) {
    this.host = host;
    this.id = id;
  }

  emit(data: string): void {
    this.latestSeq += 1;
    this.chunks.push({ seq: this.latestSeq, data });
  }

  /** Another terminal takes (or holds) the controller of this session. */
  controlElsewhere(identity: { pid: number | null; tty: string }): NativeTerminalControllerLease {
    this.controllerEpoch += 1;
    this.controllerId = `elsewhere-${this.controllerEpoch}`;
    this.controller = { ...identity, since: "2026-11-21T08:00:00.000Z" };
    return this.leaseFor(this.controllerId);
  }

  releaseElsewhere(): void {
    this.controllerEpoch += 1;
    this.controllerId = null;
    this.controller = null;
  }

  end(exitCode: number): void {
    this.status = "exited";
    this.exit = { exitCode, signal: null } as NativeTerminalSessionState["exit"];
    this.controllerEpoch += 1;
    this.controllerId = null;
    this.controller = null;
  }

  leaseFor(controllerId: string): NativeTerminalControllerLease {
    return {
      role: "controller",
      id: this.id,
      generation: this.host.generation,
      incarnation: this.incarnation,
      controllerId,
      epoch: this.controllerEpoch,
    };
  }

  state(): NativeTerminalSessionState {
    return {
      id: this.id,
      generation: this.host.generation,
      incarnation: this.incarnation,
      pid: this.pid,
      status: this.status,
      latestSeq: this.latestSeq,
      exit: this.exit,
      stopSignal: this.stopSignal,
      controlled: this.controllerId !== null,
      ...(this.status === "exited" ? { processGroupEmpty: true } : {}),
      controllerEpoch: this.controllerEpoch,
      controller: this.controller,
      lastHumanActivityAt: this.lastHumanActivityAt,
      ...(this.manualPin !== undefined ? { manualPin: this.manualPin } : {}),
      ...(this.facet !== undefined
        ? {
            applicationFacet: this.facet,
            applicationIncarnation: this.incarnation,
            foregroundProcessGroup: this.foregroundProcessGroup ?? null,
            foregroundRevision: 0,
          }
        : {}),
    } as NativeTerminalSessionState;
  }
}

type FakeHostHooks = {
  beforeAcquire?: (session: FakeSession) => void | Promise<void>;
  beforeWrite?: (session: FakeSession, data: string) => void | Promise<void>;
  beforeRead?: (session: FakeSession, afterSeq: number) => void | Promise<void>;
  beforeState?: (id: string) => void | Promise<void>;
};

/**
 * INJ test double (r4 §3, plans 05/06): the host-side composer broker, its
 * vault and the manual pin. It is NOT the host implementation: it only gives
 * the station something to call and something to display. A session is either
 * "qualified" (the test adapter: a cooperative composer) or has no adapter.
 */
class FakeBroker {
  readonly host: FakeHost;
  readonly adapters = new Map<string, "qualified">();
  /** Composer content of each cooperative session (what the human typed). */
  readonly composer = new Map<string, string>();
  readonly accepted: Array<{ sessionId: string; text: string }> = [];
  readonly deposits: Array<{ sessionId: string; text: string; outcome: string }> = [];
  readonly status = new Map<string, StationSessionDraftStatus>();
  /** S2: dynamic draft status consulted before the static map (D-guard tests). */
  statusFn: ((sessionId: string) => StationSessionDraftStatus | undefined) | undefined;
  readonly vault = new Map<string, Uint8Array>();
  readonly pinCalls: Array<{ sessionId: string; incarnation: string; manualPin: boolean }> = [];
  readonly replaceCalls: StationDraftRef[] = [];
  readonly deleteCalls: StationDraftRef[] = [];
  /** Automatic bytes written to a PTY: must stay empty (zero D message on PTY). */
  readonly automaticPtyBytes: string[] = [];
  replaceOutcome: (ref: StationDraftRef) => StationDraftOutcome | Promise<StationDraftOutcome> =
    () => ({ ok: true });
  deleteOutcome: (ref: StationDraftRef) => StationDraftOutcome = () => ({ ok: true });
  quietWindowMs = 4_000;

  constructor(host: FakeHost) {
    this.host = host;
  }

  static key(ref: StationDraftRef): string {
    return `${ref.sessionId}/${ref.applicationIncarnation}/${ref.requestId}`;
  }

  /** An automatic message (wake, drive) reaches the broker for this session. */
  deposit(sessionId: string, text: string): string {
    const session = this.host.sessions.get(sessionId)!;
    const record = (outcome: string): string => {
      this.deposits.push({ sessionId, text, outcome });
      return outcome;
    };
    const refuse = (refusal: string): string => {
      this.status.set(sessionId, { ...this.status.get(sessionId), refusal, submission: "refused" });
      return record(refusal);
    };
    // P0 admission: pin, adapter, quiet human window.
    if (session.manualPin === true) return refuse("refused-manual-pin");
    if (!this.adapters.has(sessionId)) return refuse("refused-no-draft-adapter");
    const at = session.lastHumanActivityAt;
    if (at !== null && this.host.now() - at < this.quietWindowMs) return record("deferred-recent-human");
    // P1–P6 on the cooperative composer: save D0, submit once, restore D0.
    const d0 = this.composer.get(sessionId) ?? "";
    this.accepted.push({ sessionId, text });
    this.composer.set(sessionId, d0);
    this.status.set(sessionId, { submission: "submitted" });
    return record("submitted");
  }
}

class FakeHost {
  readonly socketPath: string;
  generation: string;
  hostPid = 7000;
  /** INJ L2 host: the ping carries `composerBrokerVersion: 1`. */
  composerBrokerVersion: unknown;
  /** S2 D1: the ping carries `softRespawn` when the host can respawn in place. */
  softRespawn: boolean | undefined;
  /** INJ double; present only on a "new host" fixture. */
  broker: FakeBroker | undefined;
  readonly sessions = new Map<string, FakeSession>();
  readonly clients = new Set<FakeClient>();
  hooks: FakeHostHooks = {};
  snapshot?: StationHostClient["snapshot"];
  readHistory?: StationHostClient["readHistory"];
  onPaneStop?: (fence: NativePaneStopFence) => void;
  /** Fails every request of every connection (host muted or restarting). */
  down = false;
  connects = 0;
  /** Lease-relevant operations in the order the host served them. */
  readonly log: string[] = [];
  now: () => number = () => 0;

  constructor(socketPath: string, generation: string) {
    this.socketPath = socketPath;
    this.generation = generation;
  }

  add(id: string): FakeSession {
    const session = new FakeSession(this, id);
    this.sessions.set(id, session);
    return session;
  }

  /** The host process is replaced: every lease dies, sessions get a new generation. */
  restart(generation: string): void {
    for (const client of this.clients) client.sever();
    this.clients.clear();
    this.generation = generation;
    for (const session of this.sessions.values()) {
      session.controllerEpoch += 1;
      session.controllerId = null;
      session.controller = null;
    }
  }

  connect(): FakeClient {
    if (this.down) {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    }
    this.connects += 1;
    const client = new FakeClient(this);
    (client as any).zzStack = new Error('zz').stack;

    this.clients.add(client);
    return client;
  }
}

class FakeClient implements StationHostClient {
  readonly host: FakeHost;
  readonly held = new Map<string, NativeTerminalControllerLease>();
  closed = false;
  severed = false;
  // INJ port: absent on a host without the broker, as on every host today.
  setManualPin?: StationHostClient["setManualPin"];
  draftStatus?: StationHostClient["draftStatus"];
  readDraft?: StationHostClient["readDraft"];
  replaceDraft?: StationHostClient["replaceDraft"];
  deleteDraft?: StationHostClient["deleteDraft"];
  stopPaneIfCurrent?: (fence: NativePaneStopFence) => Promise<NativeTerminalSessionState>;
  stopIfIncarnation?: () => Promise<NativeTerminalSessionState>;
  snapshot?: StationHostClient["snapshot"];
  readHistory?: StationHostClient["readHistory"];

  constructor(host: FakeHost) {
    this.host = host;
    this.snapshot = host.snapshot;
    this.readHistory = host.readHistory;
    if (host.onPaneStop !== undefined) {
      this.stopPaneIfCurrent = async (fence) => {
        this.#guard();
        host.onPaneStop?.(fence);
        return this.#session(fence.id).state();
      };
      this.stopIfIncarnation = async () => {
        throw new Error("unexpected escalation in station test");
      };
    }
    const broker = host.broker;
    if (!broker) return;
    this.setManualPin = async (request) => {
      this.#guard();
      broker.pinCalls.push(request);
      const session = this.#session(request.sessionId);
      if (request.incarnation !== session.incarnation) {
        throw remoteError("stale terminal session incarnation");
      }
      // Durable before the acknowledgement, then published in the session state.
      session.manualPin = request.manualPin;
      return { manualPin: request.manualPin };
    };
    this.draftStatus = async (sessionIds) => {
      this.#guard();
      return Object.fromEntries(
        sessionIds.flatMap((id) => {
          const status = broker.statusFn?.(id) ?? broker.status.get(id);
          return status ? [[id, status] as const] : [];
        }),
      );
    };
    this.readDraft = async (ref) => {
      this.#guard();
      return broker.vault.get(FakeBroker.key(ref));
    };
    this.replaceDraft = async (ref) => {
      this.#guard();
      broker.replaceCalls.push(ref);
      return broker.replaceOutcome(ref);
    };
    this.deleteDraft = async (ref) => {
      this.#guard();
      broker.deleteCalls.push(ref);
      return broker.deleteOutcome(ref);
    };
  }

  sever(): void {
    this.severed = true;
    this.held.clear();
  }

  #guard(): void {
    if (this.closed) throw new Error("terminal host client is closed");
    if (this.severed || this.host.down) throw new Error("terminal host connection closed");
  }

  #session(id: string): FakeSession {
    const session = this.host.sessions.get(id);
    if (!session) throw remoteError(`unknown terminal session: ${id}`);
    return session;
  }

  #requireLease(lease: NativeTerminalControllerLease): FakeSession {
    const session = this.#session(lease.id);
    if (
      lease.generation !== this.host.generation ||
      lease.incarnation !== session.incarnation ||
      lease.epoch !== session.controllerEpoch ||
      lease.controllerId !== session.controllerId
    ) {
      throw remoteError("stale terminal controller lease");
    }
    return session;
  }

  async ping() {
    this.#guard();
    return {
      generation: this.host.generation,
      hostPid: this.host.hostPid,
      protocolVersion: 1 as const,
      ...(this.snapshot !== undefined ? { screenSnapshot: true } : {}),
      ...(this.host.composerBrokerVersion !== undefined
        ? { composerBrokerVersion: this.host.composerBrokerVersion }
        : {}),
      ...(this.host.softRespawn !== undefined ? { softRespawn: this.host.softRespawn } : {}),
    };
  }

  async list() {
    this.#guard();
    return [...this.host.sessions.values()].map((session) => session.state());
  }

  async state(id: string) {
    await this.host.hooks.beforeState?.(id);
    this.#guard();
    return this.#session(id).state();
  }

  async readOutput(id: string, afterSeq: number): Promise<NativeTerminalReplay> {
    this.#guard();
    const session = this.#session(id);
    await this.host.hooks.beforeRead?.(session, afterSeq);
    this.#guard();
    return {
      generation: this.host.generation,
      incarnation: session.incarnation,
      chunks: session.chunks.filter((chunk) => chunk.seq > afterSeq),
      gap: null,
      latestSeq: session.latestSeq,
      state: session.state(),
    } as NativeTerminalReplay;
  }

  async acquireController(
    id: string,
    controllerId: string,
    _activity: "human" | "automation" = "human",
    options: { takeover?: boolean; passive?: boolean; terminalResponder?: boolean; pid?: number; tty?: string } = {},
  ): Promise<NativeTerminalControllerLease> {
    this.#guard();
    const session = this.#session(id);
    session.acquireRequests += 1;
    await this.host.hooks.beforeAcquire?.(session);
    this.#guard();
    if (session.status !== "running") throw remoteError(`terminal session is not running: ${id}`);
    if (session.controllerId !== null && options.takeover !== true) {
      const holder = session.controller;
      throw remoteError(
        `terminal session already has a controller: ${id}; pid=${holder?.pid ?? "unknown"} tty=${holder?.tty ?? "unknown"} since=${holder?.since ?? "unknown"}; use h2a attach ${id.replace(/^h2a-/, "")} --takeover to detach it`,
      );
    }
    session.controllerEpoch += 1;
    session.controllerId = controllerId;
    session.controller = {
      pid: options.pid ?? null,
      tty: options.tty ?? "unknown",
      since: "2026-11-21T08:00:00.000Z",
    };
    session.lastHumanActivityAt = this.host.now();
    const lease = session.leaseFor(controllerId);
    this.held.set(id, lease);
    this.host.log.push(`acquire:${id}${options.takeover ? ":takeover" : ""}`);
    return lease;
  }

  /** The legacy automation path (`op drive`): the 4 s human-activity lease. */
  async acquireAutomationControllerIfNoRecentHuman(
    id: string,
    controllerId: string,
    activityWindowMs: number,
  ): Promise<NativeTerminalControllerLease> {
    this.#guard();
    const session = this.#session(id);
    if (session.controllerId !== null) {
      throw remoteError(`terminal session already has a controller: ${id}`);
    }
    const at = session.lastHumanActivityAt;
    if (at !== null && this.host.now() - at < activityWindowMs) {
      throw remoteError(`terminal session has recent human activity: ${id}`);
    }
    session.controllerEpoch += 1;
    session.controllerId = controllerId;
    session.controller = { pid: null, tty: "unknown", since: "2026-11-21T08:00:00.000Z" };
    const lease = session.leaseFor(controllerId);
    this.held.set(id, lease);
    return lease;
  }

  async releaseController(lease: NativeTerminalControllerLease) {
    this.#guard();
    const session = this.#requireLease(lease);
    session.lastHumanActivityAt = this.host.now();
    session.controllerEpoch += 1;
    session.controllerId = null;
    session.controller = null;
    this.held.delete(lease.id);
    this.host.log.push(`release:${lease.id}`);
    return {
      id: session.id,
      generation: this.host.generation,
      incarnation: session.incarnation,
      controllerEpoch: session.controllerEpoch,
    };
  }

  async write(lease: NativeTerminalControllerLease, data: string): Promise<void> {
    this.#guard();
    const session = this.#requireLease(lease);
    await this.host.hooks.beforeWrite?.(session, data);
    this.#guard();
    this.#requireLease(lease);
    session.lastHumanActivityAt = this.host.now();
    session.writes.push(data);
    // A cooperative composer receives the human input as its draft.
    const broker = this.host.broker;
    if (broker?.adapters.has(lease.id)) {
      broker.composer.set(lease.id, (broker.composer.get(lease.id) ?? "") + data);
    }
    this.host.log.push(`write:${lease.id}`);
  }

  async resize(lease: NativeTerminalControllerLease, cols: number, rows: number): Promise<void> {
    this.#guard();
    const session = this.#requireLease(lease);
    session.resizes.push({ cols, rows });
    this.host.log.push(`resize:${lease.id}`);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.host.clients.delete(this);
    // The host drops every lease of a disconnected client (nt/server.ts).
    for (const lease of this.held.values()) {
      const session = this.host.sessions.get(lease.id);
      if (
        session &&
        session.controllerId === lease.controllerId &&
        session.controllerEpoch === lease.epoch
      ) {
        session.controllerEpoch += 1;
        session.controllerId = null;
        session.controller = null;
      }
    }
    this.held.clear();
  }
}

class FakeFleet {
  readonly hosts = new Map<string, FakeHost>();

  host(socketPath: string, generation = `gen-${socketPath}`): FakeHost {
    let host = this.hosts.get(socketPath);
    if (!host) {
      host = new FakeHost(socketPath, generation);
      this.hosts.set(socketPath, host);
    }
    return host;
  }

  session(id: string): FakeSession {
    for (const host of this.hosts.values()) {
      const session = host.sessions.get(id);
      if (session) return session;
    }
    throw new Error(`no fake session ${id}`);
  }

  all(): FakeSession[] {
    return [...this.hosts.values()].flatMap((host) => [...host.sessions.values()]);
  }
}

// ---------------------------------------------------------------------------
// Terminal fakes and the harness.
// ---------------------------------------------------------------------------

class FakeInput extends EventEmitter {
  isTTY: boolean;
  isRaw = false;
  readonly resume = vi.fn();
  readonly pause = vi.fn();
  readonly setRawMode = vi.fn((raw: boolean) => {
    this.isRaw = raw;
  });

  constructor(isTTY: boolean) {
    super();
    this.isTTY = isTTY;
  }

  type(data: string | Buffer): void {
    this.emit("data", Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
  }
}

class FakeOutput {
  columns: number;
  rows: number;
  isTTY: boolean;
  readonly chunks: string[] = [];
  /** Simulated terminal side: observes every write (to answer the sentinel…). */
  onWrite: ((chunk: string) => void) | undefined;

  constructor(columns: number, rows: number, isTTY: boolean) {
    this.columns = columns;
    this.rows = rows;
    this.isTTY = isTTY;
  }

  /** Receipts and writes in the order they happened (receipt-before-mode proofs). */
  readonly timeline: Array<{ kind: "write" | "receipt"; data: string }> = [];

  write(chunk: string): boolean {
    this.chunks.push(String(chunk));
    this.timeline.push({ kind: "write", data: String(chunk) });
    this.onWrite?.(String(chunk));
    return true;
  }

  text(): string {
    return this.chunks.join("");
  }

  mark(): number {
    return this.chunks.length;
  }

  since(mark: number): string {
    return this.chunks.slice(mark).join("");
  }
}

/** A status bar that reserves nothing: the plain fake for lease/input tests. */
class PlainStatusBar implements StationStatusBar {
  readonly #stdout: FakeOutput;
  constructor(stdout: FakeOutput) {
    this.#stdout = stdout;
  }
  childRows(): number | undefined {
    return this.#stdout.rows;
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
// Compile-time check: the plain bar is a valid session-view bar.
const _plainIsViewBar: (bar: PlainStatusBar) => SessionViewStatusBar = (bar) => bar;
void _plainIsViewBar;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

type FixtureSession = {
  id: string;
  project: string;
  label: string;
  host: string;
  mtime: number;
  /** S2: registry conversation id (absent ⇒ the conversation is unresolved). */
  convId?: string;
  /** S2: CLI profile of the registry row (default `claude`). */
  tool?: string;
  /** S2: registry kind of the row (default `local-native`). */
  kind?: "local-native" | "local-tmux" | "local";
};

/** 3 configured groups + `other`, 7 live sessions, 2 owner hosts (S1.1). */
const FIXTURE_SESSIONS: readonly FixtureSession[] = [
  { id: "h2a-conductor", project: "h2a", label: "conductor", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
  { id: "h2a-api", project: "h2a", label: "api", host: "/fake/host-1.sock", mtime: 1_700_000_900_000 },
  { id: "h2a-tracker", project: "track", label: "tracker", host: "/fake/host-1.sock", mtime: 1_700_000_300_000 },
  { id: "h2a-spec", project: "site", label: "spec", host: "/fake/host-1.sock", mtime: 1_700_000_400_000 },
  { id: "h2a-guide", project: "site", label: "guide", host: "/fake/host-2.sock", mtime: 1_700_000_200_000 },
  { id: "h2a-probe", project: "lab", label: "probe", host: "/fake/host-2.sock", mtime: 1_700_000_500_000 },
  { id: "h2a-scratch", project: "misc", label: "scratch", host: "/fake/host-2.sock", mtime: 1_700_000_600_000 },
];

const FIXTURE_CONFIG: RemoteCliConfig = {
  layout: {
    maxPerWindow: 12,
    sharedWindows: 2,
    groups: [
      { title: "core", projects: ["h2a", "track"] },
      { title: "docs", projects: ["site"] },
      { title: "lab", projects: ["lab"] },
    ],
  },
};

type HarnessOptions = {
  columns?: number;
  rows?: number;
  tty?: boolean;
  /** Reuse an existing fictitious home directory across station reopen. */
  home?: string;
  /** Raw content of the persisted station state, or absent. */
  state?: string;
  /** INJ L2 hosts answer the ping with `composerBrokerVersion: 1`. */
  brokerProtected?: boolean;
  sessions?: readonly FixtureSession[];
  /** Extra registry rows without a live host session (dead before S2). */
  deadSessions?: readonly FixtureSession[];
  /** S2: transcript-scan reader injected into the snapshot options. */
  scanReader?: (maxAgeMs: number, home: string) => DiscoveredSession[];
  unmanagedProbe?: UnmanagedSessionProbe;
  /** S2: layout config for the station snapshots (default `FIXTURE_CONFIG`). */
  layoutConfig?: RemoteCliConfig;
  statusBar?: (stdout: FakeOutput, sessionId: string) => StationStatusBar;
  station?: Partial<StationOptions>;
  /** Panel width option; `"auto"` passes none (the station sizes the panel). */
  panelWidth?: number | "auto";
  /** Extra panel options: an injected snapshot loader, the panel environment. */
  panel?: Pick<StationPanelOptions, "env" | "loadSnapshot">;
  /** L1: optional persistence hook override for portfolio open/close clicks. */
  setPortfolioOpen?: (title: string, open: boolean) => void;
};

type Step = (h: Harness) => void;

/** True while a file-system request of this process is still in flight. */
function fileReadsInFlight(): boolean {
  return process.getActiveResourcesInfo().some((resource) => resource.startsWith("FSReq"));
}

class Harness {
  readonly fleet = new FakeFleet();
  readonly stdin: FakeInput;
  readonly stdout: FakeOutput;
  readonly events: StationEvent[] = [];
  readonly receipts: string[] = [];
  readonly statePath: string;
  readonly home: string;
  now = 1_000;
  resizeListener: (() => void) | undefined;
  terminateListener: (() => void) | undefined;
  readonly #steps: Step[] = [];
  #ticks = 0;
  #held: Array<{ match: (ms: number) => boolean; waiters: Array<() => void> }> = [];
  readonly #options: HarnessOptions;
  autoDetach = true;
  /** Every `delay(ms)` the station asked for, in order. */
  readonly delays: number[] = [];
  readonly listeners: Array<(event: StationEvent) => void> = [];
  /** Tab the panel cursor is on, as the harness drives it. */
  panelTab = 0;
  /** Copy fix: texts handed to the local clipboard port. */
  readonly copied: string[] = [];
  /** Copy fix: primary selection returned to a middle click. */
  primary: string | undefined;
  /** Link fix: URLs handed to the opener port (stubbed: nothing is opened). */
  readonly opened: string[] = [];
  /** S2: every `execH2a` call the station made, in order. */
  readonly execCalls: StationCliRequest[] = [];
  /** S2: issue of the next `execH2a` calls (settled per call, in order). */
  execOutcomes: StationCliResult[] = [];
  /** S2: default issue when `execOutcomes` runs dry. */
  execDefaultOutcome: StationCliResult = { ok: true, stdout: "{}" };
  /** S2: gate awaited before each `execH2a` call settles (ordering tests). */
  execGate: ((request: StationCliRequest) => Promise<void> | void) | undefined;

  constructor(options: HarnessOptions = {}) {
    this.#options = options;
    const tty = options.tty ?? false;
    this.stdin = new FakeInput(tty);
    this.stdout = new FakeOutput(options.columns ?? 160, options.rows ?? 40, tty);
    this.home = options.home ?? mkdtempSync(join(tmpdir(), "h2a-station-"));
    if (options.home === undefined) tempDirs.push(this.home);
    this.statePath = join(this.home, "config", STATION_STATE_FILE_NAME);
    if (options.state !== undefined) {
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, options.state);
    }
    const sessions = options.sessions ?? FIXTURE_SESSIONS;
    const entries: RegistryEntry[] = [];
    for (const fixture of [...sessions, ...(options.deadSessions ?? [])]) {
      const cwd = join(this.home, "src", fixture.project);
      mkdirSync(cwd, { recursive: true });
      entries.push({
        id: fixture.id,
        tool: fixture.tool ?? "claude",
        kind: fixture.kind ?? "local-native",
        cwd,
        label: fixture.label,
        tmuxSession: fixture.id,
        source: "run",
        sessionClass: "human",
        ...(fixture.convId !== undefined ? { convId: fixture.convId } : {}),
        lastSeenAt: new Date(fixture.mtime).toISOString(),
        enrolledAt: new Date(fixture.mtime).toISOString(),
      } as RegistryEntry);
    }
    for (const fixture of sessions) {
      const host = this.fleet.host(fixture.host);
      host.now = () => this.now;
      if (options.brokerProtected) {
        host.composerBrokerVersion = 1;
        host.broker ??= new FakeBroker(host);
      }
      host.add(fixture.id).emit(`${fixture.label} ready\r\n`);
    }
    if (options.home === undefined) {
      mkdirSync(join(this.home, ".h2a", "presence"), { recursive: true });
      writeFileSync(
        join(this.home, "registry.json"),
        JSON.stringify({ version: 1, entries }, null, 2),
      );
    }
  }

  /** Queue a step: one runs each time the station reaches its idle pause. */
  step(...steps: Step[]): this {
    this.#steps.push(...steps);
    return this;
  }

  /**
   * A step that waits, one idle tick at a time (bounded), until `ready` holds.
   * The panel now hydrates its portfolios asynchronously (ARCH §1 L3.2,
   * progressive and non-blocking reads): a fixed count of ticks no longer
   * says when a fresh snapshot is in. The wait never relaxes what follows.
   */
  waitUntil(ready: (h: Harness) => boolean, what: string, maxTicks = 400): Step {
    let left = maxTicks;
    const step: Step = (h) => {
      if (ready(h)) return;
      left -= 1;
      if (left <= 0) throw new Error(`station harness: still waiting for ${what}`);
      this.#steps.unshift(step);
    };
    return step;
  }

  /** Hold every `delay(ms)` matching the predicate until `releaseHeld()`. */
  holdDelays(match: (ms: number) => boolean): { release(): void; waiting(): number } {
    const entry = { match, waiters: [] as Array<() => void> };
    this.#held.push(entry);
    return {
      release: () => {
        this.#held = this.#held.filter((candidate) => candidate !== entry);
        for (const waiter of entry.waiters.splice(0)) waiter();
      },
      waiting: () => entry.waiters.length,
    };
  }

  runtime(): StationRuntime {
    return {
      stdin: this.stdin as unknown as NodeJS.ReadStream,
      stdout: this.stdout as unknown as NodeJS.WriteStream,
      now: () => this.now,
      delay: async (ms) => {
        this.delays.push(ms);
        const held = this.#held.find((entry) => entry.match(ms));
        if (held) {
          await new Promise<void>((resolve) => held.waiters.push(resolve));
          return;
        }
        this.now += ms;
        // A real delay is a timer: everything already queued (input pump,
        // pending writes) settles before the station resumes.
        await new Promise<void>((resolve) => setImmediate(resolve));
        // The panel now hydrates with asynchronous file reads (ARCH §1 L3.2,
        // non-blocking reads): like a real timer, the delay lets the reads
        // already in flight land first (bounded).
        for (let i = 0; i < 2_000 && fileReadsInFlight(); i += 1) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      },
      onResize: (listener) => {
        this.resizeListener = listener;
      },
      offResize: () => {
        this.resizeListener = undefined;
      },
      onTerminate: (listener) => {
        this.terminateListener = listener;
      },
      offTerminate: () => {
        this.terminateListener = undefined;
      },
      saveTerminalReset: (sequence) => {
        this.receipts.push(sequence);
        this.stdout.timeline.push({ kind: "receipt", data: sequence });
      },
      endpoints: () => [...this.fleet.hosts.keys(), ...this.absentEndpoints],
      ...(this.#options.setPortfolioOpen !== undefined
        ? { setPortfolioOpen: this.#options.setPortfolioOpen }
        : {}),
      ...(this.proveAbsent ? { proveAbsent: this.proveAbsent } : {}),
      copyToClipboard: (text) => {
        this.copied.push(text);
      },
      readPrimarySelection: async () => this.primary,
      openLink: (url) => {
        this.opened.push(url);
        return true;
      },
      execH2a: async (request: StationCliRequest) => {
        this.execCalls.push(request);
        await this.execGate?.(request);
        const outcome = this.execOutcomes.length > 0 ? this.execOutcomes.shift()! : this.execDefaultOutcome;
        // Like a detached child, the issue settles after the input pump ran.
        await new Promise<void>((resolve) => setImmediate(resolve));
        return outcome;
      },
      connect: async (socketPath) => {
        const host = this.fleet.hosts.get(socketPath);
        if (!host) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        const client = host.connect();
        // A connection can take time to establish: the gate lets a test hold it.
        await this.connectGate?.(socketPath);
        return client;
      },
    };
  }

  options(): StationOptions {
    return {
      createStatusBar: (sessionId) =>
        this.#options.statusBar?.(this.stdout, sessionId) ?? new PlainStatusBar(this.stdout),
      statePath: this.statePath,
      locale: "en",
      tty: "/dev/pts/9",
      pid: 9001,
      panel: {
        ...(this.#options.panelWidth === "auto"
          ? {}
          : { width: this.#options.panelWidth ?? 32 }),
        refreshIntervalMs: 1_000,
        snapshotOptions: {
          home: this.home,
          config: this.#options.layoutConfig ?? FIXTURE_CONFIG,
          registryPath: join(this.home, "registry.json"),
          h2aRoot: join(this.home, ".h2a"),
          env: {},
          trackSources: [],
          // The station provides the scan cache; tests inject the reader.
          ...(this.#options.scanReader !== undefined
            ? { scanReader: this.#options.scanReader }
            : {}),
          unmanagedProbe: this.#options.unmanagedProbe ?? NO_UNMANAGED_PROBE,
        },
        ...this.#options.panel,
      },
      onEvent: (event) => {
        this.events.push(event);
        for (const listener of this.listeners) listener(event);
        if (event.type === "displayed") {
          const tabs = this.lastSnapshot().workspaces.map((workspace) => workspace.title);
          const tab = tabs.indexOf(event.tab ?? "");
          if (tab >= 0) this.panelTab = tab;
        }
        if (event.type === "idle") this.#onIdle();
      },
      ...this.#options.station,
    };
  }

  #onIdle(): void {
    this.#ticks += 1;
    if (this.#ticks > 5_000) {
      this.stdin.type(Buffer.from([0x1c]));
      throw new Error("station harness: too many idle ticks (station did not end)");
    }
    const step = this.#steps.shift();
    if (step) {
      try {
        step(this);
      } catch (error) {
        // A failed assertion inside a step fails the test: close and rethrow.
        this.stepError ??= error;
        this.#steps.length = 0;
        this.stdin.type(Buffer.from([0x1c]));
      }
      return;
    }
    if (this.autoDetach) this.stdin.type(Buffer.from([0x1c]));
  }

  stepError: unknown;
  connectGate: ((socketPath: string) => Promise<void>) | undefined;
  /** Known endpoints with no host behind them (the unused socket generation). */
  absentEndpoints: string[] = [];
  proveAbsent: ((socketPath: string, failure: unknown) => Promise<boolean>) | undefined;
  /** Runs once the station returned, before the clean-exit invariant. */
  afterStation: (() => void | Promise<void>) | undefined;

  /** Connections of the station still open (a leak keeps the process alive). */
  openConnections(): number {
    return [...this.fleet.hosts.values()].reduce(
      (count, host) => count + [...host.clients].filter((client) => !client.closed).length,
      0,
    );
  }

  async run(): Promise<number> {
    const code = await runStation(this.runtime(), this.options());
    if (this.stepError !== undefined) throw this.stepError;
    await this.afterStation?.();
    // Let every promise the station left behind settle, then check the
    // invariant of a clean exit: no host connection stays open.
    for (let i = 0; i < 5; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));

    for (const host of this.fleet.hosts.values()) for (const c of host.clients) if (!c.closed) console.log("ZZOPEN", (c as any).zzStack);
    expect(this.openConnections(), "host connections left open by the station").toBe(0);
    return code;
  }

  // --- driving helpers -------------------------------------------------------

  /** Click an empty panel cell: the panel takes the keyboard, nothing else. */
  focusPanel(): void {
    // The panel sits on the left by default (ARCH r4 §3 L4): its title row
    // (« Portefeuilles ») carries no action, whatever the tree holds.
    const x = 1;
    const y = 1;
    this.stdin.type(`\x1b[<0;${x};${y}M`);
    this.stdin.type(`\x1b[<0;${x};${y}m`);
  }

  /** Activate a session from the panel: focus, Tab to its tab, its digit. */
  activate(sessionId: string): void {
    const workspaces = this.lastSnapshot().workspaces;
    const tab = workspaces.findIndex((workspace) =>
      workspace.sessions.some((session) => session.id === sessionId),
    );
    if (tab < 0) throw new Error(`session ${sessionId} is not listed`);
    const row = workspaces[tab]!.sessions.findIndex((session) => session.id === sessionId);
    this.focusPanel();
    const count = workspaces.length;
    for (let i = 0; i < (tab - this.panelTab + count) % count; i += 1) this.stdin.type("\t");
    this.panelTab = tab;
    this.stdin.type(String(row + 1));
  }

  /**
   * Put the panel cursor on a session row (keyboard only).
   *
   * The panel is a tree (ARCH r4 §3 L4, owner decision on the hierarchy):
   * portfolio > workspace > agent > extra rows, and every row except a
   * portfolio note is a cursor stop. The cursor goes up to the first row, then
   * down through the painted tree to the session's agent row. A selected agent
   * shows its `whenSelected` rows, and the cursor walks through them too.
   */
  selectRow(sessionId: string): void {
    const target = this.row(sessionId);
    this.walkTo((_text, agent) => agent?.id === target.id, `session ${sessionId}`);
  }

  /**
   * Put the panel cursor on the first tree row matched (keyboard only): up to
   * the first row, then down one stop per row, `whenSelected` rows of each
   * agent passed included (they open under it as the cursor goes by).
   */
  walkTo(
    match: (text: string, agent: RightPanelSnapshot["workspaces"][number]["sessions"][number] | undefined) => boolean,
    what: string,
  ): void {
    const sessions = this.lastSnapshot().workspaces.flatMap((workspace) => workspace.sessions);
    const agentOf = (text: string) =>
      sessions.find((session) =>
        new RegExp(`^\\s*(?:[▾▸] )?${escapeRegExp(session.label)}(?=\\s|$|\\[|…)`).test(text),
      );
    const sameExtra = (text: string, extraText: string): boolean => {
      const shown = text.trim();
      if (shown === extraText.trim()) return true;
      return shown.endsWith("…") && extraText.trim().startsWith(shown.slice(0, -1));
    };
    const tree = panelTreeRows(this);
    let stops = 0;
    let reached = false;
    for (let i = 0; i < tree.length && !reached; i += 1) {
      const text = tree[i]!;
      if (/^\s*(…|\(vide\)|! indisponible)/.test(text)) continue; // portfolio notes
      const agent = agentOf(text);
      if (match(text, agent)) {
        reached = true;
        break;
      }
      stops += 1;
      if (agent) {
        // Its `whenSelected` rows open under it when the cursor passes; the
        // ones painted now (it is the selected row) are not counted twice.
        const extras = (agent.extraRows ?? []).filter((extra) => extra.whenSelected === true);
        stops += extras.length;
        let next = i + 1;
        while (next < tree.length && extras.some((extra) => sameExtra(tree[next]!, extra.text))) next += 1;
        i = next - 1;
      }
    }
    if (!reached) throw new Error(`${what} is not painted in the panel tree: ${JSON.stringify(tree)}`);
    this.focusPanel();
    for (let i = 0; i < tree.length + 40; i += 1) this.stdin.type("k");
    for (let i = 0; i < stops; i += 1) this.stdin.type("j");
  }

  /** Rows listed under a session whatever the cursor (states, not gestures). */
  stateRows(sessionId: string) {
    return (this.row(sessionId).extraRows ?? []).filter((extra) => extra.whenSelected !== true);
  }

  /**
   * Select a row, walk down to one of its activatable extra rows, press Enter.
   * In the tree every extra row of the selected agent is a cursor stop
   * (ARCH r4 §3 L4), state rows included: the walk counts them all.
   */
  gesture(sessionId: string, rowId: string): void {
    this.selectRow(sessionId);
    const extras = this.row(sessionId).extraRows ?? [];
    const target = extras.find((extra) => extra.id === rowId);
    if (target?.activatable !== true) {
      throw new Error(
        `no activatable row ${rowId} under ${sessionId}: ${JSON.stringify(this.row(sessionId).extraRows)}`,
      );
    }
    const position = extras.indexOf(target);
    for (let i = 0; i <= position; i += 1) this.stdin.type("j");
    this.stdin.type("\r");
  }

  broker(socketPath = "/fake/host-1.sock"): FakeBroker {
    const broker = this.fleet.host(socketPath).broker;
    if (!broker) throw new Error("no broker double on this host");
    return broker;
  }

  /** Station-owned controller id (pid 9001 in the harness). */
  readonly stationController = "h2a-station-9001";

  heldByStation(): string[] {
    return this.fleet
      .all()
      .filter((session) => session.controllerId === this.stationController)
      .map((session) => session.id)
      .sort();
  }

  row(sessionId: string) {
    for (const workspace of this.lastSnapshot().workspaces) {
      const row = workspace.sessions.find((session) => session.id === sessionId);
      if (row) return row;
    }
    throw new Error(`no row ${sessionId}`);
  }

  // --- observation helpers -------------------------------------------------

  displayed(): string[] {
    return this.events.flatMap((event) => (event.type === "displayed" ? [event.sessionId] : []));
  }

  lastSnapshot(): RightPanelSnapshot {
    const snapshots = this.events.flatMap((event) =>
      event.type === "snapshot" ? [event.snapshot] : [],
    );
    const last = snapshots[snapshots.length - 1];
    if (!last) throw new Error("no snapshot event");
    return last;
  }

  of<T extends StationEvent["type"]>(type: T): Array<Extract<StationEvent, { type: T }>> {
    return this.events.filter((event): event is Extract<StationEvent, { type: T }> => event.type === type);
  }

  persisted() {
    return readStationState(this.statePath);
  }
}

const F12 = "\x1b[24~";
const ENTER = "\r";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const TAB = "\t";
const ESCAPE_KEY = "\x1b";
const DETACH = Buffer.from([0x1c]);
void [F12, ENTER, DOWN, UP, TAB, ESCAPE_KEY, DETACH];

/** Strip SGR/positioning so panel text can be matched as plain words. */
function plain(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/**
 * Collapse all whitespace: wrapped card lines read as one sentence. A cursor
 * move starts a new painted line, so it reads as a space too: with the
 * separator column of the left panel (inc5-4) a card line is no longer padded
 * up to the next one.
 */
function squashed(text: string): string {
  return plain(text.replace(/\x1b\[\d+;\d+H/g, " ")).replace(/\s+/g, " ");
}

// ---------------------------------------------------------------------------
// Step 1 — S1.1 launch
// ---------------------------------------------------------------------------

describe("S1.1 launch: one window, every live session, no PTY started or stopped", () => {
  it("should open on the persisted session, relaunch the selected dead sessions through the port and list the others", async () => {
    const CONV1 = "33333333-3333-4333-8333-333333333331";
    const CONV2 = "33333333-3333-4333-8333-333333333332";
    const h = new Harness({
      state: JSON.stringify({
        version: 1,
        activeTab: "docs",
        lastSessionByTab: { docs: "h2a-guide", core: "h2a-tracker" },
        compatGuards: {},
      }),
      deadSessions: [
        { id: "h2a-dead-1", project: "h2a", label: "dead-one", host: "", mtime: 1_700_000_050_000, convId: CONV1 },
        { id: "h2a-dead-2", project: "site", label: "dead-two", host: "", mtime: 1_700_000_060_000, convId: CONV2 },
        // No resolved conversation: listed with its motif, never relaunched.
        { id: "h2a-dead-3", project: "h2a", label: "dead-three", host: "", mtime: 1_700_000_040_000 },
      ],
    });
    const before = h.fleet.all().map((s) => [s.id, s.host.generation, s.incarnation, s.status]);
    // Let the launch file drain before the detach: the loop never awaits it.
    h.step(tick, tick, tick, tick, tick, tick, tick, tick, tick, tick);
    h.afterStation = async () => {
      for (let i = 0; i < 200 && h.execCalls.length < 2; i += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };

    const code = await h.run();

    expect(code).toBe(0);
    const snapshot = h.lastSnapshot();
    expect(snapshot.workspaces.map((w) => w.title)).toEqual(["core", "docs", "lab", "other"]);
    const rows = snapshot.workspaces.flatMap((w) => w.sessions.map((s) => s.id));
    expect(rows).toHaveLength(7);
    expect(new Set(rows)).toEqual(new Set(FIXTURE_SESSIONS.map((s) => s.id)));
    // Dead sessions are never live lines; the selected ones go through the
    // effect port, the others stay listed with one motif each.
    expect(rows).not.toContain("h2a-dead-1");
    expect(snapshot.footerRows).toBeUndefined();
    expect(h.execCalls.map((call) => call.args)).toEqual([
      ["run", "claude", `${h.home}/src/h2a`, "--resume", CONV1, "--name", "dead-one", "--no-attach"],
      ["run", "claude", `${h.home}/src/site`, "--resume", CONV2, "--name", "dead-two", "--no-attach"],
    ]);
    expect(h.execCalls.map((call) => call.cwd)).toEqual([
      `${h.home}/src/h2a`,
      `${h.home}/src/site`,
    ]);
    for (const call of h.execCalls) {
      expect(call.env).toEqual({ H2A_SESSION_HOST: "native" });
    }
    expect(h.of("relaunch").filter((e) => e.phase === "queued").map((e) => e.key)).toEqual([
      "registry:h2a-dead-1",
      "registry:h2a-dead-2",
    ]);
    const deadRows = snapshot.workspaces.flatMap((w) => w.restorable ?? []);
    expect(deadRows.find((r) => r.key === "registry:h2a-dead-3")).toMatchObject({
      reason: "unresolved-conversation",
    });
    expect(deadRows.find((r) => r.key === "registry:h2a-dead-3")?.relaunch).toBeUndefined();

    // Displayed session = the last persisted one, owned by the second host.
    expect(h.displayed()).toEqual(["h2a-guide"]);
    const displayed = h.of("displayed")[0]!;
    expect(displayed).toMatchObject({
      sessionId: "h2a-guide",
      tab: "docs",
      socketPath: "/fake/host-2.sock",
      panelOpen: true,
      initial: true,
    });
    expect(snapshot.workspaces[1]!.sessions.find((s) => s.id === "h2a-guide")?.displayedHere).toBe(true);
    // Panel open ⇒ the displayed PTY gets the columns left of the panel.
    expect(h.fleet.session("h2a-guide").resizes).toEqual([{ cols: 160 - 32, rows: 40 }]);
    expect(plain(h.stdout.text())).toContain("guide ready");

    // No PTY created nor stopped: same generations, incarnations and statuses.
    expect(h.fleet.all().map((s) => [s.id, s.host.generation, s.incarnation, s.status])).toEqual(before);
    // Exactly one session was ever acquired, none written to.
    expect(h.fleet.all().filter((s) => s.acquireRequests > 0).map((s) => s.id)).toEqual(["h2a-guide"]);
    expect(h.fleet.all().flatMap((s) => s.writes)).toEqual([]);
    // Leaving the station releases its lease; the session keeps running.
    expect(h.fleet.session("h2a-guide").controllerId).toBeNull();
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "detach" }]);
  });

  it("should never spawn a process: the station module has no child_process dependency", () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "station.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/child_process/);
    expect(source).not.toMatch(/gnome-terminal/);
  });

  it.each([
    ["absent", undefined, {}],
    ["corrupt", '{"version":1,"activeTab":', {}],
    [
      "pointing at a session that is gone",
      JSON.stringify({ version: 1, activeTab: "docs", lastSessionByTab: { docs: "h2a-vanished" }, compatGuards: {} }),
      // A remembered session that is not live is kept: S2 may bring it back.
      { docs: "h2a-vanished" },
    ],
  ])("should fall back to the most recent session of the first group when the state is %s", async (_label, state, remembered) => {
    const h = new Harness(state === undefined ? {} : { state });
    const code = await h.run();
    expect(code).toBe(0);
    // First group = core; its most recent session is `api`.
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(h.of("displayed")[0]).toMatchObject({ tab: "core", panelOpen: true });
    // The station rewrites a clean state: tab and last session per tab only,
    // under the canonical group key `title:<Title>` (ARCH §1 L1.1; legacy
    // bare-title entries are still read and kept).
    expect(h.persisted()).toEqual({
      status: "ok",
      state: { activeTab: "title:core", lastSessionByTab: { ...remembered, "title:core": "h2a-api" }, compatGuards: {} },
    });
  });

  it("should display the session with a notice and keep the panel closed under the width threshold", async () => {
    // 60 columns leave 28 child columns with the panel open: below the 40 minimum.
    const h = new Harness({ columns: 60 });
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(h.of("displayed")[0]).toMatchObject({ panelOpen: false });
    expect(h.of("notice").map((e) => e.key)).toContain("station.notice.narrow");
    expect(plain(h.stdout.text())).toContain(
      "terminal too narrow for the side panel (60 columns): session displayed, switching unavailable until lot S1b.",
    );
    // Collapsed: only the one-column marker is reserved.
    expect(h.fleet.session("h2a-api").resizes).toEqual([{ cols: 59, rows: 40 }]);
  });

  it("should refuse to open without any live session and report it, with no effect", async () => {
    // A configured portfolio keeps its header even when empty (ARCH r4 §3 L4,
    // « Un portefeuille vide garde son titre »), so the station opens on it.
    // Nothing at all to show — no live session, no portfolio — still refuses.
    const h = new Harness({
      sessions: [],
      layoutConfig: { layout: { ...FIXTURE_CONFIG.layout!, groups: [] } },
    });
    const code = await h.run();
    expect(code).toBe(1);
    expect(h.displayed()).toEqual([]);
    expect(h.stdin.setRawMode).not.toHaveBeenCalled();
    expect(h.of("notice").map((e) => e.key)).toContain("station.refusal.noSession");
  });
});

// ---------------------------------------------------------------------------
// Step 3 — S1.2 leases, A→A, refusals
// ---------------------------------------------------------------------------

/**
 * A click on an empty panel cell (same cell as `Harness.focusPanel`): the
 * panel sits on the left (ARCH r4 §3 L4) and its title row has no action.
 */
const PANEL_FOCUS_CLICK = "\x1b[<0;1;1M\x1b[<0;1;1m";

/**
 * `--lazy` with a configured local portfolio is the read-only consultation
 * (inc1, ARCH r4 §3 L4: zero launch, no auto-attach, pins only). Without one,
 * `--lazy` keeps the S2 listing: deferred rows, relaunched on a gesture.
 */
const LAZY_LISTING_CONFIG: RemoteCliConfig = {
  layout: { ...FIXTURE_CONFIG.layout!, groups: [] },
};

/** Wait one idle tick without doing anything. */
const tick: Step = () => {};

describe("S1.2 lease: hold B before leaving A, one active lease, A→A is a no-op", () => {
  it.each(["initial open", "switch"])("releases a replacement lease during %s", async (operation) => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const id = operation === "initial open" ? "h2a-api" : "h2a-tracker";
    host.hooks.beforeAcquire = (session) => {
      if (session.id === id) session.incarnation = "replacement";
    };
    if (operation === "switch") h.step((x) => x.activate(id));
    h.step(h.waitUntil((x) => x.of("switch-refused").some((event) => event.sessionId === id), "identity refusal"));
    await h.run();
    expect(h.displayed()).not.toContain(id);
    if (operation === "switch") expect(h.displayed()).toEqual(["h2a-api"]);
    expect(host.log).toContain(`release:${id}`);
    expect(h.fleet.session(id).writes).toEqual([]);
  });

  it("should release A on a host that announces the composer broker, adapter or not", async () => {
    const h = new Harness({ brokerProtected: true });
    const host = h.fleet.host("/fake/host-1.sock");
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api"]);
        expect(x.heldByStation()).toEqual(["h2a-api"]);
        x.activate("h2a-tracker");
      },
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
        // Outside a transition the station holds exactly one lease: the active one.
        expect(x.heldByStation()).toEqual(["h2a-tracker"]);
        expect(x.fleet.session("h2a-api").controllerId).toBeNull();
      },
    );
    await h.run();

    // B was held before A was let go.
    const order = host.log.filter((entry) => /^(acquire|release):/.test(entry));
    expect(order.indexOf("acquire:h2a-tracker")).toBeGreaterThan(-1);
    expect(order.indexOf("acquire:h2a-tracker")).toBeLessThan(order.indexOf("release:h2a-api"));
    expect(h.of("lease-released").map((e) => e.sessionId)).toEqual(["h2a-api"]);
    expect(h.of("guard")).toEqual([]);
    expect(h.persisted().state.compatGuards).toEqual({});
    // Canonical group key `title:<Title>` (ARCH §1 L1.1).
    expect(h.persisted().state).toMatchObject({
      activeTab: "title:core",
      lastSessionByTab: { "title:core": "h2a-tracker" },
    });
  });

  it.each([
    ["absent", undefined],
    ["a newer version", 2],
    ["a string", "1"],
    ["a boolean", true],
    ["null", null],
  ])("should keep A as a compatibility guard when composerBrokerVersion is %s", async (_label, value) => {
    const h = new Harness();
    for (const host of h.fleet.hosts.values()) host.composerBrokerVersion = value;
    const api = h.fleet.session("h2a-api");
    let writesAtGuard = -1;
    let resizesAtGuard = -1;
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
        // A is still held by the station, as a guard.
        expect(x.heldByStation()).toEqual(["h2a-api", "h2a-tracker"]);
        writesAtGuard = api.writes.length;
        resizesAtGuard = api.resizes.length;
        expect(x.row("h2a-api")).toMatchObject({
          compatGuard: true,
          controlledElsewhere: false,
          displayedHere: false,
          draftCapability: "refused-no-capability",
        });
        expect(x.row("h2a-tracker")).toMatchObject({ displayedHere: true, compatGuard: false });
        // Typing and a window resize reach the displayed session only.
        x.stdin.type("typed-for-b");
        x.stdout.columns = 150;
        x.resizeListener?.();
      },
      tick,
    );
    await h.run();

    // No byte and no resize ever reaches a session under a guard lease.
    expect(api.writes.length).toBe(writesAtGuard);
    expect(api.resizes.length).toBe(resizesAtGuard);
    expect(h.fleet.session("h2a-tracker").writes.join("")).toBe("typed-for-b");
    expect(h.of("guard").map((e) => [e.action, e.sessionId])).toEqual([["kept", "h2a-api"]]);
    expect(h.of("lease-released")).toEqual([]);
    // The guard is persisted with the identity of its lease, nothing else.
    expect(h.persisted().state.compatGuards).toEqual({
      "h2a-api": { generation: "gen-/fake/host-1.sock", incarnation: "inc-1" },
    });
  });

  it("should promote a guard after a fresh comparison, with no new acquisition request", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        expect(api.acquireRequests).toBe(1);
        x.activate("h2a-api");
      },
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api", "h2a-tracker", "h2a-api"]);
        // A came back through its guard: the same lease, no request to the host.
        expect(api.acquireRequests).toBe(1);
        expect(tracker.acquireRequests).toBe(1);
        expect(x.heldByStation()).toEqual(["h2a-api", "h2a-tracker"]);
        expect(x.row("h2a-tracker").compatGuard).toBe(true);
        expect(x.row("h2a-api").compatGuard).toBe(false);
      },
    );
    await h.run();
    expect(h.of("guard").map((e) => [e.action, e.sessionId])).toEqual([
      ["kept", "h2a-api"],
      ["promoted", "h2a-api"],
      ["kept", "h2a-tracker"],
    ]);
  });

  it("should retire a stale guard alone and keep the shared host client open", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    let stationClient: FakeClient | undefined;
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        stationClient = [...host.clients].find((client) => client.held.has("h2a-tracker"));
        expect(stationClient?.held.has("h2a-api")).toBe(true);
        // Another terminal takes A by force: the guard lease is now stale.
        api.controlElsewhere({ pid: 555, tty: "/dev/pts/4" });
        x.now += 2_000;
      },
      tick,
      tick,
      (x) => {
        expect(x.row("h2a-api")).toMatchObject({ compatGuard: false, controlledElsewhere: true });
        // The displayed session kept its lease on the very same connection.
        expect(stationClient?.closed).toBe(false);
        expect(x.heldByStation()).toEqual(["h2a-tracker"]);
        x.stdin.type("still-b");
      },
      tick,
    );
    await h.run();
    expect(h.of("guard").map((e) => [e.action, e.sessionId])).toEqual([
      ["kept", "h2a-api"],
      ["stale", "h2a-api"],
    ]);
    expect(h.fleet.session("h2a-tracker").writes.join("")).toBe("still-b");
    expect(h.persisted().state.compatGuards).toEqual({});
    // One long-lived connection per owner host was enough for the whole run.
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
  });

  it("should do nothing on A→A: no acquisition request, no card, focus back to the CLI", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    const logBefore: string[] = [];
    h.step(
      (x) => {
        logBefore.push(...x.fleet.host("/fake/host-1.sock").log);
        const mark = x.stdout.mark();
        x.activate("h2a-api");
        // Handled synchronously: no neutral reset, no clear, nothing repainted for A.
        expect(x.stdout.since(mark)).not.toContain("\x1b[!p");
        expect(x.stdout.since(mark)).not.toContain("\x1b[2J");
        // The keyboard is back on the CLI: this goes to A, not to the panel.
        x.stdin.type("j1/");
      },
      tick,
    );
    await h.run();
    expect(api.acquireRequests).toBe(1);
    expect(h.of("same-session")).toEqual([{ type: "same-session", sessionId: "h2a-api" }]);
    expect(h.of("card")).toEqual([]);
    expect(h.of("switch-refused")).toEqual([]);
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(api.writes.join("")).toBe("j1/");
    expect(
      h.fleet.host("/fake/host-1.sock").log.filter((entry) => entry.startsWith("acquire")),
    ).toEqual(logBefore.filter((entry) => entry.startsWith("acquire")));
  });

  it.each([
    [
      "controlled by another terminal",
      (x: Harness) => void x.fleet.session("h2a-tracker").controlElsewhere({ pid: 4321, tty: "/dev/pts/7" }),
      "controlled-elsewhere",
      "tracker: controlled by pid 4321 tty /dev/pts/7 since 2026-11-21T08:00:00.000Z",
    ],
    [
      "exited",
      (x: Harness) => void x.fleet.session("h2a-tracker").end(3),
      "ended",
      "tracker: session ended (exit code 3)",
    ],
    [
      "gone from its host",
      (x: Harness) => void x.fleet.host("/fake/host-1.sock").sessions.delete("h2a-tracker"),
      "absent",
      "tracker: absent",
    ],
  ] as const)("should stay on A with its lease intact when B is %s", async (_label, arrange, reason, card) => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    let epoch = -1;
    h.step(
      (x) => {
        epoch = api.controllerEpoch;
        arrange(x);
        x.activate("h2a-tracker");
      },
      (x) => {
        expect(x.of("switch-refused")).toEqual([{ type: "switch-refused", sessionId: "h2a-tracker", reason }]);
        expect(x.of("card").map((e) => e.text)).toEqual([card]);
        // The card is painted in the panel (wrapped to its width).
        expect(plain(x.stdout.text())).toContain(card.slice(0, 20));
        // The lease of A is the very same one: never released, never retaken.
        expect(api.controllerEpoch).toBe(epoch);
        expect(x.heldByStation()).toEqual(["h2a-api"]);
        // Esc closes the card; a second Esc gives the keyboard back to the CLI.
        x.stdin.type("\x1b");
      },
      (x) => x.stdin.type("\x1b"),
      tick,
      (x) => x.stdin.type("after-refusal"),
      tick,
    );
    await h.run();
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(api.acquireRequests).toBe(1);
    expect(api.writes.join("")).toBe("after-refusal");
    expect(h.of("guard")).toEqual([]);
  });

  it("should stay on A when the host of B is silent", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    h.step(
      (x) => {
        // h2a-guide lives on the second owner host.
        x.fleet.host("/fake/host-2.sock").down = true;
        x.activate("h2a-guide");
      },
      (x) => {
        expect(x.of("switch-refused").map((e) => e.reason)).toEqual(["host-silent"]);
        expect(x.heldByStation()).toEqual(["h2a-api"]);
        x.stdin.type("\x1b");
      },
      (x) => x.stdin.type("\x1b"),
      tick,
      (x) => x.stdin.type("still-a"),
      tick,
    );
    await h.run();
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(api.writes.join("")).toBe("still-a");
    expect(h.of("card").map((e) => e.text)).toEqual(["guide: host did not answer, no switch"]);
    expect(plain(h.stdout.text())).toContain("guide: host did not answer");
  });

  it("should show the card at once for a human holder and retry once for a lease without terminal identity", async () => {
    const human = new Harness();
    const tracker = human.fleet.session("h2a-tracker");
    human.step(
      (x) => {
        tracker.controlElsewhere({ pid: 4321, tty: "/dev/pts/7" });
        x.activate("h2a-tracker");
      },
      tick,
    );
    await human.run();
    expect(tracker.acquireRequests).toBe(1);
    expect(human.delays).not.toContain(250);

    const anonymous = new Harness();
    const target = anonymous.fleet.session("h2a-tracker");
    anonymous.fleet.host("/fake/host-1.sock").hooks.beforeAcquire = (session) => {
      // The short-lived automation lease ends before the retry.
      if (session.id === "h2a-tracker" && session.acquireRequests === 2) session.releaseElsewhere();
    };
    anonymous.step(
      (x) => {
        target.controlElsewhere({ pid: null, tty: "unknown" });
        x.activate("h2a-tracker");
      },
      tick,
    );
    await anonymous.run();
    expect(target.acquireRequests).toBe(2);
    expect(anonymous.delays.filter((ms) => ms === 250)).toHaveLength(1);
    expect(anonymous.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    expect(anonymous.of("switch-refused")).toEqual([]);

    const stuck = new Harness();
    const held = stuck.fleet.session("h2a-tracker");
    stuck.step(
      (x) => {
        held.controlElsewhere({ pid: null, tty: "unknown" });
        x.activate("h2a-tracker");
      },
      tick,
    );
    await stuck.run();
    // Exactly one retry, then the card: the station stays on A.
    expect(held.acquireRequests).toBe(2);
    expect(stuck.displayed()).toEqual(["h2a-api"]);
    expect(stuck.of("switch-refused").map((e) => e.reason)).toEqual(["controlled-elsewhere"]);
  });

  it("should take a session held elsewhere only after the confirmation", async () => {
    const h = new Harness();
    const tracker = h.fleet.session("h2a-tracker");
    let other: NativeTerminalControllerLease | undefined;
    h.step(
      (x) => {
        other = tracker.controlElsewhere({ pid: 4321, tty: "/dev/pts/7" });
        x.activate("h2a-tracker");
      },
      (x) => {
        expect(plain(x.stdout.text())).toContain("Enter: take control · Esc: stay");
        // Esc: nothing is taken.
        x.stdin.type("\x1b");
      },
      tick,
      (x) => {
        expect(tracker.controllerId).toBe(other?.controllerId);
        expect(tracker.acquireRequests).toBe(1);
        x.activate("h2a-tracker");
      },
      // Enter on the card is the explicit, confirmed gesture.
      (x) => x.stdin.type("\r"),
      tick,
    );
    await h.run();
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    expect(h.fleet.host("/fake/host-1.sock").log).toContain("acquire:h2a-tracker:takeover");
    // The other terminal lost its lease: its next request is refused as stale.
    expect(tracker.controllerEpoch).toBeGreaterThan(other!.epoch);
    expect(h.of("switch-refused")).toHaveLength(2);
  });

  it("should abandon the switch when a human write to A is still in flight after 250 ms", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    let release: (() => void) | undefined;
    host.hooks.beforeWrite = (session) =>
      session.id === "h2a-api"
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : undefined;
    h.step(
      (x) => {
        x.stdin.type("slow");
        x.activate("h2a-tracker");
      },
      (x) => {
        expect(x.of("switch-refused").map((e) => e.reason)).toEqual(["input-in-flight"]);
        // B was given back, A kept its lease and its size.
        expect(tracker.controllerId).toBeNull();
        expect(x.heldByStation()).toEqual(["h2a-api"]);
        expect(tracker.resizes).toEqual([]);
        release?.();
        host.hooks.beforeWrite = undefined;
        x.stdin.type("\x1b");
      },
      tick,
    );
    await h.run();
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(h.delays).toContain(250);
    expect(api.resizes).toHaveLength(1);
    expect(api.writes).toEqual(["slow"]);
    expect(host.log.filter((entry) => entry.endsWith("h2a-tracker"))).toEqual([
      "acquire:h2a-tracker",
      "release:h2a-tracker",
    ]);
  });
});

// ---------------------------------------------------------------------------
// #793 (R8) — activation input isolation: DROP during activation, never replay
// ---------------------------------------------------------------------------

describe("#793 activation gate: input during a switch is dropped, never replayed", () => {
  const readyEvents = (h: Harness) => h.of("input-ready");
  const droppedBytes = (h: Harness) =>
    h.of("input-dropped").reduce((sum, event) => sum + event.bytes, 0);
  const discardedNotices = (h: Harness) =>
    h.of("notice").filter((event) => event.key === "station.notice.inputDiscarded");

  it("successful switch: transition input reaches neither session, fresh input reaches only the destination", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    let releaseAcquire: (() => void) | undefined;
    host.hooks.beforeAcquire = (session) => {
      if (session.id !== "h2a-tracker") return undefined;
      // After #request clearance, while the switch is in flight.
      h.stdin.type("transition-token");
      setTimeout(() => releaseAcquire?.(), 0);
      return new Promise<void>((resolve) => {
        releaseAcquire = resolve;
      });
    };
    h.step(
      (x) => {
        x.activate("h2a-tracker");
        // Before #request clearance: the activation is published but not consumed.
        x.stdin.type("before-clearance");
      },
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
        expect(api.writes).toEqual([]);
        expect(tracker.writes).toEqual([]);
        expect(droppedBytes(x)).toBe("before-clearance".length + "transition-token".length);
        expect(readyEvents(x).map((event) => event.epoch)).toEqual([1, 2]);
        expect(discardedNotices(x)).toHaveLength(1);
        expect(plain(x.stdout.text())).toContain("Input discarded during session");
        x.stdin.type("fresh-b");
      },
      tick,
    );
    await h.run();
    expect(tracker.writes).toEqual(["fresh-b"]);
    expect(api.writes).toEqual([]);
  });

  it("async refusal: input before and after #request clearance is dropped and never replayed to the retained session", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    let releaseAcquire: (() => void) | undefined;
    host.hooks.beforeAcquire = (session) => {
      if (session.id !== "h2a-tracker") return undefined;
      h.stdin.type("after-clearance");
      setTimeout(() => releaseAcquire?.(), 0);
      return new Promise<void>((resolve) => {
        releaseAcquire = resolve;
      });
    };
    h.step(
      (x) => {
        tracker.controlElsewhere({ pid: 4321, tty: "/dev/pts/7" });
        x.activate("h2a-tracker");
        x.stdin.type("before-clearance");
      },
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api"]);
        expect(x.of("switch-refused").map((event) => event.reason)).toEqual(["controlled-elsewhere"]);
        expect(api.writes).toEqual([]);
        expect(tracker.writes).toEqual([]);
        expect(droppedBytes(x)).toBe("before-clearance".length + "after-clearance".length);
        expect(readyEvents(x).map((event) => event.epoch)).toEqual([1, 2]);
        // Close the takeover card and give the keyboard back to the CLI.
        x.stdin.type("\x1b");
        x.stdin.type("\x1b");
        x.stdin.type("fresh-a");
      },
      tick,
      tick,
    );
    await h.run();
    expect(api.writes).toEqual(["fresh-a"]);
    expect(tracker.writes).toEqual([]);
  });

  it("buffer saturation: input beyond the existing capacity is entirely dropped during activation, zero retained", async () => {
    const h = new Harness({ tty: true });
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    const flood = "f".repeat(40 * 1024);
    let sentinels = 0;
    let waiting: { release(): void; waiting(): number } | undefined;
    h.stdout.onWrite = (chunk) => {
      if (!chunk.includes("\x1b[5n")) return;
      sentinels += 1;
      if (sentinels === 1) {
        h.stdin.type("\x1b[0n");
      } else if (sentinels === 2) {
        waiting = h.holdDelays((ms) => ms === 150);
        setTimeout(() => {
          h.stdin.type(flood);
          h.stdin.type(flood);
          waiting?.release();
        }, 0);
      }
    };
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
        expect(api.writes).toEqual([]);
        expect(tracker.writes).toEqual([]);
        expect(droppedBytes(x)).toBeGreaterThanOrEqual(2 * flood.length);
        x.stdin.type("after-flood");
      },
      tick,
    );
    await h.run();
    expect(tracker.writes).toEqual(["after-flood"]);
  });

  it("late confirmation card: Enter received before the card, and a trailing Enter in the same chunk, cannot confirm it", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const tracker = h.fleet.session("h2a-tracker");
    let other: NativeTerminalControllerLease | undefined;
    host.hooks.beforeAcquire = (session) => {
      if (session.id !== "h2a-tracker") return undefined;
      // One chunk received during activation, with a trailing Enter.
      h.stdin.type("early\r");
      return undefined;
    };
    h.step(
      (x) => {
        other = tracker.controlElsewhere({ pid: 4321, tty: "/dev/pts/7" });
        x.activate("h2a-tracker");
      },
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api"]);
        expect(plain(x.stdout.text())).toContain("Enter: take control");
        // The early Enter did not confirm the takeover card.
        expect(tracker.controllerId).toBe(other?.controllerId);
        expect(tracker.acquireRequests).toBe(1);
        expect(x.fleet.session("h2a-api").writes).toEqual([]);
        // A fresh Enter after presentation confirms it.
        x.stdin.type("\r");
      },
      tick,
      tick,
    );
    await h.run();
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    expect(h.fleet.host("/fake/host-1.sock").log).toContain("acquire:h2a-tracker:takeover");
  });

  it("late terminal-response sentinel: a fragmented reply stays filtered across an activation boundary", async () => {
    const h = new Harness({ tty: true });
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    let releaseAcquire: (() => void) | undefined;
    host.hooks.beforeAcquire = (session) => {
      if (session.id !== "h2a-tracker") return undefined;
      // The late reply to the first sentinel, split across the activation.
      h.stdin.type("\x1b[0");
      h.stdin.type("n");
      h.stdin.type("user-token");
      setTimeout(() => releaseAcquire?.(), 0);
      return new Promise<void>((resolve) => {
        releaseAcquire = resolve;
      });
    };
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
        expect(x.of("sentinel").map((event) => event.outcome)).toEqual([
          "timeout",
          "late-swallowed",
          "timeout",
        ]);
        expect(api.writes).toEqual([]);
        expect(tracker.writes).toEqual([]);
        expect(droppedBytes(x)).toBe("user-token".length);
        x.stdin.type("fresh-b");
      },
      tick,
    );
    await h.run();
    expect(tracker.writes).toEqual(["fresh-b"]);
  });

  it("activation exception: no readiness before the refusal settles, and no stale-binding replay afterwards", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    host.hooks.beforeAcquire = (session) => {
      if (session.id !== "h2a-tracker") return undefined;
      h.stdin.type("exception-token");
      throw remoteError("boom-acquire");
    };
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api"]);
        expect(x.of("switch-refused").map((event) => event.reason)).toEqual(["ended"]);
        const cardAt = x.events.findIndex((event) => event.type === "card");
        const readyAt = x.events.findIndex((event) => event.type === "input-ready" && event.epoch === 2);
        expect(cardAt).toBeGreaterThanOrEqual(0);
        expect(readyAt).toBeGreaterThan(cardAt);
        expect(api.writes).toEqual([]);
        expect(tracker.writes).toEqual([]);
        // Close the refusal card and give the keyboard back to the CLI.
        x.stdin.type("\x1b");
        x.stdin.type("\x1b");
        x.stdin.type("fresh-a");
      },
      tick,
      tick,
    );
    await h.run();
    expect(api.writes).toEqual(["fresh-a"]);
  });

  it("detach during activation: detach stays effective and settlement cannot reopen the station", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    host.hooks.beforeAcquire = (session) => {
      if (session.id !== "h2a-tracker") return undefined;
      h.stdin.type("detach-token");
      h.stdin.type(DETACH);
      return new Promise<void>((resolve) => setTimeout(resolve, 0));
    };
    h.step((x) => x.activate("h2a-tracker"));
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "detach" }]);
    expect(h.displayed()).toEqual(["h2a-api"]);
    // Only the initial readiness; the killed activation never reopens input.
    expect(readyEvents(h).map((event) => event.epoch)).toEqual([1]);
    expect(h.fleet.all().flatMap((session) => session.writes)).toEqual([]);
    expect(h.heldByStation()).toEqual([]);
  });

  it("overlapping activation: an older epilogue cannot reopen a newer activation gate", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      brokerProtected: true,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
      ],
    });
    const host = h.fleet.host("/fake/host-1.sock");
    let releaseK1: (() => void) | undefined;
    host.hooks.beforeAcquire = (session) => {
      if (session.id !== "h2a-k1") return undefined;
      h.stdin.type("overlap-early");
      return new Promise<void>((resolve) => {
        releaseK1 = resolve;
      });
    };
    let switching = 0;
    h.listeners.push((event) => {
      if (event.type === "notice" && event.key === "station.notice.switchingInputPaused") {
        switching += 1;
        if (switching === 3) {
          // A newer activation (the second pending display) began while the
          // k1 switch is still held: only now may the older switch settle.
          setTimeout(() => {
            h.stdin.type("overlap-late");
            releaseK1?.();
          }, 0);
        }
      }
    });
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-live"]);
        walkToRestorableRow(x, "other", "registry:h2a-k1");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k1?");
        x.stdin.type("\r");
      },
      (x) => {
        // The first card closed on its own row: one step down is the k2 row.
        x.stdin.type("j");
        x.stdin.type("\r");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k2?");
        x.stdin.type("\r");
      },
      (x) => {
        // Both relaunches confirmed: the next snapshot observes both running
        // at once, so one refresh queues two automatic switches back to back.
        x.fleet.host("/fake/host-1.sock").add("h2a-k1").emit("k1 ready\r\n");
        x.fleet.host("/fake/host-1.sock").add("h2a-k2").emit("k2 ready\r\n");
      },
      h.waitUntil((x) => x.displayed().includes("h2a-k2"), "the second pending display to settle"),
      (x) => {
        expect(x.displayed()).toEqual(["h2a-live", "h2a-k1", "h2a-k2"]);
        // Epoch 2 (k1) was superseded by epoch 3 (k2) before settling:
        // it emits no readiness and reopens nothing.
        expect(readyEvents(x).map((event) => event.epoch)).toEqual([1, 3]);
        expect(discardedNotices(x)).toHaveLength(1);
        expect(droppedBytes(x)).toBe("overlap-early".length + "overlap-late".length);
        expect(x.fleet.session("h2a-live").writes).toEqual([]);
        expect(x.fleet.session("h2a-k1").writes).toEqual([]);
        expect(x.fleet.session("h2a-k2").writes).toEqual([]);
        x.stdin.type("fresh-k2");
      },
      tick,
    );
    h.afterStation = waitForExecCalls(h, 2);
    await h.run();
    expect(h.fleet.session("h2a-k2").writes).toEqual(["fresh-k2"]);
  });
});

// ---------------------------------------------------------------------------
// Step 4 — S1.3 input, S1.5 replay and sentinel, S1.6 size
// ---------------------------------------------------------------------------

/** Deterministic PRNG (mulberry32): the 50 switches are the same on every run. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("S1.3 input (I4): a byte typed for A never reaches B", () => {
  it("should deliver or drop 1 000 keystrokes across 50 deterministic switches with zero misrouted byte", async () => {
    const h = new Harness();
    const random = prng(0x5eed2611);
    const ids = FIXTURE_SESSIONS.map((session) => session.id);
    let current = "";
    let switching = false;
    let typed = 0;
    const idle: Array<{ token: string; target: string }> = [];
    const transition: Array<{ token: string; target: string }> = [];
    const type = (bucket: Array<{ token: string; target: string }>): void => {
      const token = `<${typed}:${current}>`;
      typed += 1;
      bucket.push({ token, target: current });
      h.stdin.type(token);
    };
    h.listeners.push((event) => {
      if (event.type === "displayed") {
        current = event.sessionId;
        switching = false;
      }
    });
    // While a switch is running, keystrokes meant for the session still shown
    // arrive at every await point of the transition.
    for (const host of h.fleet.hosts.values()) {
      host.hooks.beforeAcquire = () => {
        if (switching) for (let i = 0; i < 3; i += 1) type(transition);
      };
      host.hooks.beforeState = () => {
        if (switching) for (let i = 0; i < 2; i += 1) type(transition);
      };
      host.hooks.beforeRead = (_session, afterSeq) => {
        if (switching && afterSeq === 0) for (let i = 0; i < 3; i += 1) type(transition);
      };
    }
    for (let k = 0; k < 50; k += 1) {
      h.step(
        () => {
          for (let i = 0; i < 4; i += 1) type(idle);
        },
        (x) => {
          const others = ids.filter((id) => id !== current);
          const target = others[Math.floor(random() * others.length)]!;
          switching = true;
          x.activate(target);
          // Typed right after the gesture, before the switch is over.
          for (let i = 0; i < 2; i += 1) type(transition);
        },
      );
    }
    // Top up to exactly 1 000 keystrokes, a burst per idle pause.
    for (let burst = 0; burst < 40; burst += 1) {
      h.step(() => {
        for (let i = 0; i < 10 && typed < 1_000; i += 1) type(idle);
      });
    }
    h.step(tick);

    await h.run();

    expect(typed).toBe(1_000);
    expect(h.displayed()).toHaveLength(51);
    expect(new Set(h.displayed()).size).toBeGreaterThan(3);
    const delivered = new Map<string, string>();
    for (const session of h.fleet.all()) {
      const stream = session.writes.join("");
      const tokens = stream.match(/<\d+:[^>]+>/g) ?? [];
      // Only whole tokens, and only tokens typed for this very session.
      expect(stream.replace(/<\d+:[^>]+>/g, ""), session.id).toBe("");
      for (const token of tokens) {
        expect(token.endsWith(`:${session.id}>`), `${token} reached ${session.id}`).toBe(true);
        expect(delivered.has(token), `${token} delivered twice`).toBe(false);
        delivered.set(token, session.id);
      }
      // Order is preserved within a session.
      const order = tokens.map((token) => Number(token.slice(1, token.indexOf(":"))));
      expect(order).toEqual([...order].sort((a, b) => a - b));
    }
    // Typed while the input was open: every keystroke arrived.
    for (const { token, target } of idle) expect(delivered.get(token), token).toBe(target);
    // Typed during a transition: dropped, or delivered to the session it was typed for.
    expect(transition.length).toBeGreaterThan(300);
    for (const { token, target } of transition) {
      const reached = delivered.get(token);
      expect(reached === undefined || reached === target, token).toBe(true);
    }
    const droppedBytes = h.of("input-dropped").reduce((sum, event) => sum + event.bytes, 0);
    expect(droppedBytes).toBeGreaterThan(0);
    expect(new Set(h.of("input-dropped").map((event) => event.reason))).toEqual(new Set(["transition"]));
  });

  it("should purge the queue still pending for A and wait for its write in flight", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    let release: (() => void) | undefined;
    host.hooks.beforeWrite = (session) =>
      session.id === "h2a-api"
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : undefined;
    // The write to A settles while the station is holding B (within the 250 ms).
    host.hooks.beforeAcquire = (session) => {
      if (session.id === "h2a-tracker") setTimeout(() => release?.(), 0);
    };
    const held = h.holdDelays((ms) => ms === 250);
    h.step(
      (x) => {
        x.stdin.type("first");
        x.stdin.type("second");
        x.stdin.type("third");
        x.activate("h2a-tracker");
      },
      (x) => {
        held.release();
        x.stdin.type("for-b");
      },
      tick,
    );
    await h.run();
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    // The chunk in flight reached A; what was queued behind it was dropped.
    expect(api.writes).toEqual(["first"]);
    expect(tracker.writes.join("")).toBe("for-b");
    expect(h.of("input-purged")).toEqual([
      { type: "input-purged", bytes: "secondthird".length, reason: "transition" },
    ]);
  });

  it("should close the station when the detach byte is typed during a transition", async () => {
    const h = new Harness();
    const tracker = h.fleet.session("h2a-tracker");
    h.fleet.host("/fake/host-1.sock").hooks.beforeAcquire = (session) => {
      if (session.id === "h2a-tracker") h.stdin.type(DETACH);
    };
    h.step((x) => x.activate("h2a-tracker"));
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "detach" }]);
    expect(h.displayed()).toEqual(["h2a-api"]);
    // B was held for a moment and given back; nothing stays controlled.
    expect(tracker.controllerId).toBeNull();
    expect(h.heldByStation()).toEqual([]);
    expect(h.fleet.all().flatMap((session) => session.writes)).toEqual([]);
  });
});

describe("S1.5 replay: no terminal request, no reply, no side effect is replayed", () => {
  const ESC = "\x1b";
  const QUERIES = [
    `${ESC}[6n`, `${ESC}[?6n`, `${ESC}[5n`, `${ESC}[c`, `${ESC}[>c`, `${ESC}[=c`, `${ESC}[>q`,
    `${ESC}[?u`, `${ESC}[14t`, `${ESC}[16t`, `${ESC}[18t`, `${ESC}[21t`, `${ESC}[?2026$p`,
    `${ESC}P$qm${ESC}\\`, `${ESC}P+q544e${ESC}\\`, `${ESC}]4;1;?${ESC}\\`, `${ESC}]10;?\x07`,
    `${ESC}]11;?\x07`, `${ESC}]12;?\x07`, `${ESC}]52;c;?\x07`, "\x05",
  ];
  const SIDE_EFFECTS = [`${ESC}]52;c;aGVsbG8=\x07`, "\x07", `${ESC}]9;done\x07`, `${ESC}]777;notify;a;b\x07`];

  it("should filter the catch-up bytes and leave the live output untouched", async () => {
    const h = new Harness();
    const tracker = h.fleet.session("h2a-tracker");
    const k = 9;
    // History of B: k cursor-position requests, every family, a clipboard write, a bell.
    for (let i = 0; i < k; i += 1) tracker.emit(`history ${i}${ESC}[6n\r\n`);
    tracker.emit(QUERIES.join("q"));
    tracker.emit(SIDE_EFFECTS.join("s"));
    tracker.emit("history-end\r\n");
    let afterSwitch = -1;
    let beforeSwitch = -1;
    h.step(
      (x) => {
        beforeSwitch = x.stdout.mark();
        x.activate("h2a-tracker");
      },
      (x) => {
        afterSwitch = x.stdout.mark();
        // Live output of B, after the catch-up: this request must go through.
        tracker.emit(`live${ESC}[6n${ESC}]52;c;bGl2ZQ==\x07\x07`);
      },
      tick,
      tick,
    );
    await h.run();

    const catchUp = h.stdout.chunks.slice(beforeSwitch, afterSwitch).join("");
    const live = h.stdout.chunks.slice(afterSwitch).join("");
    expect(plain(catchUp)).toContain("history-end");

    // A terminal that answers everything is the oracle.
    const answering = async (data: string) => {
      const term = new XtermTerminal({ cols: 160, rows: 40, allowProposedApi: true });
      const replies: string[] = [];
      const clipboard: string[] = [];
      const notifications: string[] = [];
      let bells = 0;
      term.onData((reply) => replies.push(reply));
      term.onBell(() => {
        bells += 1;
      });
      term.parser.registerOscHandler(52, (payload) => {
        clipboard.push(payload);
        return true;
      });
      for (const code of [9, 99, 777]) {
        term.parser.registerOscHandler(code, (payload) => {
          notifications.push(`${code};${payload}`);
          return true;
        });
      }
      await writeTerm(term, data);
      term.dispose();
      return { replies, clipboard, notifications, bells };
    };
    // Zero request emitted during the catch-up ⇒ zero reply, zero side effect.
    expect(await answering(catchUp)).toEqual({ replies: [], clipboard: [], notifications: [], bells: 0 });
    for (const query of QUERIES.filter((q) => q.length > 1)) {
      expect(catchUp.includes(query), JSON.stringify(query)).toBe(false);
    }
    // Zero reply byte transmitted to the resumed CLI.
    expect(tracker.writes).toEqual([]);
    // The live output is not filtered: request, clipboard write and bell go out.
    const liveOutcome = await answering(live);
    expect(liveOutcome.replies.length).toBeGreaterThan(0);
    expect(liveOutcome.clipboard).toEqual(["c;bGl2ZQ=="]);
    expect(liveOutcome.bells).toBe(1);
    expect(live).toContain(`live${ESC}[6n`);
    // Off a TTY the station emits no sentinel of its own.
    expect(h.stdout.text()).not.toContain(`${ESC}[5n`);
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual(["skipped", "skipped"]);
  });

  it("should open the input as soon as the terminal answers the sentinel", async () => {
    const h = new Harness({ tty: true });
    const tracker = h.fleet.session("h2a-tracker");
    h.stdout.onWrite = (chunk) => {
      // #793: bytes typed once the session is painted, before the reply,
      // arrive during activation and are dropped, never replayed.
      if (chunk.includes(`${ESC}[5n`)) h.stdin.type(`junk${ESC}[0n`);
    };
    h.step((x) => x.activate("h2a-tracker"), (x) => x.stdin.type("after"), tick);
    await h.run();
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual(["answered", "answered"]);
    expect(h.delays).toContain(150);
    expect(tracker.writes.join("")).toBe("after");
    // Same rule at the first display: junk typed for api during its
    // activation reaches no session (I4); only fresh input after does.
    expect(h.fleet.session("h2a-api").writes).toEqual([]);
    const dropped = h.of("input-dropped").reduce((sum, event) => sum + event.bytes, 0);
    expect(dropped).toBe((`junk${ESC}[0n`.length) * 2);
  });

  it("should drop input coalesced behind the sentinel reply during activation", async () => {
    const h = new Harness({ tty: true });
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    let sentinels = 0;
    h.stdout.onWrite = (chunk) => {
      if (!chunk.includes(`${ESC}[5n`)) return;
      sentinels += 1;
      if (sentinels === 1) {
        // Coalesced in one read: garbage + ESC[0n + panel click + digit.
        // #793: the whole chunk arrives during activation, so the click and
        // the digit behind the reply are dropped, never dispatched later.
        h.stdin.type(`junk${ESC}[0n${PANEL_FOCUS_CLICK}3`);
      }
    };
    h.step(tick, tick);
    await h.run();
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual(["answered"]);
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(api.writes.join("")).toBe("");
    expect(tracker.writes.join("")).toBe("");
    const dropped = h.of("input-dropped").reduce((sum, event) => sum + event.bytes, 0);
    expect(dropped).toBe(`junk${ESC}[0n`.length + `${PANEL_FOCUS_CLICK}3`.length);
  });

  it("should answer a fragmented current sentinel and drop the surrounding input", async () => {
    const h = new Harness({ tty: true });
    h.stdout.onWrite = (chunk) => {
      if (!chunk.includes(`${ESC}[5n`)) return;
      h.stdin.type(`early${ESC}[0`);
      h.stdin.type("nafter-split");
    };
    h.step((x) => x.activate("h2a-tracker"), tick);
    await h.run();
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual(["answered", "answered"]);
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    expect(h.fleet.all().flatMap((session) => session.writes)).toEqual([]);
  });

  it("should drop input arriving after the sentinel reply while focus-in is in flight", async () => {
    const h = new Harness({ tty: true });
    const tracker = h.fleet.session("h2a-tracker");
    tracker.emit(`${ESC}[?1004h`);
    let releaseFocusIn: (() => void) | undefined;
    h.fleet.host("/fake/host-1.sock").hooks.beforeWrite = (session, data) => {
      if (session.id === "h2a-tracker" && data === `${ESC}[I`) {
        return new Promise<void>((resolve) => {
          releaseFocusIn = resolve;
        });
      }
      return undefined;
    };
    let sentinels = 0;
    h.stdout.onWrite = (chunk) => {
      if (!chunk.includes(`${ESC}[5n`)) return;
      sentinels += 1;
      h.stdin.type(`${ESC}[0n`);
      if (sentinels === 2) {
        // Arrives in a separate chunk after ESC[0n while FOCUS_IN is still pending.
        setTimeout(() => {
          h.stdin.type(`${PANEL_FOCUS_CLICK}`);
          h.stdin.type("1");
          releaseFocusIn?.();
        }, 0);
      }
    };
    h.step((x) => x.activate("h2a-tracker"), tick, tick);
    await h.run();
    // #793: the click and digit typed while focus-in was in flight arrived
    // during activation and are dropped: no switch back to api is requested,
    // so tracker is never left (no focus-out synthetic either).
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    expect(tracker.writes.join("")).toBe(`${ESC}[I`);
  });

  it("should open the input at the bounded delay when nothing answers, and swallow a late reply", async () => {
    const h = new Harness({ tty: true });
    const tracker = h.fleet.session("h2a-tracker");
    let sentinels = 0;
    let waiting: { release(): void; waiting(): number } | undefined;
    h.stdout.onWrite = (chunk) => {
      if (!chunk.includes(`${ESC}[5n`)) return;
      sentinels += 1;
      if (sentinels === 2) {
        // Second sentinel (the switch): hold its delay, type while it waits.
        waiting = h.holdDelays((ms) => ms === 150);
        setTimeout(() => {
          h.stdin.type("typed-too-early");
          waiting?.release();
        }, 0);
      }
    };
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        expect(x.of("sentinel").map((event) => event.outcome)).toEqual(["timeout", "timeout"]);
        // Two late replies are still owed: both are swallowed, even split.
        x.stdin.type(`ab${ESC}[0ncd`);
        x.stdin.type(`x${ESC}[`);
        x.stdin.type("0ny");
      },
      tick,
      (x) => {
        // No reply is owed any more: these bytes are plain input again.
        x.stdin.type(`${ESC}[0n`);
      },
      tick,
    );
    await h.run();
    expect(sentinels).toBe(2);
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual([
      "timeout",
      "timeout",
      "late-swallowed",
      "late-swallowed",
    ]);
    // #793: what was typed while the sentinel waited was dropped during
    // activation; the late replies never reach B either. Fresh input after
    // settlement (abcdxy and the plain ESC[0n) does.
    expect(tracker.writes.join("")).toBe(`abcdxy${ESC}[0n`);
  });

  it("should deliver a lone Esc typed while a late reply is still owed", async () => {
    const h = new Harness({ tty: true });
    const api = h.fleet.session("h2a-api");
    h.step((x) => x.stdin.type(ESC), tick, tick, (x) => x.stdin.type("z"), tick);
    await h.run();
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual(["timeout"]);
    expect(api.writes.join("")).toBe(`${ESC}z`);
  });

  it.each([
    { input: "fresh", swallowed: false },
    { input: "0nfresh", swallowed: true },
  ])("should only use an activation prefix to recognize a late reply ($input)", async ({ input, swallowed }) => {
    const h = new Harness({ tty: true });
    const tracker = h.fleet.session("h2a-tracker");
    const flush = h.holdDelays((ms) => ms === 25);
    let sentinels = 0;
    h.stdout.onWrite = (chunk) => {
      if (!chunk.includes(`${ESC}[5n`) || ++sentinels !== 2) return;
      h.stdin.type(`${ESC}[0n`);
      h.stdin.type(`${ESC}[`);
    };
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        expect(x.of("input-ready").at(-1)?.sessionId).toBe("h2a-tracker");
        expect(flush.waiting()).toBe(1);
        x.stdin.type(input);
        flush.release();
      },
      tick,
    );
    await h.run();
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual([
      "timeout", "answered", ...(swallowed ? ["late-swallowed"] : []),
    ]);
    expect(tracker.writes.join("")).toBe("fresh");
    expect(h.fleet.session("h2a-api").writes).toEqual([]);
  });
});

describe("S1.6 size: only the displayed session is resized", () => {
  it("should resize B once at the switch, never A, and A again only after the window changed", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    h.step(
      (x) => {
        expect(api.resizes).toEqual([{ cols: 128, rows: 40 }]);
        x.activate("h2a-tracker");
      },
      (x) => {
        // One resize of B, none of A.
        expect(tracker.resizes).toEqual([{ cols: 128, rows: 40 }]);
        expect(api.resizes).toHaveLength(1);
        x.activate("h2a-api");
      },
      (x) => {
        // Same geometry as when A was left: no resize request at all.
        expect(api.resizes).toHaveLength(1);
        // The window is resized while A is displayed: A alone follows.
        x.stdout.columns = 140;
        x.stdout.rows = 30;
        x.resizeListener?.();
      },
      (x) => {
        expect(api.resizes).toEqual([{ cols: 128, rows: 40 }, { cols: 108, rows: 30 }]);
        expect(tracker.resizes).toHaveLength(1);
        x.activate("h2a-tracker");
      },
      (x) => {
        // B gets the new geometry when it comes back, not before.
        expect(tracker.resizes).toEqual([{ cols: 128, rows: 40 }, { cols: 108, rows: 30 }]);
        expect(api.resizes).toHaveLength(2);
      },
    );
    await h.run();
    for (const other of h.fleet.all().filter((s) => !["h2a-api", "h2a-tracker"].includes(s.id))) {
      expect(other.resizes, other.id).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Step 4 — S1.4 modes oracle, S1.10 containment during the replay
// Step 5 — synthetic focus and mouse release, receipt before mode, no RIS
// ---------------------------------------------------------------------------

/** The real attach bar (disabled): its child-sized model contains the output. */
const realBar = (stdout: FakeOutput, sessionId: string): StationStatusBar =>
  createNativeStatusBar(sessionId, stdout as unknown as NodeJS.WriteStream, () => 0, false);

const E = "\x1b";
/** A child using every tracked mode and the untracked state of r2 annex D. */
const MODE_HEAVY =
  `${E}[?1049h${E}[?1000h${E}[?1006h${E}[?2004h${E}[?1004h${E}[>1u${E}[?25l` +
  `${E}[2;10r${E}[?7l${E}[?6h${E}[4h${E}(0${E}[4 q${E}]10;#ffffff\x07` +
  `${E}[1;1HALPHA-SCREEN`;
const PLAIN_B = `bravo line 1\r\nbravo line 2\r\n${E}[?2004h`;

function cellSignature(term: HeadlessTerm, y: number, x: number): string {
  const cell = term.buffer.active.getLine(y)?.getCell(x);
  if (!cell) return "<missing>";
  const fg = cell.isFgRGB() ? `rgb:${cell.getFgColor()}` : cell.isFgPalette() ? `pal:${cell.getFgColor()}` : "def";
  const bg = cell.isBgRGB() ? `rgb:${cell.getBgColor()}` : cell.isBgPalette() ? `pal:${cell.getBgColor()}` : "def";
  return `${JSON.stringify(cell.getChars() || " ")}/w${cell.getWidth()}/${fg}/${bg}/b${cell.isBold()}/i${cell.isInverse()}`;
}

function screenSignature(term: HeadlessTerm, fromCol = 0, toCol = term.cols): string[] {
  const rows: string[] = [];
  for (let y = 0; y < term.rows; y += 1) {
    let row = "";
    for (let x = fromCol; x < toCol; x += 1) row += cellSignature(term, y, x) + "|";
    rows.push(row);
  }
  return rows;
}

function terminalState(term: HeadlessTerm) {
  return {
    buffer: term.buffer.active.type,
    cursor: [term.buffer.active.cursorX, term.buffer.active.cursorY],
    modes: { ...term.modes },
    screen: screenSignature(term),
  };
}

async function outerAfter(data: string, cols = 160, rows = 40): Promise<HeadlessTerm> {
  const term = new XtermTerminal({ cols, rows, allowProposedApi: true, scrollback: 0 });
  await writeTerm(term, data);
  return term;
}

function modeFixture(overrides: Partial<HarnessOptions> = {}): Harness {
  const h = new Harness({ brokerProtected: true, statusBar: realBar, ...overrides });
  h.fleet.session("h2a-api").emit(MODE_HEAVY);
  h.fleet.session("h2a-tracker").emit(PLAIN_B);
  return h;
}

describe("S1.4 modes: A→B→A leaves the terminal as a fresh attach on A would", () => {
  it("should equal a fresh attach after A→B→A, with no mode of A active while B is shown", async () => {
    const h = modeFixture();
    const marks: number[] = [];
    h.listeners.push((event) => {
      if (event.type === "displayed") marks.push(h.stdout.mark());
    });
    h.step((x) => x.activate("h2a-tracker"), (x) => x.activate("h2a-api"), tick);
    await h.run();
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker", "h2a-api"]);

    const freshOn = async (sessionId: string) => {
      const tab = "core";
      const fresh = modeFixture({
        state: JSON.stringify({ version: 1, activeTab: tab, lastSessionByTab: { [tab]: sessionId }, compatGuards: {} }),
      });
      let mark = -1;
      fresh.listeners.push((event) => {
        if (event.type === "displayed") mark = fresh.stdout.mark();
      });
      await fresh.run();
      expect(fresh.displayed()).toEqual([sessionId]);
      return terminalState(await outerAfter(fresh.stdout.chunks.slice(0, mark).join("")));
    };

    const onB = terminalState(await outerAfter(h.stdout.chunks.slice(0, marks[1]).join("")));
    const backOnA = terminalState(await outerAfter(h.stdout.chunks.slice(0, marks[2]).join("")));
    const freshA = await freshOn("h2a-api");
    const freshB = await freshOn("h2a-tracker");

    // Oracle: full-width headless terminal, state and screen, cell by cell.
    expect(backOnA).toEqual(freshA);
    expect(onB).toEqual(freshB);
    // The fixture really exercises the modes: A is in the alternate screen…
    expect(freshA.buffer).toBe("alternate");
    expect(freshA.modes).toMatchObject({
      bracketedPasteMode: true,
      sendFocusMode: true,
      insertMode: true,
      originMode: true,
      wraparoundMode: false,
    });
    // …and none of that is active while B is displayed.
    expect(onB.buffer).toBe("normal");
    expect(onB.modes).toMatchObject({
      sendFocusMode: false,
      insertMode: false,
      originMode: false,
      wraparoundMode: true,
    });
    // The h2a-owned mouse survives every switch: a panel click is received.
    expect(onB.modes.mouseTrackingMode).not.toBe("none");
    expect(backOnA.modes.mouseTrackingMode).not.toBe("none");
    // Never a full reset.
    expect(h.stdout.text()).not.toContain(`${E}c`);
    expect(h.stdout.text()).toContain(`${E}[!p`);
  });

  it("should apply the t4 order of annex D without the erase: A undone, soft reset, neutral base, h2a mouse, B painted in place", async () => {
    const h = modeFixture();
    let mark = -1;
    h.step((x) => {
      mark = x.stdout.mark();
      x.activate("h2a-tracker");
    }, tick);
    await h.run();
    const out = h.stdout.since(mark);
    const at = (needle: string): number => {
      const index = out.indexOf(needle);
      expect(index, JSON.stringify(needle)).toBeGreaterThan(-1);
      return index;
    };
    const undoA = at(`${E}[?1049l`);
    const soft = at(`${E}[!p`);
    const base = at(`${E}[?7h${E}[?25h${E}[?6l${E}[4l${E}[0m${E}[0 q${E}(B\x0f`);
    const mouse = out.indexOf(`${E}[?1000h${E}[?1006h`, base);
    const replay = at("bravo line 1");
    expect(undoA).toBeLessThan(soft);
    expect(soft).toBeLessThan(base);
    expect(base).toBeLessThan(mouse);
    expect(mouse).toBeLessThan(replay);
    // Pane display (subject 2): nothing is erased at a switch, neither the
    // screen nor the scrollback; B overwrites A row by row, no line feed.
    // (The detach that ends the test leaves a clean screen: not a switch.)
    const switching = out.slice(0, out.lastIndexOf(`${E}[H${E}[2J`));
    expect(switching).not.toContain(`${E}[2J`);
    expect(switching).not.toContain(`${E}[3J`);
    expect(switching.slice(base)).not.toContain("\n");
    // The h2a mouse is never switched off by the switch itself.
    expect(out.slice(0, replay)).not.toContain(`${E}[?1000l`);
  });
});

describe("S1.10 containment during the replay (PANEL §4.1 (i) and (ii))", () => {
  it("should hold after the catch-up and after every live batch, panel open", async () => {
    // The panel holds the 32 columns on the left (ARCH r4 §3 L4): the child
    // area starts right after it.
    const panelCols = 32;
    const childCols = 160 - panelCols;
    const childRows = 40;
    const near = childCols - 2;
    // Corpus of PANEL L0.5.5: overlong lines, wide glyphs at the boundary,
    // out-of-range cursor moves, EL/ECH/ICH/DCH/REP, scrolls, ED, alt screen.
    const corpus = [
      `${E}[1;1H${"A".repeat(childCols)}OVERFLOW_WRAP_LINE\r\n${"B".repeat(childCols)}\bZ`,
      `${E}[4;1H${"X".repeat(childCols - 1)}中AFTER${E}[?7l${E}[6;1H${"Y".repeat(childCols + 5)}${E}[?7h`,
      `${E}[7;${near}H\tT${E}[8;${childCols + 20}HCUP${E}[${childRows + 10};${childCols + 15}HCLAMP${E}[9;1H${E}[${childCols + 25}GCHA`,
      `${E}[1;1H${E}[44m${E}[1;10H${E}[K${E}[2;15H${E}[1K${E}[3;5H${E}[2K${E}[4;${childCols - 4}H${E}[30X${E}[0m`,
      `${E}[5;1H${"0123456789".repeat(13).slice(0, childCols)}${E}[5;3H${E}[5@${E}[5;3H${E}[5P`,
      `${E}[6;${childCols - 3}HR${E}[15b`,
      `${E}[2;12r${E}[3;1HLINE_A${E}[2L${E}[1M${E}[2S${E}[1T${E}[r`,
      `${E}[4;10H${E}[J${E}[2;5H${E}[1J${E}[2J${E}[!p${E}[1;1HAFTER_DECSTR`,
      `${E}[?1049h${E}[1;1H${"M".repeat(childCols + 12)}${E}[3;1H${E}[2KALT_OK${E}[?1049l${E}[2;1HBACK_NORMAL`,
    ];
    const replayed = 5;
    const h = new Harness({ brokerProtected: true, statusBar: realBar });
    const tracker = h.fleet.session("h2a-tracker");
    for (const batch of corpus.slice(0, replayed)) tracker.emit(batch);
    const checkpoints: Array<{ label: string; mark: number; chunks: number }> = [];
    const checkpoint = (label: string): void => {
      checkpoints.push({ label, mark: h.stdout.mark(), chunks: tracker.chunks.length });
    };
    h.step((x) => x.activate("h2a-tracker"));
    h.step(() => checkpoint("catch-up"));
    corpus.slice(replayed).forEach((batch, index) => {
      h.step(() => tracker.emit(batch), () => checkpoint(`live-${replayed + index + 1}`));
    });
    await h.run();
    expect(checkpoints).toHaveLength(1 + corpus.length - replayed);

    let baseline: string[] | undefined;
    for (const point of checkpoints) {
      const outer = await outerAfter(h.stdout.chunks.slice(0, point.mark).join(""));
      const reference = await outerAfter(
        tracker.chunks.slice(0, point.chunks).map((chunk) => chunk.data).join(""),
        childCols,
        childRows,
      );
      // (ii) child cells equal the child-sized model.
      expect(outer.buffer.active.type, point.label).toBe(reference.buffer.active.type);
      expect(screenSignature(outer, panelCols, 160), `${point.label}: child area`).toEqual(
        screenSignature(reference),
      );
      expect(outer.buffer.active.cursorX, `${point.label}: cursor stays in the child area`).toBeGreaterThanOrEqual(panelCols);
      // (i) reserved cells equal the panel render: stable across every batch.
      const reserved = screenSignature(outer, 0, panelCols);
      baseline ??= reserved;
      expect(reserved, `${point.label}: reserved area`).toEqual(baseline);
      outer.dispose();
      reference.dispose();
    }
    // The reserved area really is the panel, not blank cells.
    const final = await outerAfter(h.stdout.chunks.slice(0, checkpoints.at(-1)!.mark).join(""));
    let header = "";
    for (let x = 0; x < panelCols; x += 1) header += final.buffer.active.getLine(0)?.getCell(x)?.getChars() || " ";
    // The panel title (French labels, inc5-2; one tree instead of tabs, ARCH r4 §3 L4).
    expect(header).toContain("Portefeuilles");
    final.dispose();
  });
});

describe("Step 5 — synthetic focus and mouse release, receipt before mode", () => {
  it.each([
    ["SGR", `${E}[?1000h${E}[?1006h`, `${E}[<0;10;5M`, `${E}[<0;10;5m`],
    ["urxvt", `${E}[?1000h${E}[?1015h`, `${E}[32;10;5M`, `${E}[35;10;5M`],
    ["X10 default", `${E}[?1000h`, `${E}[M${String.fromCharCode(32, 42, 37)}`, `${E}[M${String.fromCharCode(35, 42, 37)}`],
  ])("should release a held press in its %s encoding, then send focus-out, before leaving A", async (_label, modes, press, release) => {
    const h = new Harness({ brokerProtected: true });
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    api.emit(`${modes}${E}[?1004h`);
    tracker.emit(`${E}[?1004h`);
    h.step(
      (x) => {
        // A press in the CLI zone is forwarded to A; its release never comes.
        // The panel holds columns 1-32 on the left (ARCH r4 §3 L4): outer
        // column 42 is child column 10 (childX = outerX - R).
        x.stdin.type(`${E}[<0;${32 + 10};5M`);
      },
      (x) => {
        // t6 of the first display already told A that the terminal has the focus.
        expect(api.writes.join("")).toBe(`${E}[I${press}`);
        x.activate("h2a-tracker");
      },
      (x) => {
        // Same button, same coordinates, the encoding the press went out in.
        expect(api.writes.join("")).toBe(`${E}[I${press}${release}${E}[O`);
        // B asked for focus reporting and the terminal focus is not known lost.
        expect(tracker.writes.join("")).toBe(`${E}[I`);
        x.activate("h2a-api");
      },
      (x) => {
        expect(tracker.writes.join("")).toBe(`${E}[I${E}[O`);
        // No press is held any more: only focus-in on the way back.
        expect(api.writes.join("")).toBe(`${E}[I${press}${release}${E}[O${E}[I`);
      },
    );
    await h.run();
  });

  it("should send no synthetic focus-in while the outer terminal reported focus lost", async () => {
    const h = new Harness({ brokerProtected: true });
    const tracker = h.fleet.session("h2a-tracker");
    h.fleet.session("h2a-api").emit(`${E}[?1004h`);
    tracker.emit(`${E}[?1004h`);
    h.step(
      // The window lost the focus: the terminal says so (mode 1004 of A).
      (x) => x.stdin.type(`${E}[O`),
      (x) => x.activate("h2a-tracker"),
      (x) => expect(tracker.writes.join("")).toBe(""),
    );
    await h.run();
    // A: focus-in at its first display, the terminal's own focus-out (plain
    // input, forwarded), then the synthetic focus-out of the switch.
    expect(h.fleet.session("h2a-api").writes.join("")).toBe(`${E}[I${E}[O${E}[O`);
  });

  it("should publish the undo receipt before every h2a or child mode goes on", async () => {
    const h = modeFixture();
    h.step((x) => x.activate("h2a-tracker"), (x) => x.activate("h2a-api"), tick);
    await h.run();
    const timeline = h.stdout.timeline;
    const lastReceiptBefore = (index: number): string => {
      for (let i = index - 1; i >= 0; i -= 1) {
        if (timeline[i]!.kind === "receipt") return timeline[i]!.data;
      }
      return "<none>";
    };
    const activations: Array<[string, string]> = [
      [`${E}[22;0t`, `${E}[23;0t`], // title pushed ⇒ pop published first
      [`${E}[?1000h`, `${E}[?1000l`], // h2a mouse
      [`${E}[?1049h`, `${E}[?1049l`], // child alternate screen
      [`${E}[?2004h`, `${E}[?2004l`], // child bracketed paste
      [`${E}[?1004h`, `${E}[?1004l`], // child focus reporting
      [`${E}[?25l`, `${E}[?25h`], // child hidden cursor
    ];
    for (const [activation, undo] of activations) {
      const hits = timeline
        .map((entry, index) => ({ entry, index }))
        .filter(({ entry }) => entry.kind === "write" && entry.data.includes(activation));
      expect(hits.length, JSON.stringify(activation)).toBeGreaterThan(0);
      for (const { index } of hits) {
        expect(lastReceiptBefore(index), `receipt before ${JSON.stringify(activation)}`).toContain(undo);
      }
    }
    // While the station runs the receipt always knows the h2a mouse and title.
    const receipts = h.receipts.slice(0, -1);
    expect(receipts.length).toBeGreaterThan(4);
    for (const receipt of receipts) {
      expect(receipt).toContain(`${E}[?1000l`);
      expect(receipt).toContain(`${E}[23;0t`);
    }
    // A clean close leaves nothing to undo.
    expect(h.receipts.at(-1)).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Step 8 — the thirteen exit branches of runAttach (r2 M5) and reconnection
// ---------------------------------------------------------------------------

describe("Step 8 — no exit branch closes the station, except the three wanted ones", () => {
  it("should close on the end of stdin and release every lease", async () => {
    const h = new Harness();
    h.autoDetach = false;
    h.step((x) => x.activate("h2a-tracker"), (x) => x.stdin.emit("end"));
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "stdin-end" }]);
    // The active lease and the compatibility guard both went with the station.
    expect(h.heldByStation()).toEqual([]);
    expect(h.fleet.all().every((session) => session.status === "running")).toBe(true);
  });

  it("should close on a termination signal with every lease released and the terminal undone", async () => {
    const h = modeFixture({ brokerProtected: false });
    h.autoDetach = false;
    let mark = -1;
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        mark = x.stdout.mark();
        x.terminateListener?.();
      },
    );
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "terminate" }]);
    expect(h.heldByStation()).toEqual([]);
    const undo = h.stdout.since(mark);
    // Child modes of the displayed session, the h2a mouse and the title are undone.
    expect(undo).toContain(`${E}[?2004l`);
    expect(undo).toContain(`${E}[?1000l`);
    expect(undo).toContain(`${E}[23;0t`);
  });

  it("should turn a takeover of the displayed session into a card and stay alive", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    h.step(
      (x) => {
        // Another terminal takes the displayed session by force.
        api.controlElsewhere({ pid: 777, tty: "/dev/pts/3" });
        x.stdin.type("lost");
      },
      tick,
      (x) => {
        expect(x.of("card").map((e) => [e.kind, e.text])).toEqual([
          ["controlled-elsewhere", "api: controlled by pid 777 tty /dev/pts/3 since 2026-11-21T08:00:00.000Z"],
        ]);
        expect(plain(x.stdout.text())).toContain("[h2a] api: controlled by pid 777 tty /dev/pts/3");
        expect(plain(x.stdout.text())).toContain("[h2a] F12: panel · choose a session");
        // The lease is not taken back without a confirmation.
        expect(api.controllerId).toBe("elsewhere-2");
        expect(x.row("h2a-api")).toMatchObject({ controlledElsewhere: true });
        // The station is alive: another session can be displayed.
        x.activate("h2a-tracker");
      },
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
        x.stdin.type("alive");
      },
      tick,
    );
    await h.run();
    expect(api.writes).toEqual([]);
    expect(tracker.writes.join("")).toBe("alive");
    expect(api.acquireRequests).toBe(1);
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "detach" }]);
  });

  it("should take the session back only through an activation and its confirmation", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    h.step(
      () => void api.controlElsewhere({ pid: 777, tty: "/dev/pts/3" }),
      tick,
      (x) => x.activate("h2a-api"),
      (x) => {
        expect(x.of("switch-refused").map((e) => e.reason)).toEqual(["controlled-elsewhere"]);
        x.stdin.type("\r");
      },
      (x) => x.stdin.type("back"),
      tick,
    );
    await h.run();
    expect(h.displayed()).toEqual(["h2a-api", "h2a-api"]);
    expect(h.fleet.host("/fake/host-1.sock").log).toContain("acquire:h2a-api:takeover");
    expect(api.writes.join("")).toBe("back");
  });

  it.each([
    ["exits while followed", (s: FakeSession) => s.end(7), "ended", "api: session ended (exit code 7)"],
    [
      "is proven absent on read",
      (s: FakeSession) => void s.host.sessions.delete(s.id),
      "disappeared",
      "api: session disappeared",
    ],
  ] as const)("should show a card when the displayed session %s", async (_label, arrange, kind, text) => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    h.step(
      () => arrange(api),
      tick,
      (x) => {
        expect(x.of("card").map((e) => [e.kind, e.text])).toEqual([[kind, text]]);
        x.stdin.type("into-the-void");
        x.activate("h2a-tracker");
      },
      (x) => x.stdin.type("next"),
      tick,
    );
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    expect(tracker.writes.join("")).toBe("next");
    // Typed with no session to receive it: dropped, never delivered elsewhere.
    expect(h.of("input-dropped").some((e) => e.reason === "no-session")).toBe(true);
    expect(h.fleet.all().flatMap((s) => s.writes).join("")).toBe("next");
  });

  it("should show a card when a write finds the lease stale", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    h.fleet.host("/fake/host-1.sock").hooks.beforeWrite = (session) => {
      // The takeover lands between the keystroke and its delivery.
      if (session.id === "h2a-api" && session.controllerId === h.stationController) {
        session.controlElsewhere({ pid: 888, tty: "/dev/pts/5" });
      }
    };
    h.step((x) => x.stdin.type("x"), tick, tick);
    await h.run();
    expect(h.of("card").map((e) => e.kind)).toEqual(["controlled-elsewhere"]);
    expect(api.writes).toEqual([]);
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "detach" }]);
  });

  it("should reconnect to the same sessions and take their leases again without force", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    h.step(
      (x) => x.activate("h2a-tracker"),
      (x) => {
        expect(x.heldByStation()).toEqual(["h2a-api", "h2a-tracker"]);
        host.restart(host.generation);
        expect(x.heldByStation()).toEqual([]);
      },
      tick,
      tick,
      (x) => { x.now += 2_000; },
      h.waitUntil(x => x.of("reconnected").length > 0 && x.row("h2a-api").compatGuard === true, "refreshed guard row"),
      (x) => {
        expect(x.of("reconnected").map((e) => e.sessionId)).toEqual(["h2a-tracker"]);
        // Active lease and compatibility guard are back on the same generation.
        expect(x.heldByStation()).toEqual(["h2a-api", "h2a-tracker"]);
        expect(x.row("h2a-api").compatGuard).toBe(true);
        x.stdin.type("after-restart");
      },
      tick,
    );
    await h.run();
    expect(tracker.writes.join("")).toBe("after-restart");
    expect(api.writes).toEqual([]);
    expect(host.log.filter((entry) => entry.includes("takeover"))).toEqual([]);
    expect(h.of("guard").map((e) => [e.action, e.sessionId])).toEqual([
      ["kept", "h2a-api"],
      ["reacquired", "h2a-api"],
    ]);
    expect(h.persisted().state.compatGuards).toEqual({
      "h2a-api": { generation: host.generation, incarnation: "inc-1" },
    });
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
  });

  it.each(["before owner resolution", "before acquire"])("discards reconnect keys when a session is replaced %s", async (when) => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const pending = "keys for the original session";
    h.step(
      () => {
        host.down = true;
        host.restart(host.generation);
      },
      tick,
      (x) => {
        x.stdin.type(pending);
        if (when === "before owner resolution") api.incarnation = "replacement";
        else host.hooks.beforeAcquire = (session) => {
          if (session === api) session.incarnation = "replacement";
        };
        host.down = false;
      },
      h.waitUntil(x => x.of("card").some(event => event.sessionId === api.id) || x.of("reconnected").length > 0, "reconnect result"),
      (x) => {
        expect(x.of("reconnected")).toEqual([]);
        expect(x.of("input-purged")).toContainEqual({ type: "input-purged", bytes: pending.length, reason: "transition" });
        expect(api.controllerId).toBeNull();
        expect(api.writes).toEqual([]);
        x.now += 2_000;
      },
      tick,
      (x) => x.activate(api.id),
      h.waitUntil(x => x.displayed().length === 2, "explicit fresh open"),
      (x) => x.stdin.type("fresh keys"),
      tick,
    );
    await h.run();
    expect(api.writes).toEqual(["fresh keys"]);
  });

  it.each([
    ["ended during the reconnection", (s: FakeSession) => s.end(9), "ended", "api: session ended (exit code 9)"],
    [
      "controlled elsewhere at the reconnection",
      (s: FakeSession) => void s.controlElsewhere({ pid: 999, tty: "/dev/pts/8" }),
      "controlled-elsewhere",
      "api: controlled by pid 999 tty /dev/pts/8 since 2026-11-21T08:00:00.000Z",
    ],
    [
      "proven absent during the reconnection",
      (s: FakeSession) => void s.host.sessions.delete(s.id),
      "disappeared",
      "api: session disappeared",
    ],
  ] as const)("should show a card when the session is %s", async (_label, arrange, kind, text) => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    h.step(
      () => {
        host.restart(host.generation);
        arrange(api);
      },
      tick,
      tick,
      tick,
      (x) => {
        expect(x.of("card").map((e) => [e.kind, e.text])).toEqual([[kind, text]]);
        expect(x.of("reconnected")).toEqual([]);
        x.activate("h2a-tracker");
      },
      tick,
    );
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    expect(host.log.filter((entry) => entry.includes("takeover"))).toEqual([]);
  });

  it("should purge a saturated input queue with a notice and reopen the input after reconnection", async () => {
    const h = new Harness();
    const host = h.fleet.host("/fake/host-1.sock");
    const api = h.fleet.session("h2a-api");
    const flood = "f".repeat(40 * 1024);
    h.step(
      () => {
        host.down = true;
        host.restart(host.generation);
      },
      tick,
      (x) => {
        // Typed while the session is unreachable: queued, then over the bound.
        x.stdin.type(flood);
        x.stdin.type(flood);
        x.stdin.type("dropped-while-closed");
      },
      (x) => {
        expect(x.of("input-purged")).toEqual([
          { type: "input-purged", bytes: 2 * flood.length, reason: "queue-full" },
        ]);
        expect(x.of("notice").map((e) => e.key)).toContain("station.notice.inputPurged");
        expect(x.of("closed")).toEqual([]);
        host.down = false;
      },
      tick,
      tick,
      tick,
      (x) => {
        expect(x.of("reconnected").map((e) => e.sessionId)).toEqual(["h2a-api"]);
        x.stdin.type("reopened");
      },
      tick,
    );
    const code = await h.run();
    expect(code).toBe(0);
    // Nothing of the flood was delivered late; the input works again.
    expect(api.writes.join("")).toBe("reopened");
    expect(h.of("input-dropped").some((e) => e.reason === "closed")).toBe(true);
    expect(h.displayed()).toEqual(["h2a-api"]);
  });

  it("should leave the geometry and the lease of the other sessions untouched by a card", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    let guardEpoch = -1;
    h.step(
      (x) => x.activate("h2a-tracker"),
      () => {
        guardEpoch = api.controllerEpoch;
        tracker.end(1);
      },
      tick,
      tick,
      (x) => {
        expect(x.of("card").map((e) => e.kind)).toEqual(["ended"]);
        // The guard on A is the same lease; A was not resized nor written to.
        expect(api.controllerEpoch).toBe(guardEpoch);
        expect(api.controllerId).toBe(x.stationController);
        expect(api.resizes).toHaveLength(1);
        expect(api.writes).toEqual([]);
      },
    );
    await h.run();
  });
});

// ---------------------------------------------------------------------------
// Step 6 — S1.7b / D-A14–15: a wake on the session left, with INJ doubles
// ---------------------------------------------------------------------------

const MULTILINE_DRAFT = "first line\n\tindented  \nlast, unfinished";

describe("Step 6 — automatic message on the session that was left (INJ doubles)", () => {
  it("should let a qualified composer accept the wake once and keep the draft exact (mixed fleet)", async () => {
    const h = new Harness({ brokerProtected: true });
    const broker = h.broker();
    // Mixed test registry: A (api) has the test adapter, B (tracker) has none.
    broker.adapters.set("h2a-api", "qualified");
    const api = h.fleet.session("h2a-api");
    const tracker = h.fleet.session("h2a-tracker");
    let outcomes: string[] = [];
    h.step(
      (x) => x.stdin.type(MULTILINE_DRAFT),
      (x) => x.activate("h2a-tracker"),
      (x) => {
        // A is released on this host: a wake right now is deferred, not refused.
        expect(api.controllerId).toBeNull();
        outcomes.push(broker.deposit("h2a-api", "wake: continue"));
        x.now += 5_000;
      },
      () => {
        outcomes.push(broker.deposit("h2a-api", "wake: continue"));
        // The neighbour without adapter keeps its deposit, visibly refused.
        outcomes.push(broker.deposit("h2a-tracker", "wake: tracker"));
      },
      tick,
      tick,
      (x) => {
        expect(x.row("h2a-tracker").extraRows).toContainEqual({ id: "refusal", text: "refused-no-draft-adapter" });
        expect(x.row("h2a-tracker").draftCapability).toBe("refused-no-draft-adapter");
        expect(x.stateRows("h2a-api")).toEqual([]);
        x.activate("h2a-api");
      },
      (x) => x.stdin.type(" + more"),
      tick,
    );
    await h.run();

    expect(outcomes).toEqual(["deferred-recent-human", "submitted", "refused-no-draft-adapter"]);
    // Accepted exactly once; D0 is back, byte for byte, multi-line included.
    expect(broker.accepted).toEqual([{ sessionId: "h2a-api", text: "wake: continue" }]);
    expect(broker.composer.get("h2a-api")).toBe(`${MULTILINE_DRAFT} + more`);
    // Zero automatic byte on any PTY; B received nothing at all.
    expect(broker.automaticPtyBytes).toEqual([]);
    expect(tracker.writes).toEqual([]);
    expect(api.writes.join("")).toBe(`${MULTILINE_DRAFT} + more`);
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker", "h2a-api"]);
    expect(h.of("guard")).toEqual([]);
  });

  it("should keep every line usable with a visible refusal at 0/5 on a new host", async () => {
    const h = new Harness({ brokerProtected: true });
    const broker = h.broker();
    const api = h.fleet.session("h2a-api");
    h.step(
      (x) => x.stdin.type("draft"),
      (x) => x.activate("h2a-tracker"),
      (x) => {
        x.now += 5_000;
        expect(broker.deposit("h2a-api", "wake")).toBe("refused-no-draft-adapter");
      },
      tick,
      tick,
      (x) => {
        // A is not held by anyone: the refusal comes from the host, not a lease.
        expect(api.controllerId).toBeNull();
        expect(x.row("h2a-api")).toMatchObject({
          compatGuard: false,
          draftCapability: "refused-no-draft-adapter",
        });
        expect(x.row("h2a-api").extraRows).toContainEqual({ id: "refusal", text: "refused-no-draft-adapter" });
        x.activate("h2a-api");
      },
      (x) => x.stdin.type("-still-mine"),
      tick,
    );
    await h.run();
    // The deposit is kept, nothing was submitted, nothing was written for it.
    expect(broker.deposits).toEqual([{ sessionId: "h2a-api", text: "wake", outcome: "refused-no-draft-adapter" }]);
    expect(broker.accepted).toEqual([]);
    expect(broker.automaticPtyBytes).toEqual([]);
    expect(api.writes.join("")).toBe("draft-still-mine");
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker", "h2a-api"]);
  });

  it("should defer the legacy automation under a compatibility guard and drive after a confirmed release (old host)", async () => {
    const h = new Harness();
    const api = h.fleet.session("h2a-api");
    const drive = async (): Promise<string> => {
      // What the base `op drive` does: the 4 s human-activity lease, then text + CR.
      const client = h.fleet.host("/fake/host-1.sock").connect();
      try {
        const lease = await client.acquireAutomationControllerIfNoRecentHuman("h2a-api", "drive", 4_000);
        await client.write(lease, "automatic line\r");
        await client.releaseController(lease);
        return "driven";
      } catch {
        return "deferred";
      } finally {
        client.close();
      }
    };
    const results: string[] = [];
    h.autoDetach = false;
    h.step(
      (x) => x.stdin.type("partial draft"),
      (x) => x.activate("h2a-tracker"),
      (x) => {
        x.now += 5_000;
        expect(x.row("h2a-api")).toMatchObject({ compatGuard: true, draftCapability: "refused-no-capability" });
        void drive().then((result) => results.push(result));
      },
      tick,
      (x) => {
        expect(results).toEqual(["deferred"]);
        expect(api.writes.join("")).toBe("partial draft");
        // The confirmed "release" gesture: row, Enter, then Enter on the card.
        x.gesture("h2a-api", "guard-release");
      },
      (x) => {
        // The card wraps in the panel: its lines read as one sentence.
        expect(squashed(x.stdout.text())).toContain("Release api? A draft left there may then");
        expect(api.controllerId).toBe(x.stationController);
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        expect(api.controllerId).toBeNull();
        expect(x.row("h2a-api").compatGuard).toBe(false);
        x.now += 5_000;
        void drive().then((result) => results.push(result));
      },
      tick,
      (x) => x.stdin.type(DETACH),
    );
    await h.run();
    expect(results).toEqual(["deferred", "driven"]);
    expect(api.writes.join("")).toBe("partial draftautomatic line\r");
    expect(h.of("gesture")).toEqual([
      { type: "gesture", gesture: "guard-release", sessionId: "h2a-api", outcome: "released" },
    ]);
    expect(h.persisted().state.compatGuards).toEqual({});
  });

  it("should keep a session taken by force guarded, and offer to guard a session never displayed (old host)", async () => {
    const h = new Harness();
    const tracker = h.fleet.session("h2a-tracker");
    const conductor = h.fleet.session("h2a-conductor");
    h.step(
      (x) => {
        tracker.controlElsewhere({ pid: 4321, tty: "/dev/pts/7" });
        x.activate("h2a-tracker");
      },
      (x) => x.stdin.type("\r"),
      (x) => x.activate("h2a-api"),
      (x) => {
        // Taken by force, then left: it stays under the station's guard.
        expect(tracker.controllerId).toBe(x.stationController);
        expect(x.row("h2a-tracker").compatGuard).toBe(true);
        // A session never displayed can be guarded by a confirmed gesture.
        x.gesture("h2a-conductor", "guard-keep");
      },
      (x) => x.stdin.type("\r"),
      tick,
      (x) => {
        expect(conductor.controllerId).toBe(x.stationController);
        expect(x.row("h2a-conductor").compatGuard).toBe(true);
        // Guarded, never displayed: no byte and no resize ever reached it.
        expect(conductor.writes).toEqual([]);
        expect(conductor.resizes).toEqual([]);
      },
    );
    await h.run();
    expect(Object.keys(h.persisted().state.compatGuards).sort()).toEqual(["h2a-conductor", "h2a-tracker"]);
  });
});

// ---------------------------------------------------------------------------
// Step 7 — D-A05/A10/A13/A16/A17 recovery states and view, D-A18 manual pin
// ---------------------------------------------------------------------------

const HOSTILE_DRAFT = "line one  \r\n\x1b[2J\x1b]0;pwned\x07<b>html</b>\tend\n";

function keptDraft(overrides: Partial<DraftRecoveryRecord> = {}): DraftRecoveryRecord {
  return {
    sessionId: "h2a-api",
    applicationIncarnation: "app-1",
    requestId: "req-7",
    submission: "submitted",
    draft: "saved-for-recovery",
    byteLength: Buffer.byteLength(HOSTILE_DRAFT),
    ...overrides,
  };
}

function seedDraft(broker: FakeBroker, record: DraftRecoveryRecord, status: Partial<StationSessionDraftStatus> = {}): void {
  broker.status.set(record.sessionId, { submission: record.submission, drafts: [record], ...status });
  broker.vault.set(FakeBroker.key(record), Buffer.from(HOSTILE_DRAFT, "utf8"));
}

describe("Step 7 — recovery states, inert view and confirmed gestures (INJ doubles)", () => {
  it("should list per session the restitution state, the submission outcome and the dropped-on-app-exit count", async () => {
    const h = new Harness({ brokerProtected: true });
    const broker = h.broker();
    seedDraft(broker, keptDraft());
    broker.status.set("h2a-tracker", {
      submission: "uncertain",
      droppedOnAppExit: 3,
      drafts: [keptDraft({ sessionId: "h2a-tracker", requestId: "req-9", submission: "uncertain", draft: "restoring-on-ready" })],
    });
    h.step(tick, tick);
    await h.run();
    expect(h.row("h2a-api")).toMatchObject({ draftRecovery: "saved-for-recovery" });
    expect(h.row("h2a-api").extraRows).toContainEqual({
      id: "draft:app-1:req-7",
      text: "Draft kept — restitution to resume",
      activatable: true,
    });
    expect(h.row("h2a-tracker")).toMatchObject({ draftRecovery: "restoring-on-ready" });
    expect(h.stateRows("h2a-tracker")).toEqual([
      { id: "submission", text: "submission: uncertain" },
      { id: "dropped", text: "3 dropped-on-app-exit" },
      { id: "draft:app-1:req-9", text: "restoring-on-ready", activatable: true },
    ]);
    expect(plain(h.stdout.text())).toContain("3 dropped-on-app-exit");
    // Inc5-4 (B): the vertical separator takes one column of the panel.
    expect(plain(h.stdout.text())).toContain("Draft kept — restitution");
  });

  it("should show the complete draft inert, export the exact bytes and stay navigable", async () => {
    const h = new Harness({ brokerProtected: true });
    const broker = h.broker();
    seedDraft(broker, keptDraft({ retainedKeystrokes: 2 }));
    h.step(
      tick,
      (x) => x.gesture("h2a-api", "draft:app-1:req-7"),
      tick,
      (x) => {
        const text = plain(x.stdout.text());
        expect(text).toContain("Draft kept — restitution to");
        expect(text).toContain("message: submitted");
        expect(text).toContain("draft: saved-for-recovery");
        expect(text).toContain(`${Buffer.byteLength(HOSTILE_DRAFT)} bytes`);
        expect(text).toContain("2 keystrokes retained after");
        // The draft is painted as text: its CSI and OSC are visible, not executed.
        expect(text).toContain("␛[2J␛]0;pwned␇<b>html</b>␉end");
        // Export is selected first: Enter writes the raw bytes.
        x.stdin.type("\r");
      },
      tick,
      // Navigation stays possible: close the view and switch.
      (x) => x.stdin.type("\x1b"),
      (x) => x.activate("h2a-tracker"),
      tick,
    );
    await h.run();
    const exported = h.of("gesture").find((event) => event.gesture === "draft-export");
    expect(exported?.outcome).toMatch(/draft-exports\/h2a-api-req-7-\d+\.bin$/);
    const bytes = readFileSync(exported!.outcome);
    expect(Buffer.compare(bytes, Buffer.from(HOSTILE_DRAFT, "utf8"))).toBe(0);
    expect(statSync(exported!.outcome).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(exported!.outcome)).mode & 0o777).toBe(0o700);
    expect(readdirSync(dirname(exported!.outcome))).toHaveLength(1);
    expect(h.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
    // The draft never became a title, a clear screen or a session input.
    expect(h.stdout.text()).not.toContain("\x1b]0;pwned");
    expect(h.fleet.all().flatMap((session) => session.writes)).toEqual([]);
  });

  it("should replace and delete only after a confirmation, and show a host refusal", async () => {
    const h = new Harness({ brokerProtected: true });
    const broker = h.broker();
    const record = keptDraft();
    seedDraft(broker, record);
    broker.deleteOutcome = () => ({ ok: false, reason: "refused-transaction-not-settled" });
    broker.replaceOutcome = () => {
      // A proven restitution purges the content at the host.
      broker.vault.delete(FakeBroker.key(record));
      broker.status.set("h2a-api", { submission: "submitted", drafts: [{ ...record, draft: "restored" }] });
      return { ok: true };
    };
    h.step(
      tick,
      (x) => x.gesture("h2a-api", "draft:app-1:req-7"),
      tick,
      (x) => {
        // Delete: Tab twice, Enter asks, Esc withdraws — nothing was called.
        x.stdin.type("\t");
        x.stdin.type("\t");
        x.stdin.type("\r");
      },
      (x) => {
        expect(plain(x.stdout.text())).toContain("Enter: confirm · Esc: cancel");
        expect(broker.deleteCalls).toEqual([]);
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        expect(broker.deleteCalls).toHaveLength(1);
        expect(plain(x.stdout.text())).toContain("refused-transaction-not-settled");
        // Replace: Shift+Tab back to it, Enter, Enter.
        x.stdin.type("\x1b[Z");
        x.stdin.type("\r");
        x.stdin.type("\r");
      },
      tick,
      tick,
      (x) => {
        expect(broker.replaceCalls).toEqual([{ sessionId: "h2a-api", applicationIncarnation: "app-1", requestId: "req-7" }]);
        const text = plain(x.stdout.text());
        expect(text).toContain("draft: restored");
        expect(text).toContain("content purged after proven");
        expect(x.row("h2a-api").draftRecovery).toBe("none");
      },
    );
    await h.run();
    expect(h.of("gesture").map((event) => [event.gesture, event.outcome])).toEqual([
      ["draft-delete", "refused-transaction-not-settled"],
      ["draft-replace", "done"],
    ]);
  });

  it("should find the same recovery state after the station is closed and reopened (D-A16)", async () => {
    const first = new Harness({ brokerProtected: true });
    seedDraft(first.broker(), keptDraft({ submission: "uncertain" }));
    first.step(tick);
    await first.run();
    // A second station over the same hosts: the host is the authority.
    const second = new Harness({ brokerProtected: true });
    seedDraft(second.broker(), keptDraft({ submission: "uncertain" }));
    second.step(tick);
    await second.run();
    for (const h of [first, second]) {
      expect(h.row("h2a-api")).toMatchObject({ draftRecovery: "saved-for-recovery" });
      expect(h.row("h2a-api").extraRows).toContainEqual({ id: "submission", text: "submission: uncertain" });
    }
    // Uncertain: the station itself never asked for a new submission.
    expect(second.broker().accepted).toEqual([]);
    expect(second.broker().replaceCalls).toEqual([]);
  });
});

describe("Step 7 — D-A18 manual pin through set-manual-pin (INJ double)", () => {
  it("should set and remove the pin after a confirmation and display the value read from the host", async () => {
    const h = new Harness({ brokerProtected: true });
    const broker = h.broker();
    const tracker = h.fleet.session("h2a-tracker");
    h.step(
      tick,
      (x) => x.gesture("h2a-tracker", "pin-set"),
      (x) => {
        expect(plain(x.stdout.text())).toContain("Set manual-only on tracker?");
        // Nothing is sent before the confirmation.
        expect(broker.pinCalls).toEqual([]);
        x.stdin.type("\r");
      },
      tick,
      tick,
      (x) => {
        expect(broker.pinCalls).toEqual([{ sessionId: "h2a-tracker", incarnation: "inc-1", manualPin: true }]);
        expect(tracker.manualPin).toBe(true);
        expect(x.row("h2a-tracker").extraBadges).toEqual(["manual-only"]);
        // A pinned session refuses the automatic message, even after a switch.
        expect(broker.deposit("h2a-tracker", "wake")).toBe("refused-manual-pin");
        x.activate("h2a-tracker");
      },
      tick,
      tick,
      (x) => {
        expect(x.row("h2a-tracker").extraRows).toContainEqual({ id: "refusal", text: "refused-manual-pin" });
        x.gesture("h2a-tracker", "pin-remove");
      },
      (x) => x.stdin.type("\r"),
      tick,
      tick,
      (x) => {
        expect(tracker.manualPin).toBe(false);
        expect(x.row("h2a-tracker").extraBadges).toBeUndefined();
      },
    );
    await h.run();
    expect(h.of("gesture").map((event) => [event.gesture, event.outcome])).toEqual([
      ["pin-set", "acknowledged"],
      ["pin-remove", "acknowledged"],
    ]);
    expect(broker.pinCalls.map((call) => call.manualPin)).toEqual([true, false]);
  });

  it("should show to a second station, then to a reopened one, the value the host holds", async () => {
    const one = new Harness({ brokerProtected: true });
    one.fleet.session("h2a-tracker").manualPin = true;
    one.step(tick);
    await one.run();
    expect(one.row("h2a-tracker").extraBadges).toEqual(["manual-only"]);
    // The station state never stores the pin.
    expect(JSON.stringify(one.persisted().state)).not.toContain("manual");
    const reopened = new Harness({ brokerProtected: true });
    reopened.fleet.session("h2a-tracker").manualPin = true;
    reopened.step(tick);
    await reopened.run();
    expect(reopened.row("h2a-tracker").extraBadges).toEqual(["manual-only"]);
    expect(reopened.row("h2a-api").extraBadges).toBeUndefined();
  });

  it("should display the refusal of a stale incarnation and leave the pin unchanged", async () => {
    const h = new Harness({ brokerProtected: true });
    const tracker = h.fleet.session("h2a-tracker");
    h.step(
      tick,
      (x) => x.gesture("h2a-tracker", "pin-set"),
      (x) => {
        // The PTY was replaced between the gesture and its confirmation.
        tracker.incarnation = "inc-2";
        x.stdin.type("\r");
      },
      tick,
      tick,
    );
    await h.run();
    expect(h.of("gesture")).toEqual([
      { type: "gesture", gesture: "pin-set", sessionId: "h2a-tracker", outcome: "stale terminal session incarnation" },
    ]);
    expect(tracker.manualPin).toBeUndefined();
    expect(plain(h.stdout.text())).toContain("tracker: stale terminal session");
  });

  it("should offer no pin gesture on a host without the capability", async () => {
    const h = new Harness();
    h.step(tick, (x) => x.selectRow("h2a-tracker"), tick);
    await h.run();
    const rows = (h.row("h2a-tracker").extraRows ?? []).map((row) => row.id);
    // S2: the D1 gesture is replaced by its motif on an unverified row
    // (the fixture carries no resolved conversation); the pin behavior is
    // unchanged — still no pin gesture.
    expect(rows).toEqual(["respawn-unavailable", "guard-keep"]);
    expect(h.row("h2a-tracker").draftCapability).toBe("refused-no-capability");
  });
});

describe("Clean exit — no host connection outlives the station", () => {
  it("should close a host connection that was still being established when the station closed", async () => {
    const h = new Harness();
    const pending: Array<() => void> = [];
    h.step(
      (x) => {
        // The link to the second host is lost; the next refresh re-establishes it…
        x.fleet.host("/fake/host-2.sock").restart("gen-2b");
        x.now += 2_000;
        // …slowly: the connection is still being set up when Ctrl-\ is typed.
        x.connectGate = (socketPath) =>
          socketPath === "/fake/host-2.sock"
            ? new Promise<void>((resolve) => {
                pending.push(resolve);
              })
            : Promise.resolve();
      },
      tick,
      tick,
      (x) => x.stdin.type(DETACH),
    );
    h.autoDetach = false;
    let pendingAtClose = -1;
    h.afterStation = () => {
      // The station returned although connection attempts are still pending…
      pendingAtClose = pending.length;
      for (const release of pending.splice(0)) release();
    };
    // …and those late connections are closed, not kept (run() asserts it).
    await expect(h.run()).resolves.toBe(0);
    expect(pendingAtClose).toBeGreaterThan(0);
  });
});

describe("Inventory — endpoint publication between polls", () => {
  it("rechecks absence as a host starts publishing and sees it on the next poll", async () => {
    const h = new Harness();
    const path = "/fake/publishing.sock";
    h.absentEndpoints = [path];
    let publishing = false;
    const proveAbsent = vi.fn(async () => !publishing);
    h.proveAbsent = proveAbsent;
    let published: FakeHost;
    h.step(
      x => {
        expect(proveAbsent).toHaveBeenCalled();
        expect(x.lastSnapshot().degraded).toBe(false);
        proveAbsent.mockClear();
        publishing = true;
        x.now += 2_000;
      },
      x => {
        expect(proveAbsent).toHaveBeenCalled();
        x.absentEndpoints = [];
        published = x.fleet.host(path);
        published.add("h2a-published");
        x.now += 2_000;
      },
      x => {
        expect(published.connects).toBeGreaterThan(0);
        x.now += 1_000;
      },
      x => {
        expect(x.lastSnapshot().degraded).toBe(false);
      },
    );
    await h.run();
  });
});

describe("Launch — every session is held by another terminal (restore tabs still open)", () => {
  it("should open on the panel with no card pile-up, take nothing, and switch after one confirmation", async () => {
    const h = new Harness();
    for (const session of h.fleet.all()) session.controlElsewhere({ pid: 600, tty: "/dev/pts/2" });
    const tracker = h.fleet.session("h2a-tracker");
    h.step(
      (x) => {
        // Nothing is displayed, nothing was taken: one acquisition attempt each, no takeover.
        expect(x.displayed()).toEqual([]);
        expect(x.heldByStation()).toEqual([]);
        expect(x.fleet.all().map((session) => session.acquireRequests)).toEqual([1, 1, 1, 1, 1, 1, 1]);
        // The seven refusals of the launch are silent: no card is waiting.
        expect(x.of("card")).toEqual([]);
        expect(x.of("switch-refused")).toHaveLength(7);
        expect(plain(x.stdout.text())).toContain("[h2a] F12: panel · choose a session");
        // The panel has the keyboard: a digit activates without any click.
        x.stdin.type("3");
      },
      (x) => {
        expect(x.of("card").map((e) => e.kind)).toEqual(["controlled-elsewhere"]);
        x.stdin.type("\r");
      },
      (x) => x.stdin.type("mine-now"),
      tick,
    );
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.displayed()).toEqual(["h2a-tracker"]);
    expect(tracker.writes.join("")).toBe("mine-now");
    const takeovers = [...h.fleet.hosts.values()].flatMap((host) => host.log.filter((e) => e.includes("takeover")));
    expect(takeovers).toEqual(["acquire:h2a-tracker:takeover"]);
  });

  it("should say at launch which other terminal holds sessions, read from the controller states, and take nothing", async () => {
    const h = new Harness();
    const tracker = h.fleet.session("h2a-tracker");
    const spec = h.fleet.session("h2a-spec");
    // Another terminal holds two sessions on the same TTY before the launch.
    tracker.controlElsewhere({ pid: 4321, tty: "/dev/pts/7" });
    spec.controlElsewhere({ pid: 4321, tty: "/dev/pts/7" });

    const code = await h.run();

    expect(code).toBe(0);
    // One notice for the pair, read from the controller states.
    expect(h.of("notice").map((e) => e.key).filter((key) => key === "station.notice.otherController")).toHaveLength(1);
    expect(plain(h.stdout.text())).toContain(
      "another terminal holds 2 session(s): /dev/pts/7 (pid 4321); the host arbitrates each takeover.",
    );
    // Nothing was taken: no takeover was attempted and the foreign leases are intact.
    const takeovers = [...h.fleet.hosts.values()].flatMap((host) => host.log.filter((e) => e.includes("takeover")));
    expect(takeovers).toEqual([]);
    expect(tracker.controller).toMatchObject({ pid: 4321, tty: "/dev/pts/7" });
    expect(spec.controller).toMatchObject({ pid: 4321, tty: "/dev/pts/7" });
    expect(h.displayed()).toEqual(["h2a-api"]);
  });
});

// ---------------------------------------------------------------------------
// S2 — relaunch file, gestures and guards (plan 09-S2)
// ---------------------------------------------------------------------------

/** S2 UUIDs with distinct conversations (dedup is on the sid). */
const S2C1 = "33333333-3333-4333-8333-333333333331";
const S2C2 = "33333333-3333-4333-8333-333333333332";
const S2C3 = "33333333-3333-4333-8333-333333333333";

/** Walk the panel to a restorable row and press Enter on it. */
function walkToRestorableRow(h: Harness, tabTitle: string, key: string): void {
  const snapshot = h.lastSnapshot();
  const ws = snapshot.workspaces.find((w) => w.title === tabTitle);
  if (!ws) throw new Error(`no tab ${tabTitle}`);
  // The restorable section folds under its portfolio in the tree (ARCH r4
  // §3 L4): walk to the tab's section header, unfold it, then step down to
  // the row and press Enter.
  const header = ws.restorableHeader ?? `${(ws.restorable ?? []).length} restorable`;
  const portfolioRow = panelTreeRows(h).findIndex((text) => new RegExp(`^[▾▸] ${escapeRegExp(tabTitle)}\\b`).test(text));
  let seenPortfolio = false;
  h.walkTo((text) => {
    if (!seenPortfolio) {
      seenPortfolio = new RegExp(`^[▾▸] ${escapeRegExp(tabTitle)}\\b`).test(text);
      return false;
    }
    // The header row may be cut to the panel width (ending with "…").
    const shown = text.trim().replace(/^[▸▾] /, "").replace(/…$/, "");
    return /^\s*[▸▾] /.test(text) && shown.length > 0 && header.startsWith(shown);
  }, `restorable section of ${tabTitle} (portfolio row ${portfolioRow})`);
  h.stdin.type("\r");
  const rows = ws.restorable ?? [];
  const rowIndex = rows.findIndex((r) => r.key === key);
  if (rowIndex < 0) throw new Error(`no restorable row ${key}`);
  for (let i = 0; i <= rowIndex; i += 1) h.stdin.type("j");
  h.stdin.type("\r");
}

/** The restorable row `key` of the last snapshot, whatever its portfolio. */
function restorableRow(h: Harness, key: string) {
  return h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []).find((r) => r.key === key);
}

/** Wait (bounded) for the launch file to settle its calls after the run. */
function waitForExecCalls(h: Harness, count: number): () => Promise<void> {
  return async () => {
    for (let i = 0; i < 500 && h.execCalls.length < count; i += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
}

function restartJson(strategy: "soft" | "hard", id: string): string {
  return JSON.stringify({
    kind: "h2a.restart.result",
    version: 1,
    ok: true,
    scope: "session",
    sessions: [
      {
        id,
        name: id,
        requested: "restart",
        state: "completed",
        gatewayMode: "direct",
        restarted: true,
        strategy,
        ptyPreserved: strategy === "soft",
      },
    ],
  });
}

describe("S2 launch file: detached, one at a time, in plan order, never ahead of input", () => {
  it("should relaunch exactly the launch decisions of the plan, detached, one at a time, in plan order", async () => {
    const h = new Harness({
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
        // No resolved conversation: listed with its motif, never launched.
        // (An unverified-argv row can no longer be modelled here: every
        // enrollable registry tool now has a verified resume argv, and a
        // tool outside the closed RegistryTool set is dropped by the
        // registry reader. That motif is pinned at the row-builder level
        // in right-panel-snapshot.test.ts.)
        { id: "h2a-k3", project: "h2a", label: "k3", host: "", mtime: 1_700_000_030_000 },
      ],
    });
    // The first relaunch stays in flight until the owner typed: the loop
    // never waits for it, and the second starts only after the keystroke.
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    h.execGate = async () => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (calls === 1) await firstHeld;
      } finally {
        inFlight -= 1;
      }
    };
    const live = () => h.fleet.session("h2a-live");
    h.step(
      (x) => {
        // The launch file is already working while the station displays.
        expect(x.displayed()).toEqual(["h2a-live"]);
        expect(x.execCalls).toHaveLength(1);
        x.stdin.type("x");
      },
      (x) => {
        expect(live().writes.join("")).toBe("x");
        releaseFirst();
      },
      tick,
      tick,
      (x) => {
        expect(x.execCalls).toHaveLength(2);
      },
    );
    h.afterStation = waitForExecCalls(h, 2);
    const code = await h.run();

    expect(code).toBe(0);
    // Exactly the launch decisions: tokens, detached, in plan order.
    expect(h.execCalls.map((call) => call.args)).toEqual([
      ["run", "claude", `${h.home}/src/h2a`, "--resume", S2C1, "--name", "k1", "--no-attach"],
      ["run", "claude", `${h.home}/src/h2a`, "--resume", S2C2, "--name", "k2", "--no-attach"],
    ]);
    expect(maxInFlight).toBe(1);
    // queued, started and done in plan order; the unresolved row never enters the file.
    expect(h.of("relaunch").map((e) => [e.key, e.phase])).toEqual([
      ["registry:h2a-k1", "queued"],
      ["registry:h2a-k2", "queued"],
      ["registry:h2a-k1", "started"],
      ["registry:h2a-k1", "done"],
      ["registry:h2a-k2", "started"],
      ["registry:h2a-k2", "done"],
    ]);
    // The unresolved row stays listed with its motif, never launched.
    const rows = h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    expect(rows.find((r) => r.key === "registry:h2a-k3")).toMatchObject({
      reason: "unresolved-conversation",
    });
    expect(rows.find((r) => r.key === "registry:h2a-k3")?.relaunch).toBeUndefined();
  });

  it("should relaunch dead muse, agy and vibe sessions by conversation id", async () => {
    const h = new Harness({
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-m1", project: "h2a", label: "m1", host: "", mtime: 1_700_000_060_000, convId: S2C1, tool: "muse" },
        { id: "h2a-a1", project: "h2a", label: "a1", host: "", mtime: 1_700_000_050_000, convId: S2C2, tool: "agy" },
        { id: "h2a-v1", project: "h2a", label: "v1", host: "", mtime: 1_700_000_040_000, convId: S2C3, tool: "vibe" },
      ],
    });
    // Hold the station open until the launch file drained all three:
    // with no step queued the harness detaches at the first idle tick,
    // and a station that ends abandons still-queued relaunches (the
    // two-launch cases only win that race by timing).
    h.step(h.waitUntil((x) => x.execCalls.length >= 3, "the three relaunches"));
    h.afterStation = waitForExecCalls(h, 3);
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.execCalls.map((call) => call.args)).toEqual([
      ["run", "muse", `${h.home}/src/h2a`, "--resume", S2C1, "--name", "m1", "--no-attach"],
      ["run", "agy", `${h.home}/src/h2a`, "--resume", S2C2, "--name", "a1", "--no-attach"],
      ["run", "vibe", `${h.home}/src/h2a`, "--resume", S2C3, "--name", "v1", "--no-attach"],
    ]);
  });

  it("should relaunch nothing at launch with --lazy and list the selected sessions as deferred", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
      ],
    });
    // --lazy with configured portfolios is the read-only consultation (inc1,
    // ARCH r4 §3 L4): it opens at once and hydrates its rows asynchronously.
    h.step(h.waitUntil((x) => restorableRow(x, "registry:h2a-k1") !== undefined, "the hydrated registry:h2a-k1 row"));
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.execCalls).toEqual([]);
    // A deferred line emits no file event: it waits for its gesture.
    expect(h.of("relaunch")).toEqual([]);
    const rows = h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    expect(rows.find((r) => r.key === "registry:h2a-k1")).toMatchObject({ state: "deferred" });
  });

  it("should open on the panel with nothing displayed when only restorable sessions exist", async () => {
    const h = new Harness({
      station: { lazy: true },
      sessions: [],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
      ],
    });
    const code = await h.run();
    // With --lazy nothing is displayed before a gesture, and nothing launched.
    expect(code).toBe(0);
    expect(h.displayed()).toEqual([]);
    expect(h.execCalls).toEqual([]);
    // NB-10: the all-dead fixture opens one tab per group, config order,
    // `other` last. A configured portfolio keeps its header even when empty
    // (ARCH r4 §3 L4, « Un portefeuille vide garde son titre »).
    expect(h.lastSnapshot().workspaces.map((w) => w.title)).toEqual(["core", "docs", "lab"]);
  });

  it("should open on the tab of the group argument", async () => {
    const h = new Harness({ station: { group: "docs" } });
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.displayed()).toEqual(["h2a-spec"]);
    expect(h.panelTab).toBe(1);
  });

  it("should warn on a group argument that matches no tab and open on the remembered tab", async () => {
    const h = new Harness({ station: { group: "nope" } });
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(h.of("notice").map((e) => e.key)).toContain("station.notice.groupUnknown");
    expect(plain(h.stdout.text())).toContain('group "nope" matches no tab');
  });

  it("should launch only the launch decisions when the plan caps the window, keeping capped gestures out of the file", async () => {
    const h = new Harness({
      layoutConfig: {
        layout: {
          maxPerWindow: 2,
          sharedWindows: 1,
          groups: [{ title: "core", projects: ["h2a"] }],
        },
      },
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
      ],
    });
    h.afterStation = async () => {
      await waitForExecCalls(h, 1)();
      for (
        let i = 0;
        i < 500 &&
        !h.of("relaunch").some((e) => e.key === "registry:h2a-k1" && e.phase === "done");
        i += 1
      ) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    };
    const code = await h.run();

    expect(code).toBe(0);
    // The capped row never enters the file: one call, the launch decision.
    expect(h.execCalls.map((call) => call.args)).toEqual([
      ["run", "claude", `${h.home}/src/h2a`, "--resume", S2C1, "--name", "k1", "--no-attach"],
    ]);
    expect(h.of("relaunch").map((e) => [e.key, e.phase])).toEqual([
      ["registry:h2a-k1", "queued"],
      ["registry:h2a-k1", "started"],
      ["registry:h2a-k1", "done"],
    ]);
    // The capped row keeps its gesture outside the file, listed as deferred.
    // (The launch row settles `done` in the file; its painted state is
    // incidental to the detach timing, so only the file proves the launch.)
    const rows = h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    expect(rows.find((r) => r.key === "registry:h2a-k1")).toMatchObject({ reason: "launch" });
    expect(rows.find((r) => r.key === "registry:h2a-k1")?.relaunch).toBeDefined();
    expect(rows.find((r) => r.key === "registry:h2a-k2")).toMatchObject({
      reason: "launch-cap",
      state: "deferred",
    });
    expect(rows.find((r) => r.key === "registry:h2a-k2")?.relaunch).toBeDefined();
  });

  it("should list a dead tmux session and a legacy row under view unknown with zero port calls", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-t1", project: "h2a", label: "t1", host: "", mtime: 1_700_000_050_000, convId: S2C1, kind: "local-tmux" },
        { id: "h2a-g1", project: "h2a", label: "g1", host: "", mtime: 1_700_000_040_000, convId: S2C2, kind: "local" },
      ],
    });
    // --lazy with configured portfolios is the read-only consultation (inc1,
    // ARCH r4 §3 L4): it opens at once and hydrates its rows asynchronously.
    h.step(h.waitUntil((x) => restorableRow(x, "registry:h2a-g1") !== undefined, "the hydrated registry:h2a-g1 row"));
    const code = await h.run();

    expect(code).toBe(0);
    // The station never reads tmux and relaunches neither row.
    expect(h.execCalls).toEqual([]);
    const rows = h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    for (const key of ["registry:h2a-t1", "registry:h2a-g1"]) {
      expect(rows.find((r) => r.key === key)).toMatchObject({ reason: "unknown-view" });
      expect(rows.find((r) => r.key === key)?.relaunch).toBeUndefined();
    }
    expect(
      rows.flatMap((r) => r.relaunch?.args ?? []).some((arg) => arg === "--tmux"),
    ).toBe(false);
  });

  it("should paint a capped row outside --lazy with its motif alone, never deferred (NB-14)", async () => {
    const layoutConfig = {
      layout: {
        maxPerWindow: 2,
        sharedWindows: 1,
        groups: [{ title: "core", projects: ["h2a"] }],
      },
    };
    const live = {
      id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000,
    };
    const dead = [
      { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
      { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
    ];
    const eager = new Harness({ layoutConfig, sessions: [live], deadSessions: dead });
    eager.afterStation = waitForExecCalls(eager, 1);
    expect(await eager.run()).toBe(0);
    // Outside --lazy the capped gesture keeps its row state but paints the
    // motif alone: no deferred (--lazy) claim.
    const eagerRows = eager.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    expect(eagerRows.find((r) => r.key === "registry:h2a-k2")).toMatchObject({
      reason: "launch-cap",
      state: "deferred",
      reasonText: "launch cap",
      stateText: "",
    });

    // Same plan without a configured portfolio: --lazy then lists (no consultation).
    const lazy = new Harness({
      layoutConfig: { layout: { ...layoutConfig.layout, groups: [] } },
      station: { lazy: true },
      sessions: [live],
      deadSessions: dead,
    });
    // --lazy with configured portfolios is the read-only consultation (inc1,
    // ARCH r4 §3 L4): it opens at once and hydrates its rows asynchronously.
    lazy.step(lazy.waitUntil((x) => restorableRow(x, "registry:h2a-k2") !== undefined, "the hydrated registry:h2a-k2 row"));
    expect(await lazy.run()).toBe(0);
    // Under --lazy the same row keeps the deferred state text.
    const lazyRows = lazy.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    expect(lazyRows.find((r) => r.key === "registry:h2a-k2")).toMatchObject({
      reason: "launch-cap",
      state: "deferred",
      stateText: "deferred (--lazy)",
    });
    expect(lazy.execCalls).toEqual([]);
  });

  it("should paint a capped row relaunch failure with its motif and state (B-10)", async () => {
    const layoutConfig = {
      layout: {
        maxPerWindow: 2,
        sharedWindows: 1,
        groups: [{ title: "core", projects: ["h2a"] }],
      },
    };
    const live = {
      id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000,
    };
    // B-11: the long label proves the state survives truncation at the
    // default panel width (32): the state paints before the motif.
    const dead = [
      { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
      { id: "h2a-k2", project: "h2a", label: "h2a-spec", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
    ];
    const h = new Harness({ layoutConfig, sessions: [live], deadSessions: dead });
    // k1 launches at startup (default issue); the capped h2a-spec relaunch fails.
    h.execOutcomes = [
      { ok: true, stdout: "{}" },
      { ok: false, code: "exit-nonzero", stdout: "", stderr: "" },
    ];
    let releaseK2!: () => void;
    const k2Held = new Promise<void>((resolve) => {
      releaseK2 = resolve;
    });
    h.execGate = async (request) => {
      const nameIndex = request.args.indexOf("--name");
      if (request.args[nameIndex + 1] === "h2a-spec") await k2Held;
    };
    const cappedRow = () =>
      h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []).find((r) => r.key === "registry:h2a-k2");
    // B-11: paint marks so each screen assertion only sees output painted
    // after its own phase (the cumulative buffer already holds older rows).
    let markLaunching = 0;
    let markBeforeSettle = 0;
    h.step(
      (x) => {
        walkToRestorableRow(x, "core", "registry:h2a-k2");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch h2a-spec?");
        x.stdin.type("\r");
        markLaunching = x.stdout.mark();
      },
      tick, tick, tick, tick, tick, tick, tick, tick,
      (x) => {
        // k1 settled from the launch file; h2a-spec is parked at the gate, launching.
        expect(x.execCalls).toHaveLength(2);
        expect(cappedRow()).toMatchObject({
          reason: "launch-cap",
          state: "launching",
          stateText: expect.stringMatching(/^relaunching( for \d+ s)?$/),
        });
        // B-11: the state paints before the motif, so it survives the
        // 32-column truncation (motif-first would cut it off).
        expect(squashed(x.stdout.since(markLaunching))).toContain("relaunching");
        markBeforeSettle = x.stdout.mark();
        releaseK2();
      },
      tick, tick, tick, tick, tick, tick, tick, tick,
      (x) => {
        expect(x.execCalls).toHaveLength(2);
        expect(cappedRow()).toMatchObject({
          reason: "launch-cap",
          state: "failed",
          code: "exit-nonzero",
          stateText: "relaunch failed (exit-nonzero)",
        });
        // B-11 red: only output painted after the relaunch settled may prove
        // the failed state is on screen (the buffer already holds older rows).
        expect(squashed(x.stdout.since(markBeforeSettle))).toContain("relaunch failed");
      },
    );
    h.afterStation = waitForExecCalls(h, 2);
    const code = await h.run();
    expect(code).toBe(0);
  });

  it("should paint a capped row relaunch failure state-first in French (B-11)", async () => {
    const layoutConfig = {
      layout: {
        maxPerWindow: 2,
        sharedWindows: 1,
        groups: [{ title: "core", projects: ["h2a"] }],
      },
    };
    const live = {
      id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000,
    };
    const dead = [
      { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
      { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
    ];
    const h = new Harness({ layoutConfig, sessions: [live], deadSessions: dead, station: { locale: "fr" } });
    // k1 launches at startup (default issue); the capped k2 relaunch fails.
    h.execOutcomes = [
      { ok: true, stdout: "{}" },
      { ok: false, code: "exit-nonzero", stdout: "", stderr: "" },
    ];
    let releaseK2!: () => void;
    const k2Held = new Promise<void>((resolve) => {
      releaseK2 = resolve;
    });
    h.execGate = async (request) => {
      const nameIndex = request.args.indexOf("--name");
      if (request.args[nameIndex + 1] === "k2") await k2Held;
    };
    const cappedRow = () =>
      h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []).find((r) => r.key === "registry:h2a-k2");
    let markBeforeSettle = 0;
    h.step(
      (x) => {
        walkToRestorableRow(x, "core", "registry:h2a-k2");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relancer k2 ?");
        x.stdin.type("\r");
      },
      tick, tick, tick, tick, tick, tick, tick, tick,
      (x) => {
        expect(x.execCalls).toHaveLength(2);
        expect(cappedRow()).toMatchObject({
          reason: "launch-cap",
          state: "launching",
          stateText: expect.stringMatching(/^relance en cours( depuis \d+ s)?$/),
        });
        markBeforeSettle = x.stdout.mark();
        releaseK2();
      },
      tick, tick, tick, tick, tick, tick, tick, tick,
      (x) => {
        expect(x.execCalls).toHaveLength(2);
        expect(cappedRow()).toMatchObject({
          reason: "launch-cap",
          state: "failed",
          code: "exit-nonzero",
          stateText: "relance en échec (exit-nonzero)",
        });
        // B-11 red (fr): motif-first would paint only the motif at 32 cols.
        expect(squashed(x.stdout.since(markBeforeSettle))).toContain("relance en échec");
      },
    );
    h.afterStation = waitForExecCalls(h, 2);
    const code = await h.run();
    expect(code).toBe(0);
  });

  it("should never list a live session as restorable, even with a resolved conversation (B-8)", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000, convId: S2C1 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C2 },
      ],
    });
    // --lazy with configured portfolios is the read-only consultation (inc1,
    // ARCH r4 §3 L4): it opens at once and hydrates its rows asynchronously.
    h.step(h.waitUntil((x) => restorableRow(x, "registry:h2a-k1") !== undefined, "the hydrated registry:h2a-k1 row"));
    const code = await h.run();
    expect(code).toBe(0);
    // The live session stays a live line: no restorable row names it, even
    // though its conversation is resolved and the tmux view is unknown.
    const rows = h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    expect(rows.find((r) => r.key === "registry:h2a-live")).toBeUndefined();
    expect(rows.find((r) => r.key === "registry:h2a-k1")).toMatchObject({ reason: "launch" });
  });
});

describe("explicit pane stop", () => {
  const name = "h2a-pane-stop";
  const socket = "/fake/host-1.sock";

  function fixture(facet: "cli" | "shell" | "other" | "unknown", mode?: { current: string }) {
    const h = new Harness({
      sessions: [{
        id: name,
        project: "h2a",
        label: "pane stop fixture",
        host: socket,
        mtime: 1_700_000_100_000,
        convId: S2C1,
      }],
      ...(mode !== undefined
        ? {
            panel: {
              loadSnapshot: ({ currentSessionId, seenDecisionKeys }: { currentSessionId: string | undefined; seenDecisionKeys: ReadonlySet<string> }) => {
                if (mode.current === "failed") throw new Error("refresh unavailable");
                return buildRightPanelSnapshot({
                  currentSessionId: currentSessionId ?? "",
                  seenDecisionKeys,
                  groups: [{
                    title: "h2a",
                    ...(mode.current === "read-only" ? { readOnlyReason: "registry unreadable" } : {}),
                    sessions: mode.current === "gone"
                      ? []
                      : [{ id: name, label: "pane stop fixture", status: "running", mtimeMs: 1_700_000_100_000 }],
                  }],
                  decisions: [],
                });
              },
            },
          }
        : {}),
    });
    const session = h.fleet.session(name);
    session.facet = facet;
    session.foregroundProcessGroup = 123;
    const stop = vi.fn((fence: NativePaneStopFence) => {
      expect(fence).toMatchObject({ id: name, incarnation: session.incarnation });
      session.end(0);
    });
    h.fleet.host(socket).onPaneStop = stop;
    return { h, session, stop, path: join(h.home, "registry.json") };
  }

  it("pane_stop_terminates_native_pty_and_preserves_manual_conversation", async () => {
    await import("../index.js");
    const { h, session, stop, path } = fixture("cli");
    const { entries } = JSON.parse(readFileSync(path, "utf8")) as { entries: RegistryEntry[] };
    entries[0]!.launchConfigCapturedAt = "2026-01-01T00:00:00.000Z";
    entries[0]!.remoteControlName = "custom-control";
    writeFileSync(path, JSON.stringify({ version: 1, entries }));
    h.step(
      (x) => x.gesture(name, "pane-stop"),
      h.waitUntil((x) => squashed(x.stdout.text()).includes(`Stop ${name}?`), "stop confirmation"),
      (x) => {
        expect(session.status).toBe("running");
        expect(stop).not.toHaveBeenCalled();
        x.stdin.type("\r");
      },
      h.waitUntil((x) => x.of("gesture").some((event) => event.gesture === "pane-stop"), "pane stop outcome", 4000),
    );
    await h.run();
    expect(stop, squashed(h.stdout.text()).slice(-400)).toHaveBeenCalledOnce();
    expect(session.status).toBe("exited");
    expect(session.writes).toEqual([]);
    expect(h.execCalls).toEqual([]);
    const registryRead = loadRegistry(path);
    expect(registryRead).toMatchObject({
      state: "ok",
      entries: [{ convId: S2C1, restorePolicy: "manual", stopIntent: { state: "effect.succeeded" } }],
    });
    if (registryRead.state !== "ok") {
      throw new Error("could not load stopped registry row");
    }
    expect(ownerStoppedRestartIdentity(registryRead.entries[0]!)).toMatchObject({
      state: "verified",
      convId: S2C1,
      launch: { remoteControlName: "custom-control" },
    });
  });

  it("pane_stop_refuses_without_fresh_managed_row", async () => {
    await import("../index.js");
    for (const kind of ["failed", "read-only", "gone"] as const) {
      const mode = { current: "good" };
      const { h, session, stop, path } = fixture("cli", mode);
      h.step(
        h.waitUntil((x) => x.displayed().includes(name), "pane row displayed"),
        (x) => x.gesture(name, "pane-stop"),
        h.waitUntil((x) => squashed(x.stdout.text()).includes(`Stop ${name}?`), "stop confirmation"),
        (x) => {
          mode.current = kind;
          x.stdin.type("\r");
        },
        h.waitUntil((x) => x.of("gesture").some((event) => event.gesture === "pane-stop"), "pane stop outcome", 4000),
      );
      await h.run();
      expect(stop, kind).not.toHaveBeenCalled();
      expect(session.status, kind).toBe("running");
      expect(session.writes, kind).toEqual([]);
      expect(h.execCalls, kind).toEqual([]);
      const entries = (JSON.parse(readFileSync(path, "utf8")) as { entries: RegistryEntry[] }).entries;
      expect(entries[0]?.stopIntent, kind).toBeUndefined();
      expect(entries[0]?.restorePolicy, kind).toBeUndefined();
      const gesture = h.of("gesture").find((event) => event.gesture === "pane-stop");
      expect(gesture?.outcome, kind).toBe("refused");
    }
  });

  it("pane_restart_never_writes_to_existing_shell_other_or_unknown_pty", async () => {
    for (const facet of ["shell", "other", "unknown"] as const) {
      const { h, session, stop, path } = fixture(facet);
      h.step(
        (x) => {
          const extras = x.row(name).extraRows ?? [];
          expect(extras.map((row) => row.id)).not.toContain("pane-restart");
          if (facet === "shell") {
            x.gesture(name, "pane-stop");
          } else {
            expect(extras.map((row) => row.id)).not.toContain("pane-stop");
          }
        },
        h.waitUntil((x) => facet !== "shell" ||
          squashed(x.stdout.text()).includes("fallback shell (pid 4242, group 123)"), "shell confirmation"),
        (x) => {
          if (facet === "shell") {
            expect(squashed(x.stdout.text())).toContain("fallback shell (pid 4242, group 123)");
            expect(stop).not.toHaveBeenCalled();
            session.controlElsewhere({ pid: 6000, tty: "/dev/fake" });
            x.stdin.type("\r");
          }
        },
        h.waitUntil((x) => facet !== "shell" || x.of("gesture").some((e) => e.gesture === "pane-stop"), "refusal"),
      );
      await h.run();
      expect(stop).not.toHaveBeenCalled();
      expect(session.status).toBe("running");
      expect(session.writes).toEqual([]);
      expect(h.execCalls).toEqual([]);
      expect(JSON.parse(readFileSync(path, "utf8")).entries[0].stopIntent).toBeUndefined();
    }
  });
});

describe("durable stopped-row projection (#997 D)", () => {
  it("owner_stopped_row_survives_station_reopen_even_when_unpinned", async () => {
    await import("../index.js");
    const socket = "/fake/host-1.sock";
    const name = "h2a-unpinned-lane";
    const h1 = new Harness({
      sessions: [{
        id: name,
        project: "h2a",
        label: "unpinned-lane",
        host: socket,
        mtime: 1_700_000_100_000,
        convId: S2C1,
      }],
    });
    const path = join(h1.home, "registry.json");
    const reg = JSON.parse(readFileSync(path, "utf8")) as { version: number; entries: RegistryEntry[] };
    reg.entries[0]!.launchConfigCapturedAt = "2026-01-01T00:00:00.000Z";
    reg.entries[0]!.remoteControlName = "custom-rc";
    writeFileSync(path, JSON.stringify(reg, null, 2));
    const session = h1.fleet.session(name);
    session.facet = "cli";
    session.foregroundProcessGroup = 123;
    h1.fleet.host(socket).onPaneStop = () => session.end(0);
    h1.step(
      (x) => x.gesture(name, "pane-stop"),
      h1.waitUntil((x) => squashed(x.stdout.text()).includes(`Stop ${name}?`), "stop confirmation"),
      (x) => x.stdin.type("\r"),
      h1.waitUntil((x) => x.of("gesture").some((e) => e.gesture === "pane-stop"), "pane stop outcome", 4000),
    );
    await h1.run();
    const afterStop = loadRegistry(path);
    expect(afterStop.state).toBe("ok");
    if (afterStop.state !== "ok") throw new Error("registry unreadable after stop");
    const stoppedEntry = afterStop.entries[0]!;
    expect(stoppedEntry.stopIntent?.state).toBe("effect.succeeded");

    for (const lazy of [false, true] as const) {
      const reopened = new Harness({
        home: h1.home,
        tty: true,
        sessions: [],
        station: { lazy },
      });
      reopened.autoDetach = false;
      reopened.step(
        reopened.waitUntil(
          (x) => x.lastSnapshot().cached !== true && x.lastSnapshot().workspaces.every((w) => w.loaded !== false),
          `hydrated reopen (lazy=${lazy})`,
        ),
        (x) => {
          const row = x.row(name) as RightPanelSnapshot["workspaces"][number]["sessions"][number] & {
            stoppedByOwner?: boolean;
            ownerRestart?: unknown;
            relaunch?: unknown;
          };
          expect(row.status).toBe("paused");
          expect(row.stoppedByOwner).toBe(true);
          expect(row.relaunch).toBeUndefined();
          expect(row.ownerRestart).toMatchObject({
            state: "ready",
            id: name,
            managedName: name,
            opId: stoppedEntry.stopIntent?.opId,
            revision: stoppedEntry.stopIntent?.revision,
            convId: S2C1,
          });
          expect(panelTreeRows(x).some((line) => line.includes("unpinned-lane"))).toBe(false);
          x.walkTo((line) => line.includes("▸ 1 conversation arrêtée"), "stopped conversations");
          x.stdin.type("\r");
        },
        reopened.waitUntil((x) => panelTreeRows(x).some((line) => line.includes("unpinned-lane")), "expanded stopped lane"),
        (x) => {
          x.selectRow(name);
          x.stdin.type(DETACH);
        },
      );
      expect(await reopened.run()).toBe(0);
      expect(reopened.execCalls).toEqual([]);
    }

    const unknownEntry: RegistryEntry = {
      ...stoppedEntry,
      id: "unpinned-unknown",
      tmuxSession: "h2a-unpinned-unknown",
      label: "unpinned-unknown",
      convId: S2C2,
      stopIntent: { ...stoppedEntry.stopIntent!, state: "effect.unknown" },
    };
    const missingProofEntry: RegistryEntry = {
      ...stoppedEntry,
      id: "unpinned-no-proof",
      tmuxSession: "h2a-unpinned-no-proof",
      label: "unpinned-no-proof",
      convId: undefined,
      stopIntent: { ...stoppedEntry.stopIntent!, convId: undefined },
    };
    const multiReg = join(h1.home, "registry-variants.json");
    writeFileSync(multiReg, JSON.stringify({ version: 1, entries: [stoppedEntry, unknownEntry, missingProofEntry] }));
    const liveSnap = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home: h1.home,
      registryPath: multiReg,
      config: {
        layout: {
          groups: [
            { title: "core", open: true, projects: ["h2a"], pinned: [{ convId: S2C1, label: "pinned-lane" }] },
          ],
        },
      },
      collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
      listTmux: async () => ({ known: true, sessions: [] }),
      trackSources: [],
    });
    const core = liveSnap.workspaces.find((w) => w.title === "core")!;
    const pinnedRow = core.pinned?.[0] as (typeof core.pinned extends readonly (infer T)[] ? T : never) & {
      ownerRestart?: unknown;
    };
    expect(pinnedRow?.relaunch).toBeUndefined();
    expect(pinnedRow?.ownerRestart).toMatchObject({ state: "ready", convId: S2C1 });
    const unknownRow = core.sessions.find((s) => s.id === "h2a-unpinned-unknown") as {
      stoppedByOwner?: boolean;
      stopOutcome?: string;
      ownerRestart?: unknown;
    } | undefined;
    expect(unknownRow).toMatchObject({
      stoppedByOwner: true,
      stopOutcome: "effect.unknown",
      ownerRestart: { state: "stop-unknown", id: "unpinned-unknown" },
    });
    const noProofRow = core.sessions.find((s) => s.id === "h2a-unpinned-no-proof") as {
      ownerRestart?: unknown;
    } | undefined;
    expect(noProofRow?.ownerRestart).toMatchObject({ state: "unavailable", reason: "conversation-unverified" });

    const sanitized = sanitizeCachedSnapshot(liveSnap);
    const cachedCore = sanitized.workspaces.find((w) => w.title === "core")!;
    expect((cachedCore.pinned?.[0] as { ownerRestart?: unknown })?.ownerRestart).toBeUndefined();
    expect(cachedCore.sessions.every((s) => (s as { ownerRestart?: unknown }).ownerRestart === undefined)).toBe(true);
    const cachedPins = resolvePinnedRowsForGroup({
      group: { title: "core", projects: ["h2a"], pinned: [{ convId: S2C1, label: "pinned-lane" }] },
      home: h1.home,
      registryEntries: [stoppedEntry],
      cached: true,
    });
    expect((cachedPins.pinned[0] as { ownerRestart?: unknown })?.ownerRestart).toBeUndefined();
  });

  it("ordinary_click_and_automatic_restore_cannot_restart_owner_stopped_session", async () => {
    const p0Group = {
      title: "P0",
      open: true,
      permanent: true,
      managerConvId: S2C1,
      projects: ["h2a"],
      pinned: [{ convId: S2C1, label: "p0-stopped", role: "conductor" }],
    };
    const otherGroup = { title: "lanes", open: true, projects: ["track"] };
    const h = new Harness({
      tty: true,
      sessions: [],
      deadSessions: [
        {
          id: "h2a-p0-stopped",
          project: "h2a",
          label: "p0-stopped",
          host: "/fake/host-1.sock",
          mtime: 1_700_000_200_000,
          convId: S2C1,
        },
        {
          id: "h2a-unpinned-stopped",
          project: "track",
          label: "unpinned-stopped",
          host: "/fake/host-1.sock",
          mtime: 1_700_000_100_000,
          convId: S2C2,
        },
      ],
      layoutConfig: { layout: { groups: [p0Group, otherGroup] } },
      scanReader: (_maxAge, home) => [
        {
          project: "h2a",
          mtimeMs: 1_700_000_200_000,
          tool: "claude",
          sid: S2C1,
          cwd: join(home, "src", "h2a"),
          origin: "scan",
          label: "p0-stopped",
          managedName: "h2a-p0-stopped",
        },
        {
          project: "track",
          mtimeMs: 1_700_000_100_000,
          tool: "claude",
          sid: S2C2,
          cwd: join(home, "src", "track"),
          origin: "scan",
          label: "unpinned-stopped",
          managedName: "h2a-unpinned-stopped",
        },
      ],
      station: { lazy: false },
    });
    h.autoDetach = false;
    const regPath = join(h.home, "registry.json");
    const reg = JSON.parse(readFileSync(regPath, "utf8")) as { version: number; entries: RegistryEntry[] };
    for (const entry of reg.entries) {
      entry.launchConfigCapturedAt = "2026-01-01T00:00:00.000Z";
      entry.remoteControlName = `rc-${entry.label}`;
    }
    writeFileSync(regPath, JSON.stringify(reg, null, 2));
    for (const [id, convId] of [["h2a-p0-stopped", S2C1], ["h2a-unpinned-stopped", S2C2]] as const) {
      const target = { id, kind: "local-native" as const, managedName: id, convId };
      const receipt = recordOwnerStopIntent({
        ...target,
        nativeStop: { generation: "fake-gen", incarnation: `inc-${id}`, bindingConvId: convId },
      }, { path: regPath });
      finalizeOwnerStopIntent(target, { opId: receipt.opId, state: "effect.succeeded" }, { path: regPath });
    }

    let cardsBefore = 0;
    h.step(
      h.waitUntil(
        (x) => x.lastSnapshot().cached !== true && x.lastSnapshot().workspaces.every((w) => w.loaded !== false),
        "automatic restore settled",
      ),
      (x) => {
        expect(x.execCalls).toEqual([]);
        const p0Pin = x.lastSnapshot().workspaces.find((w) => w.title === "P0")?.pinned?.[0] as {
          relaunch?: unknown;
          ownerRestart?: unknown;
          stoppedByOwner?: boolean;
        } | undefined;
        expect(p0Pin?.stoppedByOwner).toBe(true);
        expect(p0Pin?.relaunch).toBeUndefined();
        expect(p0Pin?.ownerRestart).toMatchObject({ state: "ready", convId: S2C1 });
        const unpinnedRow = x.row("h2a-unpinned-stopped") as {
          relaunch?: unknown;
          ownerRestart?: unknown;
          stoppedByOwner?: boolean;
        };
        expect(unpinnedRow.stoppedByOwner).toBe(true);
        expect(unpinnedRow.relaunch).toBeUndefined();
        expect(unpinnedRow.ownerRestart).toMatchObject({ state: "ready", convId: S2C2 });

        x.walkTo((line) => line.includes("▸ 1 conversation arrêtée"), "stopped conversations");
        x.stdin.type("\r");
      },
      h.waitUntil((x) => panelTreeRows(x).some((line) => line.includes("unpinned-stopped")), "expanded stopped lane"),
      (x) => {
        cardsBefore = x.of("card").length;
        x.selectRow("h2a-unpinned-stopped");
        x.stdin.type("\r");
      },
      h.waitUntil((x) => x.of("card").length > cardsBefore, "unpinned ordinary-enter card"),
      (x) => {
        expect(x.of("card").at(-1)).toMatchObject({ kind: "ended" });
        expect(x.of("card").at(-1)?.text).toContain("arrêt manuel");
        expect(x.execCalls).toEqual([]);
        x.stdin.type("\r");
        cardsBefore = x.of("card").length;
        const clickRow = panelRowOf(x, 1, "unpinned-stopped");
        x.stdin.type(`\x1b[<0;4;${clickRow}M\x1b[<0;4;${clickRow}m`);
      },
      h.waitUntil((x) => x.of("card").length > cardsBefore, "unpinned ordinary-click card"),
      (x) => {
        expect(x.execCalls).toEqual([]);
        x.stdin.type("\r");
        cardsBefore = x.of("card").length;
        x.walkTo((line) => line.includes("p0-stopped"), "p0-stopped");
        x.stdin.type("\r");
      },
      h.waitUntil((x) => x.of("card").length > cardsBefore, "pinned ordinary-enter card"),
      (x) => {
        expect(x.of("card").at(-1)).toMatchObject({ kind: "ended" });
        expect(x.of("card").at(-1)?.text).toContain("arrêt manuel");
        expect(x.execCalls).toEqual([]);
        x.stdin.type("\r");
        x.stdin.type(DETACH);
      },
    );
    expect(await h.run()).toBe(0);
    expect(h.execCalls).toEqual([]);
    expect(h.fleet.all().every((s) => s.writes.length === 0)).toBe(true);
  });

  it("pin_owner_restart_rejects_conflicting_conv_id_and_requires_exact_match", async () => {
    const home = mkdtempSync(join(tmpdir(), "h2a-pin-collision-"));
    tempDirs.push(home);
    const cwd = join(home, "src", "h2a");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(home, ".h2a", "presence"), { recursive: true });
    const verifiedOther = {
      id: "shared-pin-other",
      tool: "claude",
      kind: "local-native",
      cwd,
      label: "shared-pin",
      tmuxSession: "h2a-shared-pin",
      source: "run",
      sessionClass: "human",
      convId: S2C2,
      launchConfigCapturedAt: "2026-01-01T00:00:00.000Z",
      remoteControlName: "rc-other",
      restorePolicy: "manual",
      restorePolicyRevision: 2,
      lastSeenAt: "2026-01-01T00:02:00.000Z",
      enrolledAt: "2026-01-01T00:00:00.000Z",
      stopIntent: {
        opId: "op-other-verified",
        revision: 2,
        state: "effect.succeeded",
        convId: S2C2,
        requestedAt: "2026-01-01T00:02:00.000Z",
        updatedAt: "2026-01-01T00:02:00.000Z",
        nativeStop: {
          managedName: "h2a-shared-pin",
          generation: "fake-gen",
          incarnation: "inc-other",
          verifiedConvId: S2C2,
          launch: {
            tool: "claude",
            cwd,
            launchConfigCapturedAt: "2026-01-01T00:00:00.000Z",
            remoteControlName: "rc-other",
            memoryMaxBytes: null,
          },
        },
      },
    } as RegistryEntry;
    const unverifiedPinned = {
      id: "shared-pin-owner",
      tool: "claude",
      kind: "local-native",
      cwd,
      label: "shared-pin",
      tmuxSession: "h2a-shared-pin",
      source: "run",
      sessionClass: "human",
      convId: S2C1,
      restorePolicy: "manual",
      restorePolicyRevision: 1,
      lastSeenAt: "2026-01-01T00:01:00.000Z",
      enrolledAt: "2026-01-01T00:00:00.000Z",
      stopIntent: {
        opId: "op-pinned-unverified",
        revision: 1,
        state: "effect.succeeded",
        convId: S2C1,
        requestedAt: "2026-01-01T00:01:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    } as RegistryEntry;
    const convlessSameName = {
      ...unverifiedPinned,
      id: "shared-pin-convless",
      convId: undefined,
      stopIntent: {
        ...unverifiedPinned.stopIntent!,
        opId: "op-convless",
        convId: undefined,
      },
    } as RegistryEntry;
    const config = {
      layout: {
        groups: [
          {
            title: "core",
            open: true,
            projects: ["h2a"],
            pinned: [{ convId: S2C1, label: "shared-pin" }],
          },
        ],
      },
    };
    const regBoth = join(home, "reg-both.json");
    writeFileSync(regBoth, JSON.stringify({ version: 1, entries: [unverifiedPinned, verifiedOther] }));
    const regConvless = join(home, "reg-convless.json");
    writeFileSync(regConvless, JSON.stringify({ version: 1, entries: [convlessSameName, verifiedOther] }));
    const noUnmanaged = {
      listProcesses: () => [],
      readUid: () => undefined,
      readCwd: () => undefined,
    };
    const fakeProbes = {
      listTmuxPanes: async () => ({ known: true as const, panes: [] }),
      listProcProcesses: () => [],
      listClaudeSessions: () => [],
    };
    for (const consultationMode of [false, true] as const) {
      const snapBoth = await buildLiveRightPanelSnapshot({
        currentSessionId: "",
        home,
        h2aRoot: join(home, ".h2a"),
        env: {},
        registryPath: regBoth,
        config,
        consultationMode,
        collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
        listTmux: async () => ({ known: true, sessions: [] }),
        activeWriterProbes: fakeProbes,
        unmanagedProbe: noUnmanaged,
        listManagedTmuxPanes: async () => ({ known: true, panes: [] }),
        trackSources: [],
      });
      const pinBoth = snapBoth.workspaces.find((w) => w.title === "core")?.pinned?.[0];
      expect(pinBoth?.stoppedByOwner).toBe(true);
      expect(pinBoth?.relaunch).toBeUndefined();
      expect(pinBoth?.ownerRestart).toMatchObject({
        state: "unavailable",
        reason: "conversation-unverified",
        id: "shared-pin-owner",
        convId: S2C1,
        opId: "op-pinned-unverified",
        revision: 1,
      });
      expect(pinBoth?.ownerRestart?.convId).not.toBe(S2C2);
      expect(pinBoth?.ownerRestart?.opId).not.toBe("op-other-verified");

      const snapConvless = await buildLiveRightPanelSnapshot({
        currentSessionId: "",
        home,
        h2aRoot: join(home, ".h2a"),
        env: {},
        registryPath: regConvless,
        config,
        consultationMode,
        collectNative: async () => ({ complete: true, sessions: [], hosts: [] }),
        listTmux: async () => ({ known: true, sessions: [] }),
        activeWriterProbes: fakeProbes,
        unmanagedProbe: noUnmanaged,
        listManagedTmuxPanes: async () => ({ known: true, panes: [] }),
        trackSources: [],
      });
      const pinConvless = snapConvless.workspaces.find((w) => w.title === "core")?.pinned?.[0];
      expect(pinConvless?.stoppedByOwner).toBe(true);
      expect(pinConvless?.relaunch).toBeUndefined();
      expect(pinConvless?.ownerRestart).toMatchObject({
        state: "unavailable",
        reason: "conversation-unverified",
        convId: S2C1,
      });
      expect(pinConvless?.ownerRestart?.convId).not.toBe(S2C2);
      expect(pinConvless?.ownerRestart?.opId).not.toBe("op-other-verified");
    }
  });

  it("unpinned_stopped_rows_survive_name_collisions_with_unambiguous_ids_and_conflict_status", async () => {
    const mkVerifiedStopped = (
      id: string,
      label: string,
      managedName: string,
      convId: string,
      cwd: string,
      opId: string,
      revision: number,
    ): RegistryEntry => ({
      id,
      tool: "claude",
      kind: "local-native",
      cwd,
      label,
      tmuxSession: managedName,
      source: "run",
      sessionClass: "human",
      convId,
      launchConfigCapturedAt: "2026-01-01T00:00:00.000Z",
      remoteControlName: `rc-${id}`,
      restorePolicy: "manual",
      restorePolicyRevision: revision,
      lastSeenAt: `2026-01-01T00:0${revision}:00.000Z`,
      enrolledAt: "2026-01-01T00:00:00.000Z",
      stopIntent: {
        opId,
        revision,
        state: "effect.succeeded",
        convId,
        requestedAt: `2026-01-01T00:0${revision}:00.000Z`,
        updatedAt: `2026-01-01T00:0${revision}:00.000Z`,
        nativeStop: {
          managedName,
          generation: "fake-gen",
          incarnation: `inc-${id}`,
          verifiedConvId: convId,
          launch: {
            tool: "claude",
            cwd,
            launchConfigCapturedAt: "2026-01-01T00:00:00.000Z",
            remoteControlName: `rc-${id}`,
            memoryMaxBytes: null,
          },
        },
      },
    } as RegistryEntry);

    // 1) Live different-conversation session sharing the stopped session's managed name.
    const hLive = new Harness({
      tty: true,
      sessions: [{
        id: "h2a-shared-lane",
        project: "h2a",
        label: "shared-live",
        host: "/fake/host-1.sock",
        mtime: 1_700_000_200_000,
        convId: S2C2,
      }],
      unmanagedProbe: { listProcesses: () => [], readUid: () => undefined, readCwd: () => undefined },
      station: { lazy: false },
    });
    hLive.autoDetach = false;
    const liveRegPath = join(hLive.home, "registry.json");
    const liveReg = JSON.parse(readFileSync(liveRegPath, "utf8")) as { version: number; entries: RegistryEntry[] };
    const liveCwd = join(hLive.home, "src", "h2a");
    const stoppedColliding = mkVerifiedStopped("shared-old", "shared-old", "h2a-shared-lane", S2C1, liveCwd, "op-old", 1);
    writeFileSync(liveRegPath, JSON.stringify({ version: 1, entries: [stoppedColliding, ...liveReg.entries] }, null, 2));

    let liveCardsBefore = 0;
    let collidingRowId = "";
    hLive.step(
      hLive.waitUntil(
        (x) => x.lastSnapshot().cached !== true && x.lastSnapshot().workspaces.every((w) => w.loaded !== false),
        "live collision hydrated",
      ),
      (x) => {
        const core = x.lastSnapshot().workspaces.find((w) => w.title === "core")!;
        const liveRow = core.sessions.find((s) => s.id === "h2a-shared-lane");
        expect(liveRow).toBeDefined();
        expect(liveRow?.convId).toBe(S2C2);
        const stoppedRow = core.sessions.find((s) => s.convId === S2C1) as
          | (RightPanelSnapshot["workspaces"][number]["sessions"][number] & {
              stoppedByOwner?: boolean;
              ownerRestart?: unknown;
              relaunch?: unknown;
            })
          | undefined;
        expect(stoppedRow).toBeDefined();
        expect(stoppedRow?.id).not.toBe("h2a-shared-lane");
        expect(new Set(core.sessions.map((s) => s.id)).size).toBe(core.sessions.length);
        expect(stoppedRow?.stoppedByOwner).toBe(true);
        expect(stoppedRow?.status).toBe("paused");
        expect(stoppedRow?.relaunch).toBeUndefined();
        expect(stoppedRow?.ownerRestart).toMatchObject({
          state: "unavailable",
          reason: "active-elsewhere",
          id: "shared-old",
          managedName: "h2a-shared-lane",
          convId: S2C1,
          opId: "op-old",
          revision: 1,
        });
        collidingRowId = stoppedRow!.id;
        x.walkTo((line) => line.includes("▸ 1 conversation arrêtée"), "stopped conversations");
        x.stdin.type("\r");
      },
      hLive.waitUntil((x) => panelTreeRows(x).some((line) => line.includes("▾ 1 conversation arrêtée")), "expanded collision"),
      (x) => {
        liveCardsBefore = x.of("card").length;
        x.selectRow(collidingRowId);
        x.stdin.type("\r");
      },
      hLive.waitUntil((x) => x.of("card").length > liveCardsBefore, "colliding stopped enter card"),
      (x) => {
        expect(x.of("card").at(-1)).toMatchObject({ kind: "ended", sessionId: S2C1 });
        x.stdin.type("\r");
        x.stdin.type(DETACH);
      },
    );
    expect(await hLive.run()).toBe(0);
    expect(hLive.execCalls).toEqual([]);
    expect(hLive.fleet.all().every((s) => s.writes.length === 0)).toBe(true);

    // Verify consultationMode also preserves the stopped row as unavailable across live name collision.
    const consultLiveSnap = await buildLiveRightPanelSnapshot({
      currentSessionId: "",
      home: hLive.home,
      h2aRoot: join(hLive.home, ".h2a"),
      env: {},
      registryPath: liveRegPath,
      config: { layout: { groups: [{ title: "core", open: true, projects: ["h2a"] }] } },
      consultationMode: true,
      collectNative: async () => ({
        complete: true,
        sessions: [{
          id: "h2a-shared-lane",
          socketPath: "/fake/host-1.sock",
          pid: 4242,
          cwd: liveCwd,
          startedAt: 1_700_000_200_000,
          status: "running",
          latestSeq: 1,
          exit: null,
          stopSignal: null,
          controlled: false,
          controller: null,
          controllerEpoch: 0,
          cols: 88,
          rows: 39,
          generation: "fake-gen",
          incarnation: "inc-live",
        }],
        hosts: [{ socketPath: "/fake/host-1.sock", client: { list: async () => [], close() {} } }],
      }),
      listTmux: async () => ({ known: true, sessions: [] }),
      activeWriterProbes: {
        listTmuxPanes: async () => ({ known: true, panes: [] }),
        listProcProcesses: () => [],
        listClaudeSessions: () => [],
      },
      unmanagedProbe: { listProcesses: () => [], readUid: () => undefined, readCwd: () => undefined },
      listManagedTmuxPanes: async () => ({ known: true, panes: [] }),
      trackSources: [],
    });
    const consultCore = consultLiveSnap.workspaces.find((w) => w.title === "core")!;
    const consultStopped = consultCore.sessions.find((s) => s.convId === S2C1) as
      | (RightPanelSnapshot["workspaces"][number]["sessions"][number] & {
          stoppedByOwner?: boolean;
          ownerRestart?: unknown;
        })
      | undefined;
    expect(consultStopped).toBeDefined();
    expect(consultStopped?.id).not.toBe("h2a-shared-lane");
    expect(consultStopped?.ownerRestart).toMatchObject({
      state: "unavailable",
      reason: "active-elsewhere",
      convId: S2C1,
      managedName: "h2a-shared-lane",
    });

    // 2) Two historical stopped conversations sharing the same managed name.
    const hHist = new Harness({
      tty: true,
      sessions: [],
      unmanagedProbe: { listProcesses: () => [], readUid: () => undefined, readCwd: () => undefined },
      station: { lazy: false },
    });
    hHist.autoDetach = false;
    const histCwd = join(hHist.home, "src", "h2a");
    mkdirSync(histCwd, { recursive: true });
    const histRegPath = join(hHist.home, "registry.json");
    const histOne = mkVerifiedStopped("hist-1", "hist-one", "h2a-hist-lane", S2C1, histCwd, "op-h1", 1);
    const histTwo = mkVerifiedStopped("hist-2", "hist-two", "h2a-hist-lane", S2C2, histCwd, "op-h2", 2);
    writeFileSync(histRegPath, JSON.stringify({ version: 1, entries: [histOne, histTwo] }, null, 2));

    let histCardsBefore = 0;
    let histRow1Id = "";
    let histRow2Id = "";
    hHist.step(
      hHist.waitUntil(
        (x) => x.lastSnapshot().cached !== true && x.lastSnapshot().workspaces.every((w) => w.loaded !== false),
        "historical collision hydrated",
      ),
      (x) => {
        const core = x.lastSnapshot().workspaces.find((w) => w.title === "core")!;
        const r1 = core.sessions.find((s) => s.convId === S2C1) as
          | (RightPanelSnapshot["workspaces"][number]["sessions"][number] & {
              stoppedByOwner?: boolean;
              ownerRestart?: unknown;
            })
          | undefined;
        const r2 = core.sessions.find((s) => s.convId === S2C2) as
          | (RightPanelSnapshot["workspaces"][number]["sessions"][number] & {
              stoppedByOwner?: boolean;
              ownerRestart?: unknown;
            })
          | undefined;
        expect(r1).toBeDefined();
        expect(r2).toBeDefined();
        expect(r1!.id).not.toBe(r2!.id);
        expect(new Set(core.sessions.map((s) => s.id)).size).toBe(2);
        expect(r1?.ownerRestart).toMatchObject({
          state: "ready",
          id: "hist-1",
          managedName: "h2a-hist-lane",
          convId: S2C1,
          opId: "op-h1",
          revision: 1,
        });
        expect(r2?.ownerRestart).toMatchObject({
          state: "ready",
          id: "hist-2",
          managedName: "h2a-hist-lane",
          convId: S2C2,
          opId: "op-h2",
          revision: 2,
        });
        histRow1Id = r1!.id;
        histRow2Id = r2!.id;
        x.walkTo((line) => line.includes("▸ 2 conversations arrêtées"), "stopped conversations");
        x.stdin.type("\r");
      },
      hHist.waitUntil((x) => panelTreeRows(x).some((line) => line.includes("▾ 2 conversations arrêtées")), "expanded history"),
      (x) => {
        histCardsBefore = x.of("card").length;
        x.selectRow(histRow1Id);
        x.stdin.type("\r");
      },
      hHist.waitUntil((x) => x.of("card").length > histCardsBefore, "hist row 1 card"),
      (x) => {
        expect(x.of("card").at(-1)).toMatchObject({ kind: "ended", sessionId: S2C1 });
        x.stdin.type("\r");
        histCardsBefore = x.of("card").length;
        x.selectRow(histRow2Id);
        x.stdin.type("\r");
      },
      hHist.waitUntil((x) => x.of("card").length > histCardsBefore, "hist row 2 card"),
      (x) => {
        expect(x.of("card").at(-1)).toMatchObject({ kind: "ended", sessionId: S2C2 });
        x.stdin.type("\r");
        x.stdin.type(DETACH);
      },
    );
    expect(await hHist.run()).toBe(0);
    expect(hHist.execCalls).toEqual([]);
  });
});

describe("S2 D1: in-place relaunch of the process in place", () => {
  function opsHarness(facet: "shell" | "cli" | "other" | "unknown", over: {
    convId?: string;
    tool?: string;
    softRespawn?: boolean;
    brokerProtected?: boolean;
    group?: number | null;
  } = {}) {
    const h = new Harness({
      brokerProtected: over.brokerProtected,
      sessions: [
        {
          id: "h2a-ops",
          project: "h2a",
          label: "ops",
          host: "/fake/host-1.sock",
          mtime: 1_700_000_100_000,
          ...(over.convId !== undefined ? { convId: over.convId } : {}),
          ...(over.tool !== undefined ? { tool: over.tool } : {}),
        },
      ],
    });
    const ops = h.fleet.session("h2a-ops");
    ops.facet = facet;
    ops.foregroundProcessGroup = over.group ?? 123;
    if (over.softRespawn !== undefined) h.fleet.host("/fake/host-1.sock").softRespawn = over.softRespawn;
    return { h, ops };
  }

  it("should respawn in place only after the confirmation that names what is terminated, and keep incarnation, lease and scrollback", async () => {
    const { h, ops } = opsHarness("shell", { convId: S2C1, softRespawn: true });
    h.execDefaultOutcome = { ok: true, stdout: restartJson("soft", "h2a-ops") };
    const scrollback = "ops ready\r\n";
    ops.emit(scrollback);
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        // A shell first plane carries the fallback-shell mark on its line.
        expect(x.row("h2a-ops").extraBadges).toContain("shell (CLI exited)");
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        // The card wraps in the panel: its lines read as one sentence.
        expect(squashed(x.stdout.text())).toContain(
          "fallback shell (pid 4242, group 123) and everything it runs are terminated",
        );
        x.stdin.type("\r");
      },
      tick,
      tick,
      (x) => {
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["restart", "h2a-ops", "--soft", "--json"],
        ]);
      },
      // Same incarnation, same lease while the station holds the session.
      (x) => {
        expect(ops.incarnation).toBe("inc-1");
        expect(ops.controllerId).toBe(x.stationController);
        expect(x.displayed()).toEqual(["h2a-ops"]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();

    // No switch, no second acquisition, scrollback kept.
    expect(ops.incarnation).toBe("inc-1");
    expect(h.displayed()).toEqual(["h2a-ops"]);
    expect(ops.acquireRequests).toBe(1);
    expect(plain(h.stdout.text())).toContain("ops ready");
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "done",
    });
  });

  it("should refuse on a host without soft respawn, then relaunch hard only after a second confirmation", async () => {
    const { h, ops } = opsHarness("unknown", { convId: S2C1 });
    h.execDefaultOutcome = { ok: true, stdout: restartJson("hard", "h2a-ops") };
    h.execGate = async (request) => {
      // The hard relaunch replaces the incarnation before the station
      // re-reads. The server drops the dead incarnation's leases with it,
      // so the switch below re-acquires on an uncontrolled session.
      if (request.args.includes("--allow-hard")) {
        ops.incarnation = "inc-2";
        ops.releaseElsewhere();
      }
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        // The confirmation names the process in place, foreground unidentified.
        expect(squashed(x.stdout.text())).toContain(
          "The process in place (pid 4242) and everything this terminal runs are terminated; its foreground is not identified.",
        );
        x.stdin.type("\r");
      },
      tick,
      tick,
      (x) => {
        // No soft capability: a refusal card with no confirm action.
        expect(squashed(x.stdout.text())).toContain(
          "host cannot respawn in place (host-soft-restart-unsupported)",
        );
        expect(x.execCalls).toEqual([]);
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        // Dismissing the refusal runs nothing: the hard relaunch needs its
        // own gesture and its own confirmation card.
        expect(x.execCalls).toEqual([]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        // The hard card names the lost PTY before any --allow-hard call.
        // (The narrow panel wraps the sentence; match its surviving parts.)
        expect(squashed(x.stdout.text())).toContain("Hard relaunch?");
        expect(squashed(x.stdout.text())).toContain("scrollback are lost");
        x.stdin.type("\r");
      },
      tick, tick, tick,
      (x) => {
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["restart", "h2a-ops", "--soft", "--allow-hard", "--json"],
        ]);
      },
      // Let the hard relaunch settle and the station switch on the new incarnation.
      tick, tick, tick, tick, tick, tick,
      (x) => {
        // New incarnation: the station switched at its first running
        // observation and holds the fresh lease while it runs.
        expect(ops.incarnation).toBe("inc-2");
        expect(x.displayed()).toEqual(["h2a-ops", "h2a-ops"]);
        expect(ops.acquireRequests).toBe(2);
        expect(x.heldByStation()).toEqual(["h2a-ops"]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();

    expect(ops.incarnation).toBe("inc-2");
    expect(h.displayed()).toEqual(["h2a-ops", "h2a-ops"]);
    expect(ops.acquireRequests).toBe(2);
  });

  it("#793 same displayed id, new incarnation: transition input reaches neither incarnation", async () => {
    const { h, ops } = opsHarness("unknown", { convId: S2C1 });
    h.execDefaultOutcome = { ok: true, stdout: restartJson("hard", "h2a-ops") };
    h.execGate = async (request) => {
      // The hard relaunch replaces the incarnation before the station
      // re-reads; the displayed id is preserved (see the test above).
      if (request.args.includes("--allow-hard")) {
        ops.incarnation = "inc-2";
        ops.releaseElsewhere();
      }
    };
    let releaseAcquire: (() => void) | undefined;
    ops.host.hooks.beforeAcquire = (session) => {
      if (session.id !== "h2a-ops" || session.acquireRequests !== 2) return undefined;
      h.stdin.type("incarnation-token");
      setTimeout(() => releaseAcquire?.(), 0);
      return new Promise<void>((resolve) => {
        releaseAcquire = resolve;
      });
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => x.stdin.type("\r"),
      tick,
      tick,
      (x) => x.stdin.type("\r"),
      tick,
      (x) => x.gesture("h2a-ops", "respawn-in-place"),
      (x) => x.stdin.type("\r"),
      tick, tick, tick, tick, tick, tick,
      (x) => {
        expect(ops.incarnation).toBe("inc-2");
        expect(x.displayed()).toEqual(["h2a-ops", "h2a-ops"]);
        expect(ops.writes.join("")).not.toContain("incarnation-token");
        expect(x.of("input-dropped").reduce((sum, event) => sum + event.bytes, 0)).toBe(
          "incarnation-token".length,
        );
        x.stdin.type("fresh-inc2");
      },
      tick,
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
    expect(ops.writes.join("")).toContain("fresh-inc2");
    expect(ops.writes.join("")).not.toContain("incarnation-token");
  });

  it("should run nothing when the hard relaunch confirmation is cancelled", async () => {
    const { h } = opsHarness("unknown", { convId: S2C1 });
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick,
      tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain(
          "host cannot respawn in place (host-soft-restart-unsupported)",
        );
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Hard relaunch?");
        expect(squashed(x.stdout.text())).toContain("scrollback are lost");
        x.stdin.type("\x1b");
      },
      tick,
      tick,
      (x) => {
        expect(x.execCalls).toEqual([]);
      },
    );
    await h.run();
    expect(h.execCalls).toEqual([]);
  });

  it("should keep the guards of a shared host across a hard relaunch and a relaunch from the end card", async () => {
    const h = new Harness({
      sessions: [
        { id: "h2a-ops", project: "h2a", label: "ops", host: "/fake/host-1.sock", mtime: 1_700_000_200_000, convId: S2C1 },
        { id: "h2a-both", project: "h2a", label: "both", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
    });
    const ops = h.fleet.session("h2a-ops");
    ops.facet = "unknown";
    ops.foregroundProcessGroup = 123;
    h.execDefaultOutcome = { ok: true, stdout: restartJson("hard", "h2a-ops") };
    h.execGate = async (request) => {
      // As in production, the replaced incarnation carries no lease: the
      // switch below re-acquires instead of reusing the dead one.
      if (request.args.includes("--allow-hard")) {
        ops.incarnation = "inc-2";
        ops.releaseElsewhere();
      }
    };
    h.step(
      (x) => {
        // The most recent session displays; the other one takes a guard.
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-both", "guard-keep");
      },
      (x) => x.stdin.type("\r"),
      tick,
      (x) => {
        expect(x.row("h2a-both").compatGuard).toBe(true);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick,
      tick,
      (x) => {
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick, tick, tick, tick, tick,
      (x) => {
        // Hard relaunch done: the guard on the same host is still held.
        expect(ops.incarnation).toBe("inc-2");
        expect(x.row("h2a-both").compatGuard).toBe(true);
        expect(x.heldByStation()).toEqual(expect.arrayContaining(["h2a-both"]));
        x.fleet.session("h2a-ops").end(0);
      },
      tick, tick, tick, tick,
      h.waitUntil((x) => x.of("card").some((e) => e.kind === "ended"), "the end card"),
      (x) => {
        expect(x.of("card").map((e) => e.kind)).toContain("ended");
        x.focusPanel();
        x.stdin.type("\r");
      },
      tick, tick, tick,
      h.waitUntil((x) => x.execCalls.length >= 2, "the end-card relaunch"),
      (x) => {
        // The end-card relaunch ran without dropping the shared host's guard.
        expect(x.row("h2a-both").compatGuard).toBe(true);
        expect(x.heldByStation()).toEqual(expect.arrayContaining(["h2a-both"]));
      },
    );
    h.afterStation = waitForExecCalls(h, 2);
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.execCalls.map((call) => call.args)).toEqual([
      ["restart", "h2a-ops", "--soft", "--allow-hard", "--json"],
      ["run", "claude", `${h.home}/src/h2a`, "--resume", S2C1, "--name", "ops", "--no-attach"],
    ]);
    expect(h.row("h2a-both").compatGuard).toBe(true);
  });

  it("should offer no in-place relaunch while the host reports a live CLI, and a motif for unresolved rows", async () => {
    const liveCli = opsHarness("cli", { convId: S2C1, softRespawn: true });
    liveCli.h.step((x) => x.selectRow("h2a-ops"), tick);
    await liveCli.h.run();
    expect(
      (liveCli.h.row("h2a-ops").extraRows ?? []).map((row) => row.id),
    ).not.toContain("respawn-in-place");
    expect(
      (liveCli.h.row("h2a-ops").extraRows ?? []).map((row) => row.id),
    ).not.toContain("respawn-unavailable");

    const noConv = opsHarness("shell", { softRespawn: true });
    noConv.h.step((x) => x.selectRow("h2a-ops"), tick);
    await noConv.h.run();
    expect(noConv.h.row("h2a-ops").extraRows).toContainEqual({
      id: "respawn-unavailable",
      text: "conversation not resolved",
      whenSelected: true,
    });

    // No third case for the unverified-argv motif: a live row's tool
    // comes from its registry entry, every enrollable registry tool
    // now has a verified resume argv, and a tool outside the closed
    // RegistryTool set makes the row unreadable instead of listed.
    // The motif itself stays pinned at the row-builder level in
    // right-panel-snapshot.test.ts.
  });

  function restartFailureJson(code: string, id: string): string {
    return JSON.stringify({
      kind: "h2a.restart.result",
      version: 1,
      ok: false,
      scope: "session",
      sessions: [
        {
          id,
          name: id,
          requested: "restart",
          state: "failed",
          gatewayMode: "direct",
          restarted: false,
          failure: code,
        },
      ],
    });
  }

  it("should report the JSON failure code instead of exit-nonzero on a failed soft relaunch (NB-1)", async () => {
    const { h } = opsHarness("shell", { convId: S2C1, softRespawn: true });
    h.execDefaultOutcome = {
      ok: false,
      code: "exit-nonzero",
      stdout: restartFailureJson("restart-failed", "h2a-ops"),
      stderr: "",
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick, tick,
      (x) => {
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["restart", "h2a-ops", "--soft", "--json"],
        ]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
    expect(squashed(h.stdout.text())).toContain("restart-failed");
    expect(squashed(h.stdout.text())).not.toContain("exit-nonzero");
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "restart-failed",
    });
  });

  it("should report the JSON failure code instead of exit-nonzero on a failed hard relaunch (NB-1)", async () => {
    const { h } = opsHarness("unknown", { convId: S2C1 });
    h.execDefaultOutcome = {
      ok: false,
      code: "exit-nonzero",
      stdout: restartFailureJson("health-check-failed", "h2a-ops"),
      stderr: "",
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain("host cannot respawn in place");
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Hard relaunch?");
        x.stdin.type("\r");
      },
      tick, tick, tick,
      (x) => {
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["restart", "h2a-ops", "--soft", "--allow-hard", "--json"],
        ]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
    expect(squashed(h.stdout.text())).toContain("health-check-failed");
    expect(squashed(h.stdout.text())).not.toContain("exit-nonzero");
  });

  it("should name the port issue when a soft relaunch has no readable restart JSON (NB-20)", async () => {
    const { h } = opsHarness("shell", { convId: S2C1, softRespawn: true });
    // Uncertain port issue, empty stdout: no JSON code masks it.
    h.execDefaultOutcome = { ok: false, code: "timeout", stdout: "", stderr: "" };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick, tick,
      (x) => {
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["restart", "h2a-ops", "--soft", "--json"],
        ]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
    expect(squashed(h.stdout.text())).toContain("relaunch in place failed (timeout)");
    expect(squashed(h.stdout.text())).not.toContain("invalid-response");
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "timeout",
    });
  });

  it("should name the port issue when readable restart JSON carries no failure (NB-23)", async () => {
    const { h } = opsHarness("shell", { convId: S2C1, softRespawn: true });
    // Readable JSON but no failure and no success: `unknown` must not mask
    // the port code, exactly like `invalid-response`.
    h.execDefaultOutcome = {
      ok: false,
      code: "exit-nonzero",
      stdout: JSON.stringify({
        kind: "h2a.restart.result",
        ok: false,
        sessions: [{ id: "h2a-ops", restarted: false }],
      }),
      stderr: "",
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick, tick,
      (x) => {
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["restart", "h2a-ops", "--soft", "--json"],
        ]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
    expect(squashed(h.stdout.text())).toContain("relaunch in place failed (exit-nonzero)");
    expect(squashed(h.stdout.text())).not.toContain("(unknown)");
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "exit-nonzero",
    });
  });

  it("should name the port issue when a hard relaunch has no readable restart JSON (NB-20)", async () => {
    const { h } = opsHarness("unknown", { convId: S2C1 });
    // Missing binary, empty stdout: no JSON code masks it.
    h.execDefaultOutcome = { ok: false, code: "binary-missing", stdout: "", stderr: "" };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain("host cannot respawn in place");
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        expect(squashed(h.stdout.text())).toContain("Hard relaunch?");
        x.stdin.type("\r");
      },
      tick, tick, tick,
      (x) => {
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["restart", "h2a-ops", "--soft", "--allow-hard", "--json"],
        ]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
    expect(squashed(h.stdout.text())).toContain("relaunch in place failed (binary-missing)");
    expect(squashed(h.stdout.text())).not.toContain("invalid-response");
  });

  it("should refuse a soft relaunch when the process moved between the card and Enter (NB-4)", async () => {
    const { h, ops } = opsHarness("shell", { convId: S2C1, softRespawn: true });
    h.execDefaultOutcome = { ok: true, stdout: restartJson("soft", "h2a-ops") };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        expect(plain(x.stdout.text())).toContain("fallback shell (pid 4242");
        ops.pid = 4243;
        x.stdin.type("\r");
      },
      tick, tick, tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain("respawn-unavailable (moved)");
        expect(x.execCalls).toEqual([]);
      },
    );
    await h.run();
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "refused",
    });
  });

  it("should clear the hard arm and refuse when the process moved before the hard card (NB-4)", async () => {
    const { h, ops } = opsHarness("unknown", { convId: S2C1 });
    h.execDefaultOutcome = { ok: true, stdout: restartJson("hard", "h2a-ops") };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain("host cannot respawn in place");
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        ops.pid = 9999;
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        // The arm named pid 4242: the move clears it, zero port call, and no
        // hard card is ever shown.
        expect(squashed(x.stdout.text())).toContain("respawn-unavailable (moved)");
        expect(squashed(x.stdout.text())).not.toContain("Hard relaunch?");
        expect(x.execCalls).toEqual([]);
        x.stdin.type("\r");
      },
      (x) => {
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        // The next gesture probes soft again and names the new pid.
        expect(squashed(x.stdout.text())).toContain("(pid 9999");
        x.stdin.type("\x1b");
      },
      tick, tick,
      (x) => {
        expect(x.execCalls).toEqual([]);
      },
    );
    await h.run();
  });

  it("should re-read the line at the hard effect and refuse a live CLI (NB-4)", async () => {
    const { h, ops } = opsHarness("unknown", { convId: S2C1 });
    h.execDefaultOutcome = { ok: true, stdout: restartJson("hard", "h2a-ops") };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain("host cannot respawn in place");
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Hard relaunch?");
        // A live CLI takes the foreground after the hard card: the effect
        // must see it and refuse, zero --allow-hard call.
        ops.facet = "cli";
        x.stdin.type("\r");
      },
      tick, tick, tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain("respawn-unavailable (facet)");
        expect(x.execCalls).toEqual([]);
      },
    );
    await h.run();
  });

  it("should offer no end-card relaunch while a hard relaunch of the same session is in flight (NB-15)", async () => {
    const { h } = opsHarness("unknown", { convId: S2C1 });
    h.execDefaultOutcome = { ok: true, stdout: restartJson("hard", "h2a-ops") };
    // The hard relaunch stops the old PTY before its own issue: hold its
    // effect while the old incarnation exits.
    let releaseHard!: () => void;
    const hardHeld = new Promise<void>((resolve) => {
      releaseHard = resolve;
    });
    h.execGate = async (request) => {
      if (request.args.includes("--allow-hard")) await hardHeld;
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick, tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain("host cannot respawn in place");
        x.stdin.type("\r");
      },
      tick,
      (x) => {
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Hard relaunch?");
        x.stdin.type("\r");
      },
      (x) => {
        // The old PTY exits while the hard relaunch is still in flight.
        x.fleet.session("h2a-ops").end(0);
      },
      tick, tick, tick, tick,
      (x) => {
        expect(x.of("card").map((e) => e.kind)).toContain("ended");
        // No second offer: the file already relaunches this session. The
        // hard call is logged but still parked at the gate (in flight).
        expect(squashed(x.stdout.text())).not.toContain("Relaunch ops?");
        expect(x.execCalls.map((call) => call.args[0])).toEqual(["restart"]);
        releaseHard();
      },
      tick, tick, tick, tick, tick, tick,
      (x) => {
        // The hard relaunch settles alone: never a second `run` behind it.
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["restart", "h2a-ops", "--soft", "--allow-hard", "--json"],
        ]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "done",
    });
  });

  it("should re-read the draft guard at the head of the file and refuse before any port call (NB-16)", async () => {
    const h = new Harness({
      brokerProtected: true,
      sessions: [
        { id: "h2a-ops", project: "h2a", label: "ops", host: "/fake/host-1.sock", mtime: 1_700_000_100_000, convId: S2C1 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C2 },
      ],
    });
    const ops = h.fleet.session("h2a-ops");
    ops.facet = "shell";
    ops.foregroundProcessGroup = 123;
    h.fleet.host("/fake/host-1.sock").softRespawn = true;
    // The launch entry runs first and stays in flight until the gate opens;
    // the D1 entry waits behind it while a draft starts restoring.
    let releaseLaunch!: () => void;
    const launchHeld = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    h.execGate = async (request) => {
      if (request.args[0] === "run") await launchHeld;
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      (x) => {
        // The D1 entry now waits behind the launch entry; a draft starts
        // restoring before the launch settles.
        h.broker().statusFn = () => ({
          drafts: [
            {
              sessionId: "h2a-ops",
              applicationIncarnation: "app-1",
              requestId: "req-1",
              submission: "pending",
              draft: "restoring-on-ready",
              byteLength: 3,
            },
          ],
        });
        releaseLaunch();
      },
      tick, tick, tick, tick, tick, tick,
      (x) => {
        // One port call only (the launch): the D1 effect never ran.
        expect(x.execCalls.map((call) => call.args[0])).toEqual(["run"]);
        expect(squashed(x.stdout.text())).toContain("a draft is still being restored");
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "refused",
    });
  });
});

describe("S2 D guards, D2 rows and mixed fleet (plan 09-S2 steps 5-6)", () => {
  it("should wait for the terminal state of a draft in flight for at most 2 000 ms of harness clock, then refuse this relaunch", async () => {
    const restoring = (id: string): StationSessionDraftStatus => ({
      drafts: [
        {
          sessionId: id,
          applicationIncarnation: "app-1",
          requestId: "req-1",
          submission: "pending",
          draft: "restoring-on-ready",
          byteLength: 3,
        },
      ],
    });
    const h = new Harness({
      brokerProtected: true,
      sessions: [
        { id: "h2a-ops", project: "h2a", label: "ops", host: "/fake/host-1.sock", mtime: 1_700_000_100_000, convId: S2C1 },
      ],
    });
    const ops = h.fleet.session("h2a-ops");
    ops.facet = "shell";
    ops.foregroundProcessGroup = 123;
    h.fleet.host("/fake/host-1.sock").softRespawn = true;
    const readAt: number[] = [];
    h.broker().statusFn = (id) => {
      readAt.push(h.now);
      return restoring(id);
    };
    h.autoDetach = false;
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => x.stdin.type("\r"),
      tick, tick, tick, tick, tick, tick, tick, tick,
      (x) => {
        x.stdin.type(Buffer.from([0x1c]));
      },
    );
    const code = await h.run();
    expect(code).toBe(0);

    // Refused at 2 000 ms of harness clock, not before, zero port calls.
    expect(h.execCalls).toEqual([]);
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "refused",
    });
    expect(squashed(h.stdout.text())).toContain(
      "ops: relaunch refused, a draft is still being restored (restoring-on-ready)",
    );
    expect(Math.max(...readAt)).toBeGreaterThanOrEqual(3000);
    expect(h.broker().replaceCalls).toEqual([]);
    expect(h.broker().deleteCalls).toEqual([]);
  });

  it("should proceed when the draft reaches a terminal state inside the wait", async () => {
    const h = new Harness({
      brokerProtected: true,
      sessions: [
        { id: "h2a-ops", project: "h2a", label: "ops", host: "/fake/host-1.sock", mtime: 1_700_000_100_000, convId: S2C1 },
      ],
    });
    const ops = h.fleet.session("h2a-ops");
    ops.facet = "shell";
    ops.foregroundProcessGroup = 123;
    h.fleet.host("/fake/host-1.sock").softRespawn = true;
    h.execDefaultOutcome = { ok: true, stdout: restartJson("soft", "h2a-ops") };
    // Terminal from 1 500 ms of harness clock: the wait proceeds, no refusal.
    h.broker().statusFn = (id) =>
      h.now >= 2500
        ? { submission: "submitted" }
        : {
            drafts: [
              {
                sessionId: id,
                applicationIncarnation: "app-1",
                requestId: "req-1",
                submission: "pending",
                draft: "restoring-on-ready",
                byteLength: 3,
              },
            ],
          };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => x.stdin.type("\r"),
      tick, tick, tick, tick, tick, tick,
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();

    expect(h.execCalls.map((call) => call.args)).toEqual([["restart", "h2a-ops", "--soft", "--json"]]);
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "done",
    });
  });

  it("should relaunch a resolved dead session from its row and switch at the first running observation", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
      ],
    });
    h.step(
      (x) => {
        // Lazy lists without launching; the live session still displays.
        expect(x.displayed()).toEqual(["h2a-live"]);
        walkToRestorableRow(x, "other", "registry:h2a-k1");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain(
          "Relaunch k1? A new incarnation starts; the old scrollback is lost.",
        );
        x.stdin.type("\r");
      },
      (x) => {
        expect(x.execCalls.map((call) => call.args)).toEqual([
          ["run", "claude", `${x.home}/src/h2a`, "--resume", S2C1, "--name", "k1", "--no-attach"],
        ]);
        // The relaunched session appears running: the station switches to it.
        x.fleet.host("/fake/host-1.sock").add("h2a-k1").emit("k1 ready\r\n");
      },
      tick, tick, tick, tick, tick, tick,
      (x) => {
        expect(x.displayed()).toContain("h2a-k1");
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.fleet.session("h2a-k1").acquireRequests).toBe(1);
  });

  it("should serialize two pending automatic switches, holding a single lease (B-9)", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      brokerProtected: true,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
      ],
    });
    h.step(
      (x) => {
        // Lazy lists without launching; the live session still displays.
        expect(x.displayed()).toEqual(["h2a-live"]);
        walkToRestorableRow(x, "other", "registry:h2a-k1");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k1?");
        x.stdin.type("\r");
      },
      (x) => {
        // The first card closed on its own row: one step down is the k2 row.
        x.stdin.type("j");
        x.stdin.type("\r");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k2?");
        x.stdin.type("\r");
      },
      (x) => {
        // Both relaunches confirmed before either target runs: the next
        // snapshot observes both running at once, so one refresh queues
        // two automatic switches back to back.
        x.fleet.host("/fake/host-1.sock").add("h2a-k1").emit("k1 ready\r\n");
        x.fleet.host("/fake/host-1.sock").add("h2a-k2").emit("k2 ready\r\n");
      },
      tick, tick, tick, tick, tick, tick, tick, tick,
      tick, tick, tick, tick, tick, tick, tick, tick,
      (x) => {
        // Outside a transition the station holds exactly one lease: the
        // displayed session's. Two automatic switches must serialize
        // through the loop instead of painting over each other.
        expect(x.displayed().at(-1)).toBe("h2a-k2");
        expect(x.heldByStation()).toEqual(["h2a-k2"]);
      },
    );
    h.afterStation = waitForExecCalls(h, 2);
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.of("reconnected")).toEqual([]);
  });

  it("should keep the other watches when one relaunch entry fails (NB-13)", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      brokerProtected: true,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
      ],
    });
    // The first entry fails; the second succeeds. The file runs them in
    // confirm order once the gate opens.
    h.execOutcomes = [{ ok: false, code: "exit-nonzero", stdout: "", stderr: "" }];
    let releaseExec!: () => void;
    const execHeld = new Promise<void>((resolve) => {
      releaseExec = resolve;
    });
    h.execGate = async () => {
      await execHeld;
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-live"]);
        walkToRestorableRow(x, "other", "registry:h2a-k1");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k1?");
        x.stdin.type("\r");
      },
      (x) => {
        x.stdin.type("j");
        x.stdin.type("\r");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k2?");
        x.stdin.type("\r");
      },
      (x) => {
        // Both relaunches confirmed before either target runs; the gate
        // opens the file only now, so the failure settles first.
        x.fleet.host("/fake/host-1.sock").add("h2a-k1").emit("k1 ready\r\n");
        x.fleet.host("/fake/host-1.sock").add("h2a-k2").emit("k2 ready\r\n");
        releaseExec();
      },
      tick, tick, tick, tick, tick, tick, tick, tick,
      tick, tick, tick, tick, tick, tick, tick, tick,
      (x) => {
        // The failed relaunch never displays, and it never cancels the
        // surviving watch: k2 still switches and holds the single lease.
        expect(x.displayed()).not.toContain("h2a-k1");
        expect(x.displayed().at(-1)).toBe("h2a-k2");
        expect(x.heldByStation()).toEqual(["h2a-k2"]);
      },
    );
    h.afterStation = waitForExecCalls(h, 2);
    const code = await h.run();
    expect(code).toBe(0);
  });

  it("should skip a queued entry whose gesture the fresh plan withdrew (NB-9)", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
      ],
    });
    // The first entry fails uncertain (timeout); the second stays queued
    // behind it until the gate opens.
    h.execOutcomes = [{ ok: false, code: "timeout", stdout: "", stderr: "" }];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    h.execGate = async (request) => {
      const nameIndex = request.args.indexOf("--name");
      if (request.args[nameIndex + 1] === "k1") await firstHeld;
    };
    const dropK2ConvId = (): void => {
      const path = join(h.home, "registry.json");
      const registry = JSON.parse(readFileSync(path, "utf8")) as { version: number; entries: RegistryEntry[] };
      for (const entry of registry.entries) {
        if (entry.id === "h2a-k2") delete (entry as { convId?: string }).convId;
      }
      writeFileSync(path, JSON.stringify(registry, null, 2));
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-live"]);
        walkToRestorableRow(x, "other", "registry:h2a-k1");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k1?");
        x.stdin.type("\r");
      },
      (x) => {
        x.stdin.type("j");
        x.stdin.type("\r");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k2?");
        x.stdin.type("\r");
      },
      (x) => {
        // k1 is parked at the gate (logged, unsettled); withdraw k2's
        // gesture, then open the file.
        expect(x.execCalls).toHaveLength(1);
        dropK2ConvId();
        x.fleet.session("h2a-live").end(0);
        releaseFirst();
      },
      tick, tick, tick, tick, tick, tick, tick, tick,
      (x) => {
        // k1 failed uncertain; k2 never ran: the fresh plan withdrew it.
        expect(x.execCalls).toHaveLength(1);
        expect(h.of("relaunch")).toContainEqual({
          type: "relaunch",
          key: "registry:h2a-k2",
          phase: "failed",
          code: "plan-refused",
        });
        expect(x.displayed()).toEqual(["h2a-live"]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    const code = await h.run();
    expect(code).toBe(0);
  });

  it("should re-read the effect on an uncertain plan and launch nothing withdrawn (NB-9)", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
      ],
    });
    h.execOutcomes = [{ ok: false, code: "timeout", stdout: "", stderr: "" }];
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-live"]);
        walkToRestorableRow(x, "other", "registry:h2a-k1");
      },
      (x) => {
        x.stdin.type("\r");
      },
      (x) => {
        // k1 failed uncertain; withdraw k2 before confirming it.
        expect(x.execCalls).toHaveLength(1);
        const path = join(h.home, "registry.json");
        const registry = JSON.parse(readFileSync(path, "utf8")) as { version: number; entries: RegistryEntry[] };
        for (const entry of registry.entries) {
          if (entry.id === "h2a-k2") delete (entry as { convId?: string }).convId;
        }
        writeFileSync(path, JSON.stringify(registry, null, 2));
        x.stdin.type("j");
        x.stdin.type("\r");
      },
      (x) => {
        expect(squashed(x.stdout.text())).toContain("Relaunch k2?");
        x.stdin.type("\r");
      },
      tick, tick, tick, tick, tick, tick,
      (x) => {
        // The uncertain re-read found no gesture: zero new enqueue, zero call.
        expect(x.execCalls).toHaveLength(1);
        expect(h.of("relaunch").filter((e) => e.key === "registry:h2a-k2")).toEqual([]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    await h.run();
  });

  it("should launch nothing for an unresolved, ambiguous or unknown row", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000 },
        // NB-10: an unknown tmux view is a second refusal shape on the
        // same promise — listed with its motif, never launched.
        { id: "h2a-t1", project: "h2a", label: "t1", host: "", mtime: 1_700_000_040_000, convId: S2C2, kind: "local-tmux" },
      ],
    });
    h.step((x) => {
      // Lazy lists without launching; the live session still displays.
      expect(x.displayed()).toEqual(["h2a-live"]);
      walkToRestorableRow(x, "other", "registry:h2a-k1");
    }, tick);
    await h.run();
    // No gesture on the row: zero calls, never a guessed identifier.
    expect(h.execCalls).toEqual([]);
    expect(h.of("gesture")).toEqual([]);
    const rows = h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    const k1 = rows.find((r) => r.key === "registry:h2a-k1");
    const t1 = rows.find((r) => r.key === "registry:h2a-t1");
    expect(k1).toMatchObject({ reason: "unresolved-conversation" });
    expect(t1).toMatchObject({ reason: "unknown-view" });
    expect(k1?.relaunch).toBeUndefined();
    expect(t1?.relaunch).toBeUndefined();
  });

  it("should offer the relaunch from the end card of the displayed session", async () => {
    const h = new Harness({
      sessions: [
        { id: "h2a-ops", project: "h2a", label: "ops", host: "/fake/host-1.sock", mtime: 1_700_000_100_000, convId: S2C1 },
      ],
    });
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.fleet.session("h2a-ops").end(0);
      },
      tick,
      tick,
      (x) => {
        expect(x.of("card").map((e) => e.kind)).toContain("ended");
        // Cards live in the panel: focus it first, then confirm.
        x.focusPanel();
        x.stdin.type("\r");
      },
      tick,
    );
    h.afterStation = waitForExecCalls(h, 1);
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.execCalls.map((call) => call.args)).toEqual([
      ["run", "claude", `${h.home}/src/h2a`, "--resume", S2C1, "--name", "ops", "--no-attach"],
    ]);
  });

  it("should open a relaunched session without adapter and keep its deposit visible with refused-no-draft-adapter", async () => {
    const h = new Harness({
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
      brokerProtected: true,
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
      ],
    });
    h.step(
      (x) => {
        // Lazy lists without launching; the live session still displays.
        expect(x.displayed()).toEqual(["h2a-live"]);
        walkToRestorableRow(x, "other", "registry:h2a-k1");
      },
      (x) => {
        x.stdin.type("\r");
      },
      (x) => {
        expect(x.execCalls).toHaveLength(1);
        x.fleet.host("/fake/host-1.sock").add("h2a-k1").emit("k1 ready\r\n");
      },
      tick, tick, tick, tick, tick, tick,
      (x) => {
        expect(x.displayed()).toContain("h2a-k1");
        x.stdin.type("hi");
      },
      tick,
      (x) => {
        expect(x.fleet.session("h2a-k1").writes.join("")).toBe("hi");
        // A later automatic message stays deposited and visible, never automatic.
        expect(x.broker().deposit("h2a-k1", "wake")).toBe("refused-no-draft-adapter");
      },
      // A keystroke shortens the ticks (#796): wait for the next panel refresh.
      h.waitUntil((x) => x.row("h2a-k1").extraRows?.some((row) => row.id === "refusal") === true, "refusal row", 20),
      (x) => {
        expect(x.row("h2a-k1").extraRows).toContainEqual({
          id: "refusal",
          text: "refused-no-draft-adapter",
        });
        expect(x.broker().automaticPtyBytes).toEqual([]);
      },
    );
    h.afterStation = waitForExecCalls(h, 1);
    const code = await h.run();
    expect(code).toBe(0);
  });

  it("should resolve every restorable motif through the catalogue, never as a raw key", async () => {
    const h = new Harness({
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000 },
        { id: "h2a-k3", project: "h2a", label: "k3", host: "", mtime: 1_700_000_030_000, convId: S2C3, kind: "local-tmux" },
        { id: "h2a-k4", project: "h2a", label: "k4", host: "", mtime: 1_700_000_020_000 },
      ],
    });
    h.step((x) => {
      expect(x.displayed()).toEqual(["h2a-live"]);
    });
    h.afterStation = waitForExecCalls(h, 1);
    const code = await h.run();
    expect(code).toBe(0);
    expect(h.execCalls).toHaveLength(1);
    const rows = h.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
    // A launch row shows its file state, not a motif.
    expect(rows.find((r) => r.key === "registry:h2a-k1")).toMatchObject({
      reason: "launch",
      state: "ended",
    });
    expect(rows.find((r) => r.key === "registry:h2a-k1")?.reasonText).toBeUndefined();
    // Every other motif resolves through the catalogue (camelCase keys).
    expect(rows.find((r) => r.key === "registry:h2a-k2")).toMatchObject({
      reasonText: "conversation not resolved",
    });
    expect(rows.find((r) => r.key === "registry:h2a-k3")).toMatchObject({
      reason: "unknown-view",
      reasonText: "view unknown",
    });
    expect(rows.find((r) => r.key === "registry:h2a-k4")).toMatchObject({
      reasonText: "conversation not resolved",
    });
    for (const row of rows) {
      expect(row.reasonText ?? "").not.toContain("station.restorable.reason.");
      expect(row.reasonText ?? "").not.toMatch(/-[a-z]/);
    }
  });

  it("should file a confirmed D1 behind a held relaunch, never beside it", async () => {
    const h = new Harness({
      sessions: [
        { id: "h2a-ops", project: "h2a", label: "ops", host: "/fake/host-1.sock", mtime: 1_700_000_100_000, convId: S2C1 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C2 },
      ],
    });
    const ops = h.fleet.session("h2a-ops");
    ops.facet = "shell";
    ops.foregroundProcessGroup = 123;
    h.fleet.host("/fake/host-1.sock").softRespawn = true;
    h.execOutcomes = [
      { ok: true, stdout: "{}" },
      { ok: true, stdout: restartJson("soft", "h2a-ops") },
    ];
    // The launch relaunch stays in flight until the D1 is filed behind it.
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    h.execGate = async (request) => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (request.args[0] === "run") await firstHeld;
      } finally {
        inFlight -= 1;
      }
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        expect(x.execCalls).toHaveLength(1);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick,
      tick,
      (x) => {
        // The D1 waits behind the held launch: one call in flight, queued.
        expect(x.execCalls).toHaveLength(1);
        expect(h.of("relaunch").map((e) => [e.key, e.phase])).toContainEqual(["h2a-ops", "queued"]);
        releaseFirst();
      },
      tick, tick, tick, tick,
      (x) => {
        expect(x.execCalls.map((call) => call.args[0])).toEqual(["run", "restart"]);
      },
    );
    h.afterStation = waitForExecCalls(h, 2);
    const code = await h.run();
    expect(code).toBe(0);
    expect(calls).toBe(2);
    expect(maxInFlight).toBe(1);
    expect(h.execCalls.map((call) => call.args)).toEqual([
      ["run", "claude", `${h.home}/src/h2a`, "--resume", S2C2, "--name", "k1", "--no-attach"],
      ["restart", "h2a-ops", "--soft", "--json"],
    ]);
  });

  it("should refuse a D1 with a named code and zero port calls when the draft read fails", async () => {
    const h = new Harness({
      brokerProtected: true,
      sessions: [
        { id: "h2a-ops", project: "h2a", label: "ops", host: "/fake/host-1.sock", mtime: 1_700_000_100_000, convId: S2C1 },
      ],
    });
    const ops = h.fleet.session("h2a-ops");
    ops.facet = "shell";
    ops.foregroundProcessGroup = 123;
    h.fleet.host("/fake/host-1.sock").softRespawn = true;
    h.broker().statusFn = () => {
      throw new Error("boom");
    };
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-ops"]);
        x.gesture("h2a-ops", "respawn-in-place");
      },
      (x) => {
        x.stdin.type("\r");
      },
      tick,
      tick,
      (x) => {
        expect(squashed(x.stdout.text())).toContain("draft-status-unreadable");
      },
    );
    const code = await h.run();
    expect(code).toBe(0);
    // Named refusal, zero port calls, zero draft writes.
    expect(h.execCalls).toEqual([]);
    expect(h.of("gesture")).toContainEqual({
      type: "gesture",
      gesture: "respawn-in-place",
      sessionId: "h2a-ops",
      outcome: "draft-status-unreadable",
    });
    expect(h.broker().replaceCalls).toEqual([]);
    expect(h.broker().deleteCalls).toEqual([]);
  });
});

describe("Rule 2 & 3 — Station terminalResponder promotion/demotion and catch-up boundary", () => {
  it("keeps guards non-responders, flips responder ON in #paint (updating catchUpUntilSeq) and OFF in #leave, and sets terminalResponder in #reconnect", async () => {
    const prevTerm = process.env["TERM"];
    process.env["TERM"] = "xterm-256color";
    try {
    const h = new Harness({
      tty: true,
      brokerProtected: false,
      sessions: [
        { id: "h2a-alpha", project: "h2a", label: "alpha", host: "/fake/host-1.sock", mtime: 1_700_000_200_000 },
        { id: "h2a-beta", project: "h2a", label: "beta", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
    });
    const alpha = h.fleet.session("h2a-alpha");
    const beta = h.fleet.session("h2a-beta");
    // Pre-switch output in beta contains queries (DA1, XTQMODKEYS, DSR)
    alpha.emit("ALPHA");
    beta.emit("BETA_PRE\x1b[c\x1b[>4;?m\x1b[6n");

    const responderCalls: Array<{ id: string; enabled: boolean }> = [];
    const acquireCalls: Array<{ id: string; options: unknown }> = [];
    const baseRuntime = h.runtime();
    const wrappedRuntime: StationRuntime = {
      ...baseRuntime,
      connect: async (socketPath) => {
        const client = await baseRuntime.connect(socketPath);
        const origAcquire = client.acquireController.bind(client);
        return {
          readOutput: (id, afterSeq, timeoutMs) => client.readOutput(id, afterSeq, timeoutMs),
          state: (id) => client.state(id),
          list: () => client.list(),
          ping: () => client.ping(),
          write: (lease, data) => client.write(lease, data),
          resize: (lease, cols, rows) => client.resize(lease, cols, rows),
          releaseController: (lease) => client.releaseController(lease),
          close: () => client.close(),
          acquireController: async (id, cid, act, opts) => {
            acquireCalls.push({ id, options: opts });
            return await origAcquire(id, cid, act, opts);
          },
          setControllerResponder: async (lease, enabled) => {
            responderCalls.push({ id: lease.id, enabled });
            const s = h.fleet.session(lease.id);
            const maxSeq = s.chunks.at(-1)?.seq ?? 0;
            return enabled ? { responderFromSeq: maxSeq } : null;
          },
        };
      },
    };

    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-alpha"]);
        x.activate("h2a-beta");
      },
      (x) => {
        expect(x.displayed()).toEqual(["h2a-alpha", "h2a-beta"]);
        // Live post-switch DSR on beta must pass through untouched
        beta.emit("\x1b[6nLIVE_B");
      },
      tick,
      tick,
    );
    const code = await runStation(wrappedRuntime, h.options());
    if (h.stepError !== undefined) throw h.stepError;
    expect(code).toBe(0);

    // #hold never requests terminalResponder; #paint promotes it explicitly
    expect(acquireCalls.every((c) => !(c.options as { terminalResponder?: boolean } | undefined)?.terminalResponder)).toBe(true);
    expect(responderCalls).toContainEqual({ id: "h2a-alpha", enabled: true });
    expect(responderCalls).toContainEqual({ id: "h2a-alpha", enabled: false });
    expect(responderCalls).toContainEqual({ id: "h2a-beta", enabled: true });

    const out = h.stdout.text();
    expect(out).toContain("BETA_PRE");
    expect(out).not.toContain("\x1b[c");
    expect(out).not.toContain("\x1b[>4;?m");
    expect(out).toContain("\x1b[6nLIVE_B");
    } finally {
      if (prevTerm === undefined) delete process.env["TERM"];
      else process.env["TERM"] = prevTerm;
    }
  });
});

// ---------------------------------------------------------------------------
// Panel ergonomics (Track request #20): width, one click, restorable list,
// relaunch progress
// ---------------------------------------------------------------------------

/** Escape a literal for a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The tree rows as last painted (left panel, column 1): from the row under the
 * title down to the Décisions/Suivi separator (ARCH r4 §3 L4, 30 % zone).
 */
function panelTreeRows(h: Harness): string[] {
  const rows = new Map<number, string>();
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  let match: RegExpExecArray | null;
  const text = h.stdout.text();
  while ((match = re.exec(text)) !== null) {
    if (Number(match[2]) === 1) rows.set(Number(match[1]), plain(match[3]!).replace(/│$/, ""));
  }
  const tree: string[] = [];
  for (let row = 2; rows.has(row); row += 1) {
    const line = rows.get(row)!;
    if (/^─+/.test(line.trim()) || /═══/.test(line)) break;
    tree.push(line.replace(/\s+$/, ""));
  }
  while (tree.length > 0 && tree[tree.length - 1] === "") tree.pop();
  return tree;
}

/** Last painted screen row of the panel (starting at `panelCol`) that holds `needle`. */
function panelRowOf(h: Harness, panelCol: number, needle: string, since = 0): number {
  const rows = new Map<number, string>();
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  let match: RegExpExecArray | null;
  const text = h.stdout.since(since);
  while ((match = re.exec(text)) !== null) {
    if (Number(match[2]) === panelCol) rows.set(Number(match[1]), plain(match[3]!));
  }
  for (const [row, line] of rows) if (line.includes(needle)) return row;
  throw new Error(`no panel row holds ${JSON.stringify(needle)}: ${JSON.stringify([...rows.values()])}`);
}

const pressAt = (x: number, y: number): string => `\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`;

/**
 * The panel sits on the left by default (ARCH r4 §3 L4): its rows are painted
 * from column 1 and the session starts right after the panel.
 */
const PANEL_COL = 1;

/** Last painted panel row text that holds `needle` (see `panelRowOf`). */
function panelTextOf(h: Harness, needle: string, since = 0): string {
  const row = panelRowOf(h, PANEL_COL, needle, since);
  const re = /\x1b\[(\d+);(\d+)H([\s\S]*?)(?=\x1b\[\d+;\d+H|$)/g;
  let match: RegExpExecArray | null;
  let last = "";
  const text = h.stdout.since(since);
  while ((match = re.exec(text)) !== null) {
    if (Number(match[1]) === row && Number(match[2]) === PANEL_COL) last = plain(match[3]!);
  }
  return last;
}

/** Click on the panel row that holds `needle`, at the column of `target` (default: the needle). */
function clickPanel(h: Harness, needle: string, target = needle): string {
  const y = panelRowOf(h, PANEL_COL, needle);
  const index = panelTextOf(h, needle).indexOf(target);
  if (index < 0) throw new Error(`no ${JSON.stringify(target)} on the panel row of ${JSON.stringify(needle)}`);
  return pressAt(PANEL_COL + index, y);
}

describe("panel width: a share of the terminal, adjustable, remembered", () => {
  it("should size the panel from the terminal when no width is configured", async () => {
    const h = new Harness({ columns: 200, panelWidth: "auto" });
    expect(await h.run()).toBe(0);
    // 30 % of 200 columns: 60 for the panel, 140 for the session.
    expect(h.fleet.session("h2a-api").resizes).toEqual([{ cols: 140, rows: 40 }]);
    expect(h.persisted().state.panelWidth).toBeUndefined();
  });

  it("should widen by hand, resize the displayed session at once and reopen at that width", async () => {
    const h = new Harness({ columns: 200, panelWidth: "auto" });
    const api = h.fleet.session("h2a-api");
    h.step(
      (x) => {
        x.focusPanel();
        x.stdin.type("+");
      },
      (x) => {
        expect(api.resizes).toEqual([{ cols: 140, rows: 40 }, { cols: 136, rows: 40 }]);
        expect(x.persisted().state.panelWidth).toBe(64);
        // The footer button narrows it back by one step.
        x.stdin.type(clickPanel(x, "[-] [+]", "[-]"));
      },
      (x) => {
        expect(api.resizes[api.resizes.length - 1]).toEqual({ cols: 140, rows: 40 });
        expect(x.persisted().state.panelWidth).toBe(60);
        x.stdin.type("++");
      },
      (x) => {
        expect(x.persisted().state.panelWidth).toBe(68);
      },
    );
    expect(await h.run()).toBe(0);
    // The other sessions were never resized by the panel.
    for (const other of h.fleet.all().filter((s) => s.id !== "h2a-api")) {
      expect(other.resizes, other.id).toEqual([]);
    }

    const again = new Harness({
      columns: 200,
      panelWidth: "auto",
      state: readFileSync(h.statePath, "utf8"),
    });
    expect(await again.run()).toBe(0);
    expect(again.fleet.session("h2a-api").resizes).toEqual([{ cols: 132, rows: 40 }]);
  });

  it("should let an explicit width win over the remembered one", async () => {
    const h = new Harness({
      columns: 200,
      panelWidth: 40,
      state: JSON.stringify({ version: 1, panelWidth: 80, lastSessionByTab: {}, compatGuards: {} }),
    });
    expect(await h.run()).toBe(0);
    expect(h.fleet.session("h2a-api").resizes).toEqual([{ cols: 160, rows: 40 }]);
  });
});

describe("panel click: one click on a line switches to that session", () => {
  it("should display the clicked session at once: no delay, no relaunch", async () => {
    const h = new Harness();
    let clickedAt = -1;
    let delaysAtClick = 0;
    let displayedAt = -1;
    let delaysAtDisplay = 0;
    h.listeners.push((event) => {
      if (event.type === "displayed" && event.sessionId === "h2a-tracker") {
        displayedAt = h.now;
        delaysAtDisplay = h.delays.length;
      }
    });
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api"]);
        // The help (session gestures first) is on screen before anything is clicked.
        expect(squashed(x.stdout.text())).toMatch(/drag: copy · wheel/);
        clickedAt = x.now;
        delaysAtClick = x.delays.length;
        x.stdin.type(clickPanel(x, "tracker"));
      },
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api", "h2a-tracker"]);
        expect(x.heldByStation()).toContain("h2a-tracker");
      },
    );
    expect(await h.run()).toBe(0);
    // A live session is shown without a single timer and without any `h2a` call.
    expect(displayedAt - clickedAt).toBe(0);
    expect(delaysAtDisplay - delaysAtClick).toBe(0);
    expect(h.execCalls).toEqual([]);
    expect(h.of("switch-refused")).toEqual([]);
  });
});

describe("restorable section: scans folded, relaunch progress readable", () => {
  const scans = (home: string, count: number): DiscoveredSession[] =>
    Array.from({ length: count }, (_, i) => ({
      project: "h2a",
      mtimeMs: 1_700_000_000_000 + i,
      tool: "claude" as const,
      sid: `scan-sid-${i}`,
      cwd: join(home, "src", "h2a"),
      origin: "scan" as const,
      restoreClass: "unclassified" as const,
    }));

  it("should count the transcript scans apart and fold them behind one line", async () => {
    const h = new Harness({
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
      ],
      scanReader: (_maxAgeMs, home) => scans(home, 25),
      station: { lazy: true },
      layoutConfig: LAZY_LISTING_CONFIG,
    });
    // Without a configured portfolio the rows list under `other`.
    const core = () => h.lastSnapshot().workspaces.find((w) => w.title === "other")!;
    let mark = 0;
    h.step(
      (x) => {
        expect(core().restorable).toHaveLength(26);
        expect(core().restorableHeader).toBe("1 restorable + 25 scans");
        mark = x.stdout.mark();
        x.stdin.type(clickPanel(x, "1 restorable"));
      },
      (x) => {
        const painted = squashed(x.stdout.since(mark));
        expect(painted).toContain("· k1 (deferred (--lazy))");
        expect(painted).toContain("▸ 25 scans with no possibl");
        expect(painted).not.toContain("unclassified-scan");
      },
    );
    expect(await h.run()).toBe(0);
    // Listing never relaunches: --lazy leaves every row to its gesture.
    expect(h.execCalls).toEqual([]);
  });

  it("should say for how long a relaunch has been running, section collapsed", async () => {
    const h = new Harness({
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-k1", project: "h2a", label: "k1", host: "", mtime: 1_700_000_050_000, convId: S2C1 },
        { id: "h2a-k2", project: "h2a", label: "k2", host: "", mtime: 1_700_000_040_000, convId: S2C2 },
      ],
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    h.execGate = async () => {
      calls += 1;
      if (calls === 1) await held;
    };
    const core = () => h.lastSnapshot().workspaces.find((w) => w.title === "core")!;
    const row = (key: string) => core().restorable!.find((r) => r.key === key)!;
    const startedAt = h.now;
    const waitSeconds: Step[] = Array.from({ length: 30 }, () => tick);
    h.step(
      ...waitSeconds,
      (x) => {
        const elapsed = Math.floor((x.now - startedAt) / 1_000);
        expect(elapsed).toBeGreaterThanOrEqual(2);
        expect(row("registry:h2a-k1").state).toBe("launching");
        const text = row("registry:h2a-k1").stateText ?? "";
        expect(text).toMatch(/^relaunching for \d+ s$/);
        // At most one second behind the clock: the row is repainted at 1 Hz.
        expect(elapsed - Number(/\d+/.exec(text)![0])).toBeLessThanOrEqual(1);
        expect(row("registry:h2a-k2").stateText).toBe("queued");
        // The collapsed section still tells what the relaunch file is doing.
        expect(core().restorableHeader).toBe("2 restorable · relaunch: 1 running, 1 queued");
        expect(squashed(x.stdout.text())).toContain("2 restorable · relaunch: 1");
        release();
      },
      tick, tick, tick, tick, tick, tick,
      (x) => {
        expect(row("registry:h2a-k1").stateText).toBe("ended");
        expect(core().restorableHeader).not.toContain("relaunch:");
        expect(x.execCalls).toHaveLength(2);
      },
    );
    h.afterStation = waitForExecCalls(h, 2);
    expect(await h.run()).toBe(0);
  });
});

describe("L1 — portfolios open/close inside station", () => {
  it("never launches closed portfolios at startup, displays them on one line with count, and lazily queues one-by-one when clicked open", async () => {
    const persistedCalls: Array<{ title: string; open: boolean }> = [];
    const persistedCfg: RemoteCliConfig = {
      layout: {
        maxPerWindow: 12,
        sharedWindows: 1,
        multiSession: {},
        multiSessionDefault: 3,
        groups: [
          { title: "portfolio 1", projects: ["h2a"] },
          { title: "portfolio 4", projects: ["client"], open: false },
        ],
      },
    };
    const h = new Harness({
      layoutConfig: persistedCfg,
      setPortfolioOpen: (groupKey, open) => {
        persistedCalls.push({ title: groupKey, open });
        const rawTitle = groupKey.startsWith("title:") ? groupKey.slice(6) : groupKey;
        const g = persistedCfg.layout?.groups?.find((x) => x.title === rawTitle);
        if (g) g.open = open;
      },
      sessions: [
        { id: "h2a-live", project: "h2a", label: "live", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
      deadSessions: [
        { id: "h2a-ab1", project: "client", label: "ab1", host: "", mtime: 1_700_000_060_000, convId: S2C1 },
        { id: "h2a-ab2", project: "client", label: "ab2", host: "", mtime: 1_700_000_050_000, convId: S2C2 },
      ],
    });
    let inFlight = 0;
    let peak = 0;
    h.execGate = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
    };

    h.step(
      (x) => {
        // Closed portfolio sessions are NEVER launched at startup.
        expect(x.execCalls).toEqual([]);
        const p4 = x.lastSnapshot().workspaces.find((w) => w.title === "portfolio 4")!;
        expect(p4.open).toBe(false);
        expect(p4.sessionCount).toBe(2);
        expect(squashed(x.stdout.text())).toContain("▸ portfolio 4");
        // One click on closed portfolio 4 opens it and starts lazy 1-by-1 launches.
        x.stdin.type(clickPanel(x, "▸ portfolio 4"));
      },
      tick,
      tick,
      (x) => {
        expect(persistedCalls).toEqual([{ title: "title:portfolio 4", open: true }]);
        expect(x.lastSnapshot().workspaces.find((w) => w.title === "portfolio 4")?.open).toBe(true);
      },
      // Closing the station cancels the starts still queued (L5, inc5): stay
      // open until the second one-by-one launch went out.
      h.waitUntil((x) => x.execCalls.length >= 2, "the second lazy launch", 3_000),
    );
    h.afterStation = waitForExecCalls(h, 2);
    expect(await h.run()).toBe(0);
    expect(h.execCalls).toHaveLength(2);
    expect(h.execCalls.map((c) => c.args).every((a) => a.includes("--resume"))).toBe(true);
    expect(peak).toBe(1);
  });

  it("persists closing an open portfolio on click without killing live view and cancels pending unstarted relaunches", async () => {
    const persistedCalls: Array<{ title: string; open: boolean }> = [];
    const h = new Harness({
      layoutConfig: {
        layout: {
          maxPerWindow: 12,
          sharedWindows: 1,
          groups: [
            { title: "portfolio 1", projects: ["h2a"], open: true },
            { title: "portfolio 2", projects: ["site"], open: true },
          ],
        },
      },
      setPortfolioOpen: (title, open) => {
        persistedCalls.push({ title, open });
      },
      sessions: [
        { id: "h2a-live1", project: "h2a", label: "live1", host: "/fake/host-1.sock", mtime: 1_700_000_200_000 },
        { id: "h2a-live2", project: "site", label: "live2", host: "/fake/host-1.sock", mtime: 1_700_000_100_000 },
      ],
    });
    h.step(
      (x) => {
        expect(squashed(x.stdout.text())).toContain("▾ portfolio 2");
        x.stdin.type(clickPanel(x, "▾ portfolio 2"));
      },
      tick,
      (x) => {
        expect(persistedCalls).toEqual([{ title: "title:portfolio 2", open: false }]);
        expect(x.lastSnapshot().workspaces.find((w) => w.title === "portfolio 2")?.open).toBe(false);
        expect(squashed(x.stdout.text())).toContain("▸ portfolio 2");
      },
    );
    expect(await h.run()).toBe(0);
  });
});

describe("unmanaged agent transcript", () => {
  it("redacts URL passwords and access-token arguments in the transcript and clipboard", async () => {
    const processes: NonNullable<ReturnType<UnmanagedSessionProbe["listProcesses"]>>[number][] = [];
    const h = new Harness({ columns: 140, rows: 26, panelWidth: 44, layoutConfig: {
      layout: { maxPerWindow: 12, sharedWindows: 2, groups: [{ title: "garden", projects: ["orchard"] }] },
    }, unmanagedProbe: { listProcesses: () => processes, readUid: () => process.getuid?.(), readCwd: () => cwd } });
    const cwd = join(h.home, "src", "orchard", "orchard-copy");
    mkdirSync(cwd, { recursive: true });
    const program = join(cwd, "codex.mjs");
    writeFileSync(program, 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);');
    const child = spawn(process.execPath, [program, "exec", "resume", "orchard-copy"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
    try {
      await once(child.stdout, "data");
      const pid = child.pid!;
      const startTimeTicks = readProcessStartTime(pid);
      expect(startTimeTicks).toBeDefined();
      processes.push({ pid, ppid: process.pid, state: "S", argv: [process.execPath, program], startTimeTicks });
      const peerPid = pid + 1;
      processes.push({ pid: peerPid, ppid: process.pid, state: "S", argv: ["muse"] });
      const laneId = `unmanaged:${pid}`;
      const rowLabel = `orchard · ${paneLaneIdentifiers([laneId, `unmanaged:${peerPid}`]).get(laneId)}`;
      const store = join(h.home, ".codex", "archived_sessions");
      mkdirSync(store, { recursive: true });
      const path = join(store, "rollout-fixture-orchard-copy.jsonl");
      writeFileSync(path, [
        { type: "session_meta", payload: { cwd, id: "orchard-copy" } },
        { role: "assistant", content: "https://ivy:fig@demo.invalid --access-token oak" },
      ].map((record) => JSON.stringify(record) + "\n").join(""));
      const expected = "Assistant · https://ivy:«redacted»@demo.invalid --access-token «redacted»";
      h.step(
        h.waitUntil((x) => plain(x.stdout.text()).includes(rowLabel), "unmanaged row"),
        (x) => x.stdin.type(clickPanel(x, rowLabel)),
        h.waitUntil((x) => plain(x.stdout.text()).includes("demo.invalid"), "transcript message"),
        (x) => {
          expect(plain(x.stdout.text())).toContain(expected);
          expect(plain(x.stdout.text())).not.toMatch(/:fig@|--access-token oak/);
          const end = 44 + expected.length;
          // The only message sits on the last row of text.
          x.stdin.type(`\x1b[<0;45;25M\x1b[<32;${end};25M\x1b[<0;${end};25m`);
          expect(x.copied.at(-1)).toBe(expected);
        },
      );
      expect(await h.run()).toBe(0);
    } finally {
      if (child.exitCode === null && child.kill()) await once(child, "exit");
    }
  });

  it("clicks, follows, scrolls and copies an unmanaged agent without writing to either session", async () => {
    const h = new Harness({ columns: 120, rows: 26, panelWidth: 44, layoutConfig: {
      layout: { maxPerWindow: 12, sharedWindows: 2, groups: [{ title: "garden", projects: ["h2a", "orchard"] }] },
    }, unmanagedProbe: {
      listProcesses: () => processes,
      readUid: () => process.getuid?.(),
      readCwd: (pid) => pid === 66002 ? missingCwd : cwd,
    } });
    const processes: NonNullable<ReturnType<UnmanagedSessionProbe["listProcesses"]>>[number][] = [];
    const cwd = join(h.home, "src", "orchard", "orchard-codex");
    const missingCwd = join(h.home, "src", "orchard", "orchard-muse");
    mkdirSync(cwd, { recursive: true });
    const program = join(cwd, "codex.mjs");
    writeFileSync(program, 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);');
    const child = spawn(process.execPath, [program, "exec", "resume", "orchard-garden"], { cwd, stdio: ["pipe", "pipe", "ignore"] });
    try {
      await once(child.stdout, "data");
      const pid = child.pid!;
      const startTimeTicks = readProcessStartTime(pid);
      expect(startTimeTicks).toBeDefined();
      processes.push({ pid, ppid: process.pid, state: "S", argv: [process.execPath, program], startTimeTicks });
      processes.push({ pid: 66002, ppid: process.pid, state: "S", argv: ["muse"], startTimeTicks: 1 });
      const ids = paneLaneIdentifiers([`unmanaged:${pid}`, "unmanaged:66002"]);
      const codexLabel = `orchard · ${ids.get(`unmanaged:${pid}`)}`;
      const museLabel = `orchard · ${ids.get("unmanaged:66002")}`;
      const store = join(h.home, ".codex", "archived_sessions");
      mkdirSync(store, { recursive: true });
      const path = join(store, "rollout-fixture-orchard-garden.jsonl");
      const message = (text: string) => JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: text } }) + "\n";
      writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { cwd, id: "orchard-garden" } }) + "\n" +
        Array.from({ length: 20 }, (_, i) => message(`Orchard entry ${i}`)).join(""));
      let mark = 0;
      h.step(
        h.waitUntil((x) => plain(x.stdout.text()).includes(codexLabel), "unmanaged row"),
        (x) => x.stdin.type(clickPanel(x, codexLabel)),
        h.waitUntil((x) => plain(x.stdout.text()).includes("Assistant · Orchard entry 19"), "newest transcript message"),
        (x) => {
          expect(plain(x.stdout.text())).toContain("Read-only · no h2a-managed terminal");
          x.stdin.type("\x1b[<0;45;25M\x1b[<32;72;25M\x1b[<0;72;25m");
          expect(x.copied.at(-1)).toBe("Assistant · Orchard entry 19");
          x.stdin.type("do not write\r\x1b[<1;50;3M\x1b[<1;50;3m");
          mark = x.stdout.mark();
          x.stdin.type("\x1b[<64;50;3M");
        },
        h.waitUntil((x) => plain(x.stdout.since(mark)).includes("Orchard entry 7"), "wheel up over the main zone"),
        (x) => { mark = x.stdout.mark(); x.stdin.type("\x1b[5"); x.stdin.type("~"); },
        h.waitUntil((x) => plain(x.stdout.since(mark)).includes("Orchard entry 0"), "PgUp history"),
        (x) => {
          x.stdin.type("\x1b[6~".repeat(4));
          appendFileSync(path, message("Irrigation continues"));
        },
        h.waitUntil((x) => plain(x.stdout.text()).includes("Assistant · Irrigation continues"), "appended message"),
        (x) => {
          x.stdin.type("\x1b[<0;45;25M\x1b[<32;77;25M\x1b[<0;77;25m");
          expect(x.copied.at(-1)).toBe("Assistant · Irrigation continues");
          x.stdin.type(clickPanel(x, museLabel));
        },
        h.waitUntil((x) => plain(x.stdout.text()).includes("Transcript not found"), "missing transcript in the main zone"),
        (x) => expect(plain(x.stdout.text())).toContain("process exited or its identity could not be verified"),
      );
      expect(await h.run()).toBe(0);
      expect(h.fleet.all().flatMap((session) => session.writes)).toEqual([]);
      expect(h.execCalls).toEqual([]);
      expect(child.exitCode).toBeNull();
    } finally {
      if (child.exitCode === null && child.kill()) await once(child, "exit");
    }
  });
});

describe("V1 — the station runs the action of a decision row", () => {
  /** Two live rows and one decision row, fed by an injected snapshot; the first steps click that row. */
  const decisionStation = (
    row: (home: string) => Partial<RightPanelDecision>, asker: RightPanelSessionStatus = "running", env?: NodeJS.ProcessEnv,
    click = "Prune plan",
  ): Harness => {
    let decision: RightPanelDecision | undefined;
    const h: Harness = new Harness({ columns: 140, panelWidth: 44, panel: {
      ...(env ? { env } : {}),
      loadSnapshot: ({ currentSessionId, seenDecisionKeys }) => buildRightPanelSnapshot({
        currentSessionId: currentSessionId ?? "", seenDecisionKeys,
        groups: [{ title: "core", sessions: [
          { id: "h2a-api", label: "api", status: "running", mtimeMs: 2 },
          { id: "h2a-conductor", label: "conductor", status: asker, mtimeMs: 1 },
        ] }],
        decisions: [decision ??= {
          id: "decision-orchard", title: "Prune plan", kind: "decision", outcome: "pending",
          actorIds: ["h2a-api", "h2a-conductor"], ...row(h.home),
        }],
      }),
    } });
    h.step(
      h.waitUntil((x) => x.displayed().includes("h2a-api") && plain(x.stdout.text()).includes("Prune plan"), "decision row"),
      (x) => x.stdin.type(clickPanel(x, click)),
      // The only row is the selected one: one click runs it. A row not yet selected takes a second click.
      (x) => { if (x.of("decision-action").length === 0) x.stdin.type(clickPanel(x, click)); },
      h.waitUntil((x) => x.of("decision-action").length > 0, "decision action"),
    );
    return h;
  };
  const hostLog = (h: Harness): string[] => [...h.fleet.hosts.values()].flatMap((host) => host.log);

  it("shows a markdown file of the journal repository in the read-only view", async () => {
    const h = decisionStation((home) => {
      const path = join(home, "src", "h2a", "docs", "orchard.md");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "# Orchard pruning\n\nPrune the hedge first.\n" + Array.from({ length: 60 }, (_, i) => `Hedge ${i}.\n`).join(""));
      return { dossierLink: path, journalOfRecord: join(home, "src", "h2a", ".track") };
    });
    h.step(
      h.waitUntil((x) => plain(x.stdout.text()).includes("Prune the hedge first."), "markdown view"),
      (x) => {
        expect(plain(x.stdout.text())).toContain("Read-only · ");
        expect(plain(x.stdout.text())).not.toContain("Hedge 59.");
        x.stdin.type("\x1b[6~".repeat(4));
      },
      h.waitUntil((x) => plain(x.stdout.text()).includes("Hedge 59."), "PgDn to the end of the document"),
    );
    expect(await h.run()).toBe(0);
    expect(h.of("decision-action")[0]).toEqual({ type: "decision-action", outcome: "shown" });
    expect(h.opened).toEqual([]);
    expect(h.fleet.all().flatMap((session) => session.writes)).toEqual([]);
  });

  it("focuses the live asker of a question row, without a takeover", async () => {
    const h = decisionStation(() => ({ kind: "question", sessionId: "h2a-conductor" }));
    h.step(h.waitUntil((x) => x.displayed().includes("h2a-conductor"), "asker displayed"));
    expect(await h.run()).toBe(0);
    expect(h.of("decision-action")[0]).toEqual({ type: "decision-action", outcome: "focused" });
    expect(hostLog(h)).toContain("acquire:h2a-conductor");
    expect(hostLog(h).filter((entry) => entry.includes("takeover"))).toEqual([]);
  });

  it.each([
    ["a row with no target", {}, "running", "no-target", "Nothing to open for this row"],
    ["a question whose asker failed", { kind: "question", sessionId: "h2a-conductor" }, "failed", "asker-ended", "Refused: asker-ended · Prune plan"],
    ["a question whose asker is unknown", { kind: "question", sessionId: "h2a-conductor" }, "unknown", "asker-ended", "Refused: asker-ended · Prune plan"],
  ] as const)("names the refusal on a card for %s", async (_name, row, asker, reason, card) => {
    const h = decisionStation(() => row, asker);
    h.step(h.waitUntil((x) => squashed(x.stdout.text()).includes(card), "refusal card"));
    expect(await h.run()).toBe(0);
    expect(h.of("decision-action")[0]).toEqual({ type: "decision-action", outcome: "refused", reason });
    expect(h.displayed()).not.toContain("h2a-conductor");
    expect(hostLog(h)).not.toContain("acquire:h2a-conductor");
    expect(h.opened).toEqual([]);
  });

  it("opens a dossier on a host of H2A_PANE_DOSSIER_HOSTS, whatever the case it is written in", async () => {
    const h = decisionStation(() => ({ dossierLink: "https://docs.example.invalid/orchard" }), "running",
      { ...process.env, H2A_PANE_DOSSIER_HOSTS: " Docs.Example.INVALID ,, " });
    expect(await h.run()).toBe(0);
    expect(h.of("decision-action")[0]).toEqual({ type: "decision-action", outcome: "opened" });
    expect(h.opened).toEqual(["https://docs.example.invalid/orchard"]);
  });

  // `chat:<id>` is a not-openable link of a question row that also carries its asker.
  const chatLink = { kind: "question", source: "cli-question", sessionId: "h2a-conductor", dossierLink: "chat:orchard" } as const;

  it("opens the asker of a question row that also shows a chat link", async () => {
    const h = decisionStation(() => chatLink, "running", undefined, "chat:orchard");
    expect(await h.run()).toBe(0);
    expect(h.of("decision-action")[0]).toEqual({ type: "decision-action", outcome: "focused" });
    expect(hostLog(h)).toContain("acquire:h2a-conductor");
    expect(h.opened).toEqual([]);
  });

  it("says the asker ended when a question row shows a chat link and its asker is dead", async () => {
    const h = decisionStation(() => chatLink, "failed", undefined, "chat:orchard");
    expect(await h.run()).toBe(0);
    expect(h.of("decision-action")[0]).toEqual({ type: "decision-action", outcome: "refused", reason: "asker-ended" });
    expect(squashed(h.stdout.text())).toContain("Refused: asker-ended");
    expect(hostLog(h)).not.toContain("acquire:h2a-conductor");
  });
});

describe("L2 — sub-agents visible collapsed without launching or opening terminals", () => {
  it("shows conductor sub-agents collapsed by default with count, never acquires/launches them until explicitly clicked", async () => {
    const h = new Harness({
      layoutConfig: {
        layout: {
          maxPerWindow: 12,
          sharedWindows: 1,
          groups: [{ title: "portfolio 1", projects: ["h2a"] }],
        },
      },
      sessions: [
        { id: "h2a-conductor", project: "h2a", label: "conductor", host: "/fake/host-1.sock", mtime: 1_700_000_200_000 },
      ],
    });
    const host = h.fleet.host("/fake/host-1.sock");
    host.add("h2a-sub-1").emit("SUB READY\r\n");

    const h2aRoot = join(h.home, ".h2a");
    mkdirSync(join(h2aRoot, "presence"), { recursive: true });
    mkdirSync(join(h2aRoot, "registry"), { recursive: true });
    const nowIso = new Date().toISOString();
    writeFileSync(
      join(h2aRoot, "presence", "sess-cond.json"),
      JSON.stringify({
        sessionId: "sess-cond",
        instance: "claude:conductor:01",
        host: "claude",
        pid: process.pid,
        name: "conductor",
        startedAt: nowIso,
        heartbeatAt: nowIso,
        state: "live",
        launchContext: {
          cwd: join(h.home, "src", "h2a"),
          command: "h2a mcp-serve",
          nativePty: { session: "h2a-conductor" },
        },
      }),
    );
    writeFileSync(
      join(h2aRoot, "registry", "subagents.jsonl"),
      JSON.stringify({
        id: "claude:conductor:01~Researcher",
        parentInstance: "claude:conductor:01",
        name: "Researcher",
        createdAt: nowIso,
      }) + "\n",
    );
    writeFileSync(join(h2aRoot, "registry", "subagent-audit.jsonl"), "");
    const existingReg = JSON.parse(readFileSync(join(h.home, "registry.json"), "utf8")) as {
      version: number;
      entries: RegistryEntry[];
    };
    existingReg.entries.push({
      id: "job-sub-1",
      tool: "claude",
      kind: "local-native",
      cwd: join(h.home, "src", "h2a"),
      tmuxSession: "h2a-sub-1",
      label: "sub-1",
      role: "job",
      jobState: "running",
      sessionClass: "background",
      delegationOrigin: "cli:h2a-delegate",
      delegatorInstance: "claude:conductor:01",
      delegatorTmuxSession: "h2a-conductor",
      // The recorded launch pid of the worker: a live delegated execution is
      // claimed only when it is the pid the host reports for that session
      // (status-projection, recorded agent pane pid). The fake host runs 4242.
      pid: 4242,
      enrolledAt: nowIso,
      lastSeenAt: nowIso,
      source: "run",
    });
    writeFileSync(join(h.home, "registry.json"), JSON.stringify(existingReg, null, 2));

    let afterExpandMark = 0;
    h.step(
      (x) => {
        // Conductor alone is displayed; sub-agent has ZERO leases and ZERO launches.
        expect(x.displayed()).toEqual(["h2a-conductor"]);
        expect(x.fleet.session("h2a-sub-1").controllerId).toBeNull();
        expect(x.execCalls).toEqual([]);
        const rendered = squashed(x.stdout.text());
        expect(rendered).toContain("▸");
        expect(rendered).toContain("conductor (2)");
        expect(rendered).not.toContain("sub-1");
        expect(rendered).not.toContain("Researcher");
        afterExpandMark = x.stdout.mark();
        // Click fold glyph on conductor row to unfold children -> still opens NO terminal!
        // Once displayed, the row carries the ▶ icon (inc5-6) and its title gives
        // way first (owner decision: role kept, session title ellipsized): find it by its count.
        x.stdin.type(clickPanel(x, "(2)", "▸"));
      },
      (x) => {
        const rendered = squashed(x.stdout.since(afterExpandMark));
        expect(rendered).toContain("▾");
        // The ▶ icon (displayed here, inc5-6) sits by the state dot: the title
        // gives way before the role and the count (ARCH r4 §3 L4).
        expect(rendered).toMatch(/conduc\S* \(2\)/);
        expect(rendered).toContain("▶");
        expect(rendered).not.toContain("[ici]");
        expect(rendered).toContain("sub-1");
        expect(rendered).toContain("Researcher");
        expect(x.displayed()).toEqual(["h2a-conductor"]);
        expect(x.fleet.session("h2a-sub-1").controllerId).toBeNull();
        expect(x.execCalls).toEqual([]);
        // Now click child sub-1 explicitly -> switches to it on owner click.
        x.stdin.type(clickPanel(x, "sub-1"));
      },
      tick,
      (x) => {
        expect(x.displayed()).toEqual(["h2a-conductor", "h2a-sub-1"]);
      },
    );
    expect(await h.run()).toBe(0);
    expect(h.execCalls).toEqual([]);
  });
});

describe("L3 — restore loop fix, cancelable readOutput, and stopped-by-owner posture", () => {
  it("aborts a 30 s readOutput wait immediately on Ctrl-\\ detach without waiting for RPC timeout", async () => {
    const h = new Harness();
    h.autoDetach = false;
    h.fleet.host("/fake/host-1.sock").hooks.beforeRead = async () => new Promise<never>(() => {});

    const started = performance.now();
    setTimeout(() => {
      h.stdin.type(Buffer.from([0x1c]));
    }, 30);

    const code = await h.run();
    const elapsed = performance.now() - started;
    expect(code).toBe(0);
    expect(elapsed).toBeLessThan(500);
    expect(h.of("closed").at(-1)).toMatchObject({ reason: "detach" });
  });

  it("respects stopped-by-owner rows in the station pane without queuing or relaunching them", async () => {
    const h = new Harness({
      sessions: [
        {
          id: "h2a-api",
          project: "h2a",
          label: "api",
          host: "/fake/host-1.sock",
          mtime: 1_700_000_200_000,
          convId: S2C1,
        },
      ],
      deadSessions: [
        {
          id: "h2a-stopped",
          project: "h2a",
          label: "manual-stop",
          host: "/fake/host-1.sock",
          mtime: 1_700_000_100_000,
          convId: S2C2,
        },
      ],
    });
    h.autoDetach = false;
    const regPath = join(h.home, "registry.json");
    const reg = JSON.parse(readFileSync(regPath, "utf8")) as {
      version: number;
      entries: RegistryEntry[];
    };
    const target = reg.entries.find((e) => e.tmuxSession === "h2a-stopped" || e.id === "h2a-stopped");
    if (target) {
      target.restorePolicy = "manual";
      target.restorePolicyUpdatedAt = new Date().toISOString();
    }
    writeFileSync(regPath, JSON.stringify(reg, null, 2));

    h.step((x) => {
      const restorable = x.lastSnapshot().workspaces.flatMap((w) => w.restorable ?? []);
      const row = restorable.find((r) => r.label === "manual-stop");
      expect(row).toMatchObject({
        reason: "stopped-by-owner",
        state: "ended",
        reasonText: "stopped by owner",
      });
      expect(row?.relaunch).toBeUndefined();
      expect(x.execCalls).toEqual([]);
      x.stdin.type(Buffer.from([0x1c]));
    });

    expect(await h.run()).toBe(0);
    expect(h.execCalls).toEqual([]);
  });
});

describe("inc5-5 — clean screen at close, first keystroke kept (functional demo gaps 2 and 6)", () => {
  const renderScreen = async (data: string, cols = 160, rows = 40): Promise<{ lines: string[]; cursor: [number, number] }> => {
    const term = new XtermTerminal({ cols, rows, allowProposedApi: true });
    await new Promise<void>((resolve) => term.write(data, resolve));
    const b = term.buffer.active;
    const lines = Array.from({ length: rows }, (_, y) => b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
    const cursor: [number, number] = [b.cursorY, b.cursorX];
    term.dispose();
    return { lines, cursor };
  };

  it("gap 2: Ctrl-\\ undoes the terminal first, then clears the screen and writes the notice on row 1", async () => {
    const h = new Harness();
    h.autoDetach = false;
    let mark = -1;
    h.step(tick, (x) => {
      mark = x.stdout.mark();
      x.stdin.type(DETACH);
    });
    expect(await h.run()).toBe(0);
    expect(h.of("closed")).toEqual([{ type: "closed", reason: "detach" }]);
    const closing = h.stdout.since(mark);
    const clearAt = closing.lastIndexOf(`${E}[2J`);
    expect(clearAt).toBeGreaterThan(-1);
    // Nothing that moves the cursor home (DECSTBM) comes after the clear.
    const after = closing.slice(clearAt);
    expect(after).not.toContain(`${E}[r`);
    expect(after).toMatch(/^\x1b\[2J\[h2a\] [^\r\n]+\r\n$/);
    // As the shell sees it: the notice alone on row 1, the cursor at the start of row 2.
    const screen = await renderScreen(h.stdout.text());
    expect(screen.lines[0]).toMatch(/^\[h2a\] /);
    expect(screen.lines.slice(1).every((line) => line.trim() === "")).toBe(true);
    expect(screen.cursor).toEqual([1, 0]);
    // Then the shell prompt lands right below the notice.
    const withPrompt = await renderScreen(`${h.stdout.text()}shell$ `);
    expect(withPrompt.lines[1]!.trimEnd()).toBe("shell$");
  });

  it("#793: keystrokes typed once the session is painted, before the sentinel reply, are dropped during activation", async () => {
    const h = new Harness({ tty: true });
    const api = h.fleet.session("h2a-api");
    let sentinels = 0;
    h.stdout.onWrite = (chunk) => {
      if (!chunk.includes(`${E}[5n`)) return;
      sentinels += 1;
      if (sentinels !== 1) return;
      // The owner types right after the session appeared, before the terminal
      // answered the sentinel; a terminal reply (DA) is interleaved and split.
      h.stdin.type("b");
      h.stdin.type(`${E}[?6`);
      h.stdin.type(`2;22c${E}]11;rgb:0000/0000/0000${E}\\o`);
      h.stdin.type(`n${E}[0n`);
      h.stdin.type("jour\r");
    };
    h.step(tick, tick);
    expect(await h.run()).toBe(0);
    expect(h.displayed()).toEqual(["h2a-api"]);
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual(["answered"]);
    // #793: every byte received during activation was dropped; nothing was
    // replayed to the session once the gate opened.
    expect(api.writes.join("")).toBe("");
    const dropped = h.of("input-dropped").reduce((sum, event) => sum + event.bytes, 0);
    expect(dropped).toBe(
      "b".length +
        `${E}[?6`.length +
        `2;22c${E}]11;rgb:0000/0000/0000${E}\\o`.length +
        `n${E}[0n`.length +
        "jour\r".length,
    );
  });

  it("#793: keystrokes typed when the sentinel goes unanswered are dropped during activation", async () => {
    const h = new Harness({ tty: true });
    const api = h.fleet.session("h2a-api");
    let sentinels = 0;
    h.stdout.onWrite = (chunk) => {
      if (!chunk.includes(`${E}[5n`)) return;
      sentinels += 1;
      if (sentinels === 1) h.stdin.type("salut");
    };
    h.step(tick, tick);
    expect(await h.run()).toBe(0);
    expect(h.of("sentinel").map((event) => event.outcome)).toEqual(["timeout"]);
    expect(api.writes.join("")).toBe("");
  });
});


describe("pane copy fix: the session zone gestures, end to end in the station", () => {
  const SGRM = (button: number, x: number, y: number, release = false): string =>
    `\x1b[<${button};${x};${y}${release ? "m" : "M"}`;
  // Panel on the left, 32 columns: the session zone starts at column 33.
  const X0 = 33;

  it("copies a drag, pastes a middle click and a terminal paste, never leaking to the session", async () => {
    const h = new Harness({
      tty: true,
      columns: 120,
      rows: 30,
      statusBar: (stdout, id) =>
        createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => 0, { enabled: false }),
    });
    const api = h.fleet.session("h2a-api");
    let lines = "";
    for (let i = 1; i <= 80; i += 1) lines += `api ligne ${String(i).padStart(3, "0")}\r\n`;
    h.primary = "depuis la sélection primaire";
    let mark = 0;
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api"]);
        api.emit(`\x1b[?2004h${lines}COPIE: Bonjour 日本\r\napi> `);
      },
      tick,
      tick,
      (x) => {
        expect(api.writes).toEqual([]);
        mark = x.stdout.mark();
        // Drag over "Bonjour 日本" on row 29 (cells 7..17 of the session).
        x.stdin.type(SGRM(0, X0 + 7, 29) + SGRM(32, X0 + 12, 29) + SGRM(0, X0 + 17, 29, true));
      },
      tick,
      (x) => {
        const b64 = Buffer.from("Bonjour 日本", "utf8").toString("base64");
        expect(x.stdout.since(mark)).toContain(`\x1b]52;c;${b64}\x07\x1b]52;p;${b64}\x07`);
        expect(x.stdout.since(mark)).toContain("\x1b[?1002h");
        expect(x.stdout.since(mark)).toContain("\x1b[?1002l\x1b[?1000h");
        expect(h.copied).toEqual(["Bonjour 日本"]);
        expect(api.writes).toEqual([]);
        x.stdin.type(SGRM(1, X0 + 5, 5));
      },
      tick,
      tick,
      (x) => {
        expect(api.writes.join("")).toBe("\x1b[200~depuis la sélection primaire\x1b[201~");
        // A paste through the terminal (bracketed) reaches the session unchanged.
        x.stdin.type("\x1b[200~collé\rligne 2\x1b[201~");
      },
      tick,
    );
    await h.run();
    expect(api.writes.join("")).toBe(
      "\x1b[200~depuis la sélection primaire\x1b[201~\x1b[200~collé\rligne 2\x1b[201~",
    );
  });

  it("opens a Ctrl+clicked link (wrapped URL or OSC 8), a plain click opens nothing, a drag still copies", async () => {
    const h = new Harness({
      tty: true,
      columns: 120,
      rows: 30,
      statusBar: (stdout, id) =>
        createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => 0, { enabled: false }),
    });
    const api = h.fleet.session("h2a-api");
    // 88 session columns: this URL (after "voir ") is cut over two rows.
    const url = `https://example.org/${"segment/".repeat(10)}fin?x=1`;
    let lines = "";
    for (let i = 1; i <= 40; i += 1) lines += `api ligne ${String(i).padStart(3, "0")}\r\n`;
    const links: string[] = [];
    h.listeners.push((event) => {
      if (event.type === "link") links.push(event.outcome);
    });
    h.step(
      (x) => {
        expect(x.displayed()).toEqual(["h2a-api"]);
        api.emit(
          `${lines}voir ${url}\r\nPR \x1b]8;id=pr;https://example.com/pull/42\x1b\\#42\x1b]8;;\x1b\\ ok\r\napi> `,
        );
      },
      tick,
      tick,
      (x) => {
        // Rows 27-28 hold the URL, row 29 the OSC 8 link, row 30 the prompt.
        // A plain click on the URL opens nothing.
        x.stdin.type(SGRM(0, X0 + 10, 27) + SGRM(0, X0 + 10, 27, true));
      },
      tick,
      (x) => {
        expect(x.opened).toEqual([]);
        // Ctrl+click on the second row of the wrapped URL: the whole URL.
        x.stdin.type(SGRM(16, X0 + 5, 28) + SGRM(16, X0 + 5, 28, true));
      },
      tick,
      (x) => {
        expect(x.opened).toEqual([url]);
        // Ctrl+click on the OSC 8 text "#42": its target.
        x.stdin.type(SGRM(16, X0 + 4, 29) + SGRM(16, X0 + 4, 29, true));
      },
      tick,
      (x) => {
        expect(x.opened).toEqual([url, "https://example.com/pull/42"]);
        // Ctrl+click on plain text: nothing.
        x.stdin.type(SGRM(16, X0 + 1, 30) + SGRM(16, X0 + 1, 30, true));
      },
      tick,
      (x) => {
        expect(x.opened).toHaveLength(2);
        // A Ctrl+drag over the link selects and copies it, opens nothing.
        x.stdin.type(SGRM(16, X0 + 3, 29) + SGRM(48, X0 + 4, 29) + SGRM(16, X0 + 5, 29, true));
      },
      tick,
      (x) => {
        expect(x.opened).toHaveLength(2);
        expect(h.copied).toEqual(["#42"]);
      },
      tick,
    );
    await h.run();
    expect(links).toEqual(["opened", "opened"]);
    // No keystroke, no mouse report ever reached the session.
    expect(api.writes).toEqual([]);
  });

  /** The history view, one screen up: 80 numbered lines, two links after the 35th. */
  const inHistory = (setup = "", statusBar = false, linkLines?: string): { h: Harness; api: FakeSession; actions: () => string[]; open: Step[] } => {
    const h = new Harness({
      tty: true,
      columns: 120,
      rows: 30,
      statusBar: (stdout, id) =>
        createNativeStatusBar(id, stdout as unknown as NodeJS.WriteStream, () => 0, { enabled: statusBar }),
    });
    const api = h.fleet.session("h2a-api");
    const url = `https://example.org/${"segment/".repeat(10)}fin?x=1`;
    let lines = "";
    for (let i = 1; i <= 35; i += 1) lines += `gel ligne ${String(i).padStart(3, "0")}\r\n`;
    lines += linkLines ?? `voir ${url}\r\nPR \x1b]8;id=pr;https://example.com/pull/42\x1b\\#42\x1b]8;;\x1b\\ ok\r\n`;
    for (let i = 36; i <= 80; i += 1) lines += `gel ligne ${String(i).padStart(3, "0")}\r\n`;
    return {
      h,
      api,
      actions: () => h.of("history").map((event) => event.action),
      open: [
        () => api.emit(`${setup}${lines}api> `),
        tick,
        tick,
        (x) => x.stdin.type(SGRM(64, X0 + 5, 5)),
        h.waitUntil((x) => plain(x.stdout.text()).includes("of 85"), "history view"),
        // Further up: only history lines are shown, no row of the screen.
        (x) => x.stdin.type(SGRM(64, X0 + 5, 5).repeat(9)),
        tick,
        tick,
      ],
    };
  };
  /** Outer row (1-based) where the frozen view shows `text`, from the last full frame. */
  const frozenRow = (h: Harness, text: string): number => {
    const frames = h.stdout.text().split("\x1b[?2026h").filter((frame) => frame.includes("History · "));
    const at = frames.at(-1)!.indexOf(text);
    if (at < 0) throw new Error(`not in the frozen view: ${text}`);
    const moves = [...frames.at(-1)!.slice(0, at).matchAll(/\x1b\[(\d+);\d+H/g)];
    return Number(moves.at(-1)![1]);
  };

  it("keeps the history view on a focus report, a press and a drag, and copies the frozen lines", async () => {
    const { h, api, actions, open } = inHistory();
    let row = 0;
    h.step(
      ...open,
      (x) => {
        expect(actions()).toEqual(["open"]);
        x.stdin.type("\x1b[O");
        x.stdin.type("\x1b[I");
      },
      tick,
      (x) => {
        expect(actions()).toEqual(["open"]);
        row = frozenRow(x, "gel ligne 045");
        // Live output behind the view neither moves nor changes what is copied.
        api.emit("sortie en direct\r\n".repeat(20));
        x.stdin.type(SGRM(0, X0 + 4, row));
      },
      tick,
      (x) => {
        expect(actions()).toEqual(["open"]);
        x.stdin.type(SGRM(32, X0 + 6, row + 1));
      },
      tick,
      (x) => x.stdin.type(SGRM(0, X0 + 12, row + 1, true)),
      tick,
      (x) => {
        expect(h.copied).toEqual(["ligne 045\ngel ligne 046"]);
        // The other buttons act on nothing and keep the view too.
        x.stdin.type(SGRM(1, X0 + 5, 5) + SGRM(1, X0 + 5, 5, true) + SGRM(2, X0 + 5, 5) + SGRM(2, X0 + 5, 5, true));
      },
      tick,
      () => expect(actions()).toEqual(["open"]),
    );
    await h.run();
    expect(h.copied).toHaveLength(1);
    expect(api.writes.join("").replace(/\x1b\[[IO]/g, "")).toBe("");
  });

  it("opens a Ctrl+clicked link of the history view: a URL cut by the width, then OSC 8", async () => {
    const { h, api, actions, open } = inHistory();
    const url = `https://example.org/${"segment/".repeat(10)}fin?x=1`;
    let row = 0;
    h.step(
      ...open,
      (x) => {
        row = frozenRow(x, "voir https://example.org/");
        x.stdin.type(SGRM(0, X0 + 10, row) + SGRM(0, X0 + 10, row, true));
      },
      tick,
      (x) => {
        expect(x.opened).toEqual([]);
        x.stdin.type(SGRM(16, X0 + 10, row) + SGRM(16, X0 + 10, row, true));
        x.stdin.type(SGRM(16, X0 + 2, row + 1) + SGRM(16, X0 + 2, row + 1, true));
        x.stdin.type(SGRM(16, X0 + 4, row + 2) + SGRM(16, X0 + 4, row + 2, true));
      },
      tick,
      (x) => {
        expect(x.opened).toEqual([url, url, "https://example.com/pull/42"]);
        expect(actions()).toEqual(["open"]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it.each([
    ["a click on the footer", SGRM(0, X0 + 5, 30) + SGRM(0, X0 + 5, 30, true)],
    ["End", "\x1b[F"],
    ["Esc", "\x1b"],
    ["the wheel down", SGRM(65, X0 + 5, 5).repeat(11)],
  ])("returns to the live screen on %s", async (_name, input) => {
    const { h, api, actions, open } = inHistory();
    h.step(
      ...open,
      (x) => {
        expect(actions()).toEqual(["open"]);
        x.stdin.type(input);
      },
      tick,
      () => expect(actions()).toEqual(["open", "close"]),
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it("keeps the mouse of the history view local when the session reads the mouse", async () => {
    const { h, api, actions, open } = inHistory("\x1b[?1002h\x1b[?1006h");
    let row = 0;
    // PgUp opens the view: the wheel belongs to such a session.
    open[3] = (x) => x.stdin.type("\x1b[5~");
    h.step(
      ...open,
      (x) => {
        row = frozenRow(x, "gel ligne 020");
        x.stdin.type(SGRM(0, X0, row) + SGRM(32, X0 + 5, row) + SGRM(0, X0 + 12, row, true));
      },
      tick,
      () => {
        expect(h.copied).toEqual(["gel ligne 020"]);
        expect(actions()).toEqual(["open"]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it("routes panel wheels and a separator gesture without moving or closing history", async () => {
    const { h, api, actions, open } = inHistory();
    h.step(
      ...open,
      (x) => {
        const row = frozenRow(x, "gel ligne 045");
        x.stdin.type(SGRM(65, 5, 5));
        expect(frozenRow(x, "gel ligne 045")).toBe(row);
        x.stdin.type(SGRM(0, 32, 5) + SGRM(32, 36, 5) + SGRM(0, 36, 5, true));
        expect(actions()).toEqual(["open"]);
      },
      tick,
      (x) => {
        expect(x.persisted().state.panelWidth).toBe(36);
        x.stdin.type(clickPanel(x, "[-] [+]", "[-]"));
        expect(x.persisted().state.panelWidth).toBe(32);
        expect(actions()).toEqual(["open"]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it("gives history keys to the focused panel and restores them on a session click", async () => {
    const { h, api, actions, open } = inHistory();
    h.step(
      ...open,
      (x) => {
        const row = frozenRow(x, "gel ligne 045");
        const mark = x.stdout.mark();
        // The empty part of the panel header gives focus without activating a row.
        x.stdin.type(pressAt(1, 1) + "/v");
        expect(plain(x.stdout.since(mark))).toContain("commande inconnue : /v");
        x.stdin.type("itejkgGq" + "\x1b[A\x1b[B\x1b[5~\x1b[6~\x1b[H\x1b[F" + "/g");
        expect(plain(x.stdout.since(mark))).toContain("/g_");
        expect(frozenRow(x, "gel ligne 045")).toBe(row);
        x.stdin.type("\x1b");
      },
      tick,
      (x) => {
        expect(actions()).toEqual(["open"]);
        const row = frozenRow(x, "gel ligne 045");
        x.stdin.type(pressAt(X0 + 5, row) + "k");
        expect(frozenRow(x, "gel ligne 045")).toBe(row + 1);
        x.stdin.type("q");
        expect(actions()).toEqual(["open", "close"]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it("refuses a URL cut at a host history row or at the frozen screen junction", async () => {
    const { h, api, actions } = inHistory();
    const interior = "https://example.org/interior/" + "a".repeat(88 - "https://example.org/interior/".length);
    const junction = "https://example.org/junction/" + "b".repeat(88 - "https://example.org/junction/".length);
    const frame = await frameFromRetained(
      "screen-continuation\r\nhttps://example.org/complete\r\n", 1, 88, 30, undefined, await loadHeadlessTerminal(),
    );
    if (!frame) throw new Error("missing snapshot fixture");
    api.host.snapshot = async () => ({
      generation: api.host.generation, incarnation: api.incarnation, latestSeq: 1, ageMs: 60_000,
      frame: { ...frame, normalWrapped: [true, ...(frame.normalWrapped?.slice(1) ?? [])] },
    });
    const rows = [...Array<string>(37).fill("fixture row\x1b[K"), interior, "history-continuation\x1b[K", junction];
    const readHistory = vi.fn<NonNullable<StationHostClient["readHistory"]>>(async (_id, { beforeLine = rows.length, count }) => {
      const from = Math.max(0, beforeLine - count);
      return { generation: api.host.generation, incarnation: api.incarnation, seq: 1, total: rows.length, from, lines: rows.slice(from, beforeLine) };
    });
    api.host.readHistory = readHistory;
    h.step(
      (x) => x.stdin.type(SGRM(64, X0 + 5, 5)),
      h.waitUntil((x) => plain(x.stdout.text()).includes("of 70"), "host history page"),
      (x) => {
        expect(readHistory).toHaveBeenCalled();
        for (const url of [interior, junction]) {
          const row = frozenRow(x, url);
          const mark = x.stdout.mark();
          x.stdin.type(SGRM(16, X0 + 5, row) + SGRM(16, X0 + 5, row, true));
          expect(x.opened).toEqual([]);
          expect(plain(x.stdout.since(mark))).toContain("URL may be cut");
        }
        const row = frozenRow(x, "https://example.org/complete");
        x.stdin.type(SGRM(16, X0 + 5, row) + SGRM(16, X0 + 5, row, true));
        expect(x.opened).toEqual(["https://example.org/complete"]);
        expect(actions()).toEqual(["open"]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it.each(["\x1b[", "\x1bO"])("times out a standalone %j without taking the next key", async (alt) => {
    const { h, api, actions, open } = inHistory();
    h.step(
      ...open,
      (x) => x.stdin.type(alt),
      // The input pump writes on its own turn: wait for the bytes themselves.
      h.waitUntil(() => api.writes.join("") === alt, "Alt key sent alone"),
      () => expect(actions()).toEqual(["open", "close"]),
      (x) => x.stdin.type("z"),
    );
    await h.run();
    expect(api.writes.join("")).toBe(alt + "z");
  });

  it.each(["\x1b\r", "\x1bb", "\x1b\x7f", "\x1b\x1b[A", "\x1b]11;rgb:0000/0000/0000\x07"])(
    "closes on %j and sends it whole to the session",
    async (input) => {
      const { h, api, actions, open } = inHistory();
      h.step(
        ...open,
        (x) => x.stdin.type(input),
        h.waitUntil(() => api.writes.join("").length >= input.length, "input sent"),
        () => expect(actions()).toEqual(["open", "close"]),
      );
      await h.run();
      expect(api.writes.join("")).toBe(input);
    },
  );

  it("reads the echo of a keystroke without waiting out the idle pause", async () => {
    const { h, api } = inHistory();
    let after = 0;
    h.step(
      h.waitUntil((x) => x.delays.at(-1) === 500, "idle cadence"),
      (x) => {
        const held = x.holdDelays((ms) => ms === 500);
        after = x.delays.length;
        // Typed once the loop is really paused; the timer only ends a failing run.
        setImmediate(() => x.stdin.type("a"));
        setTimeout(() => held.release(), 1_000).unref();
      },
      h.waitUntil(() => api.writes.join("") === "a", "key sent"),
    );
    await h.run();
    // The idle pause under way, then the short read that paints the echo.
    // Then the usual cadence: the host counts reads before it answers a query.
    expect(h.delays.slice(after, after + 2)).toEqual([500, 10]);
    expect(h.delays.slice(after + 2).every((ms) => ms >= 100)).toBe(true);
  });

  it("keeps the idle pause on pointer motion sent to the session", async () => {
    const { h, api } = inHistory("\x1b[?1003h\x1b[?1006h");
    let after = 0;
    h.step(
      () => api.emit("\x1b[?1003h\x1b[?1006hready"),
      h.waitUntil((x) => x.delays.at(-1) === 500, "idle cadence"),
      (x) => {
        after = x.delays.length;
        x.stdin.type(SGRM(35, X0 + 5, 5));
      },
      h.waitUntil(() => api.writes.length > 0, "motion sent"),
    );
    await h.run();
    expect(h.delays.slice(after)).not.toContain(10);
  });

  it("consumes only the Escape that closes the history view", async () => {
    const { h, api, actions, open } = inHistory();
    h.step(
      ...open,
      (x) => {
        x.stdin.type("\x1b");
        x.stdin.type("\x1b");
      },
      tick,
      () => expect(actions()).toEqual(["open", "close"]),
    );
    await h.run();
    expect(api.writes.join("")).toBe("\x1b");
  });

  it("keeps a fragmented mouse gesture following the closing Escape local", async () => {
    const { h, api, actions, open } = inHistory("\x1b[?1002h\x1b[?1006h");
    open[3] = (x) => x.stdin.type("\x1b[5~");
    h.step(
      ...open,
      (x) => {
        x.stdin.type("\x1b");
        for (const byte of SGRM(0, X0 + 5, 5)) x.stdin.type(byte);
        expect(actions()).toEqual(["open", "close"]);
        x.stdin.type(SGRM(32, X0 + 6, 5) + SGRM(0, X0 + 6, 5, true) + "live");
      },
      tick,
    );
    await h.run();
    expect(api.writes.join("")).toBe("live");
  });

  it("repaints the frozen history footer on a terminal resize", async () => {
    const { h, api, actions, open } = inHistory();
    h.step(
      ...open,
      (x) => {
        const mark = x.stdout.mark();
        x.stdout.rows = 27;
        x.resizeListener?.();
        // The relay moves and erases by session column, so only the row is fixed.
        expect(x.stdout.since(mark)).toMatch(/\x1b\[27;\d+H(?:\x1b\[[\d;]*[A-Za-z])*History · lines/);
        expect(actions()).toEqual(["open"]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it.each([66, 67])("keeps the viewport on the same rows for horizontal wheel button %d", async (button) => {
    const { h, api, actions, open } = inHistory();
    h.step(
      ...open,
      (x) => {
        const row = frozenRow(x, "gel ligne 045");
        x.stdin.type(SGRM(button, X0 + 5, 5));
        expect(frozenRow(x, "gel ligne 045")).toBe(row);
        expect(actions()).toEqual(["open"]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it.each(["q", SGRM(64, X0 + 5, 5)])("ends selection motion before handling %j", async (input) => {
    const { h, api, open } = inHistory();
    h.step(
      ...open,
      (x) => {
        x.stdin.type(SGRM(0, X0 + 1, 5) + SGRM(32, X0 + 8, 5));
        const since = x.stdout.mark();
        x.stdin.type(input);
        expect(x.stdout.since(since)).toContain("\x1b[?1002l\x1b[?1000h");
        x.stdin.type(SGRM(0, X0 + 8, 5, true));
        expect(x.copied).toEqual([]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });

  it("consumes the separate release of a footer press and preserves its trailing input", async () => {
    const { h, api, actions, open } = inHistory("\x1b[?1002h\x1b[?1006h");
    open[3] = (x) => x.stdin.type("\x1b[5~");
    h.step(
      ...open,
      (x) => x.stdin.type(SGRM(0, X0 + 5, 30)),
      (x) => {
        expect(actions()).toEqual(["open", "close"]);
        x.stdin.type(SGRM(32, X0 + 5, 29) + SGRM(0, X0 + 5, 29, true) + "live");
      },
      tick,
    );
    await h.run();
    expect(api.writes.join("")).toBe("live");
  });

  it("forwards the original bytes after the wheel reaches live in the same chunk", async () => {
    const { h, api, actions, open } = inHistory();
    h.step(
      ...open,
      (x) => x.stdin.type(SGRM(65, X0 + 5, 5).repeat(11) + "qé"),
      tick,
      () => expect(actions()).toEqual(["open", "close"]),
    );
    await h.run();
    expect(api.writes.join("")).toBe("qé");
  });

  it("holds fragmented focus and mouse reports in history", async () => {
    const { h, api, actions, open } = inHistory("\x1b[?1004h");
    h.step(
      ...open,
      (x) => {
        const row = frozenRow(x, "gel ligne 045");
        for (const byte of "\x1b[O" + SGRM(0, X0, row) + SGRM(0, X0 + 12, row, true)) {
          x.stdin.type(byte);
          expect(actions()).toEqual(["open"]);
        }
        expect(x.copied).toEqual(["gel ligne 045"]);
      },
      tick,
      () => expect(api.writes.join("")).toBe("\x1b[O"),
    );
    await h.run();
  });

  it("opens a collapsed panel through the status bar marker while history stays open", async () => {
    const { h, api, actions, open } = inHistory("", true);
    h.step(
      ...open,
      (x) => x.stdin.type(pressAt(2, 30)),
      tick,
      () => expect(api.resizes.at(-1)).toMatchObject({ cols: 119, rows: 29 }),
      (x) => x.stdin.type(pressAt(2, 30)),
      tick,
      () => {
        expect(api.resizes.at(-1)).toMatchObject({ cols: 88, rows: 29 });
        expect(actions()).toEqual(["open"]);
      },
    );
    await h.run();
  });

  it("opens the clicked URL even when identical text ends another row at the viewport edge", async () => {
    const url = "https://a.io/12";
    const edge = "edge ".padEnd(88 - url.length) + url;
    const { h, api, open } = inHistory("", false, `first ${url}\r\n${edge}\r\n34/fin\r\n`);
    const ctrlClick = (col: number, row: number): string => SGRM(16, col, row) + SGRM(16, col, row, true);
    h.step(
      ...open,
      (x) => {
        const row = frozenRow(x, edge);
        x.stdin.type(ctrlClick(X0 + 87, row));
        x.stdin.type("k".repeat(29 - row));
        expect(frozenRow(x, edge)).toBe(29);
        x.stdin.type(ctrlClick(X0 + 7, 28));
        x.stdin.type(ctrlClick(X0 + 87, 29));
        expect(x.opened).toEqual([url, url, url]);
      },
    );
    await h.run();
    expect(api.writes).toEqual([]);
  });
});

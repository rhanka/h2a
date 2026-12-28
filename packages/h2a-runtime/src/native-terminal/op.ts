#!/usr/bin/env node
/**
 * One-shot synchronous-facing operations against the native terminal host.
 *
 * The h2a session verbs are synchronous (they shell out to the `tmux` binary
 * with spawnSync). The native host speaks an async unix-socket protocol, so
 * this entrypoint plays the role tmux's binary plays: one process invocation =
 * one operation, JSON on stdout, exit 0/1. `native-host.ts` execFileSync's it.
 *
 * Operations (argv[2]):
 *   ensure-host                       -> {hostPid, generation, socketPath}
 *   list                              -> {sessions: [...]}
 *   state   --id X                    -> session state
 *   probe   --id X                    -> {verdict: live|dead|unknown, ...}
 *                                     3-state liveness; classifies IN-BAND
 *                                     (exit 0) so a caller never reads a
 *                                     generic failure as proof of death
 *   create  --id X --cwd D [--cols N --rows N] [--env-file F] -- cmd args...
 *   drive   --target I --b64 TEXT      resolve a native session and submit TEXT
 *   write   --id X --b64 TEXT         raw keystrokes (base64, controller-scoped)
 *   paste   --id X --b64 TEXT         ONE bracketed-paste block (tmux paste -p twin)
 *   enter   --id X                    submit (CR)
 *   capture --id X [--bytes N]        -> {text} ANSI-stripped tail of the stream
 *   pid     --id X                    -> {pid}
 *   kill    --id X [--signal S]       stop the session (escalates to SIGKILL)
 *   kill-if-incarnation --id X --generation G --incarnation I
 *                                     fenced owner stop for explicit restart
 *   attach  --id X [--takeover]       interactive raw bridge on this terminal
 *                                     (becomes observer with banner under remote
 *                                     control; first keystroke takes back;
 *                                     detach: Ctrl-\\ ; exits when session exits)
 *   station [--state-file F] [--group G] [--lazy] [--force-gateway gateway|direct]
 *                                     every live session on this terminal, one
 *                                     displayed at a time (`h2a restore --station`;
 *                                     detach: Ctrl-\\ ; sessions keep running)
 *   host-stop                         SIGTERM the host process (sessions stop)
 */
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  execFile,
  type ChildProcess,
  type ExecFileOptionsWithStringEncoding,
} from "node:child_process";
import {
  classifyCliCommand,
  guardPaneBeforeAutomatedInput,
  MCP_AGY_LAUNCH_BUDGET_MS,
  verifyNativeHostScopeFromProc,
  type NativeMemoryPolicy,
  type NativeSessionClass,
} from "../onboarding-core.js";
import { NativeTerminalClient, NativeTerminalRequestTimeoutError } from "./client.js";
import { refreshInteractiveDisplayEnv } from "../interactive-display-env.js";
import { coreSpawnTarget } from "../identity-operator-break.js";
import { loadRegistry, registryEntriesForNativeTarget, unreadableRowsForTarget } from "../registry.js";
import { refreshPendingMuseConvIds } from "../pane-session.js";
import {
  NATIVE_TERMINAL_AUTOMATION_ACTIVITY_FLOOR_MS,
  NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
  NATIVE_TERMINAL_HEALTH_TIMEOUT_MS,
  NATIVE_TERMINAL_PROTOCOL_VERSION,
  NativeTerminalRemoteError,
} from "./protocol.js";
import type {
  NativeTerminalControllerLease,
  NativeTerminalSessionState,
} from "./host.js";
import { NativeTerminalHostSupervisor } from "./supervisor.js";
import { proveNativeTerminalEndpointAbsent, proveNativeTerminalEndpointAbsentReadOnly, withNativeTerminalStartupLock } from "./server.js";
import { assertNativeTerminalDowngradeSafe, assertNativeTerminalLaunchSocket, defaultNativeTerminalSocketPath, knownNativeTerminalSocketPaths, launchNativeTerminalSocketPaths,
  inspectPrivateNativeTerminalSocket, sameNativeTerminalSocket } from "./socket-path.js";
import { collectNativeInventory, publicationContenderObserved, readNativeTerminalSuccessor, resolveNativeOwner, type NativeInventory } from "./fleet.js";
import { renderTerminalLastLine, renderTerminalScreen } from "./screen.js";
import { detectComposerDraft } from "../composer-draft.js";
import { copyWithLocalTools, readPrimaryWithLocalTools } from "./clipboard.js";
import { openLinkTarget } from "./link-opener.js";
import {
  renderSessionRows,
  selectionText,
  sgrSequenceFromAttr,
  type SelectionTerminal,
  type SessionArea,
  type SessionPoint,
  type SessionSelection,
} from "./session-selection.js";
import { MAX_LINK_LENGTH, OSC8_CLOSE, cellUrlId, findUrls, linkLookupOf, osc8Open, plainUrlAt, wrappedUrlSpans } from "@sentropic/cluster-mesh/workstation/terminal";
import {
  RightPanelController,
  buildRightPanelSnapshot,
  computePanelGeometry,
  resolveRightPanelEnabled,
  resolveRightPanelWidth,
  type PanelGeometry,
  type PanelSide,
  type RightPanelSnapshot,
} from "./right-panel.js";
import {
  RightPanelSnapshotRefresher,
  TrackJournalCache,
  buildLiveRightPanelSnapshot,
  type BuildLiveRightPanelSnapshotOptions,
} from "./right-panel-snapshot.js";
import { resolvePanelH2aRoot } from "./subagent-projection.js";
import { readRemoteConfig, resolvePanelSide } from "../config.js";
import {
  CLIENT_TERMINAL_RESET_SEQUENCE,
  enterRawOutputTty,
  installTtySuspendHandlers,
  restoreTtyState,
  type TtyState,
  type TtyStdout,
} from "../terminal-reset.js";
import { publishAttachReset } from "./attach-recovery.js";
import {
  ATTACH_PENDING_INPUT_MAX_BYTES,
  createSessionView,
  isDefinitiveNativeTerminalAbsence,
  isStateRequestTimeout,
  NativeTerminalSessionReplacedError,
  sessionExitCrashEntry,
  type NativeTerminalAttachClient,
} from "./session-view.js";
import { CliQuestionWatcher } from "@sentropic/cluster-mesh/workstation/terminal";
import {
  runStation,
  type HistoryLinkGuard,
  type StationCliRequest,
  type StationCliResult,
  type StationRuntime,
  type StationStatusBar,
} from "./station.js";
import { appendCrashLog, installCrashHandlers } from "../crash-log.js";
import type {
  NativeStatusBarLinkState,
  NativeStatusBarRightPanelMarker,
  NativeStatusBarSnapshot,
  ReadNativeStatusBarOptions,
} from "../status-projection.js";

export { sessionExitCrashEntry };

const DETACH_BYTE = 0x1c; // Ctrl-\

type Parsed = {
  op: string;
  flags: Map<string, string>;
  command: string[];
};

function parseArgv(argv: ReadonlyArray<string>): Parsed {
  const op = argv[2];
  if (!op) throw new Error("missing operation");
  const flags = new Map<string, string>();
  const command: string[] = [];
  let index = 3;
  for (; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") {
      command.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`);
    if (arg === "--takeover" || arg === "--lazy") {
      flags.set(arg.slice(2), "true");
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${arg} requires a value`);
    flags.set(arg.slice(2), value);
    index += 1;
  }
  return { op, flags, command };
}

function required(parsed: Parsed, name: string): string {
  const value = parsed.flags.get(name);
  if (value === undefined) throw new Error(`--${name} is required`);
  return value;
}

function emitResult(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export function stripAnsi(text: string): string {
  return text
    .replace(/\][^]*(?:|\\)/g, "")
    .replace(/\[\d+G/g, " ")
    .replace(/\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/[78=>]/g, "")
    .replace(/\r/g, "");
}

function socketPathFromEnv(): string {
  const override = process.env["H2A_NATIVE_SOCKET"];
  return override !== undefined && override.length > 0
    ? override
    : defaultNativeTerminalSocketPath();
}

// Every opened client is tracked so the entrypoint can close them on EVERY
// exit path. A client left open after a failed request keeps the event loop
// alive: the op prints its error but never exits, and the synchronous caller
// only learns about it through a 15s ETIMEDOUT.
const openClients = new Set<NativeTerminalClient>();
const hostPings = new WeakMap<
  NativeTerminalClient,
  Awaited<ReturnType<NativeTerminalClient["ping"]>> & { readonly applicationFacetVersion?: unknown }
>();

export function closeAllNativeTerminalOpClients(): void {
  for (const client of openClients) client.close();
  openClients.clear();
}

async function connectExisting(socketPath: string, tracked = true, signal?: AbortSignal): Promise<NativeTerminalClient> {
  signal?.throwIfAborted();
  const identity = await inspectPrivateNativeTerminalSocket(socketPath);
  signal?.throwIfAborted();
  const client = await NativeTerminalClient.connect(socketPath);
  if (tracked) openClients.add(client);
  const abort = () => client.close();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const ping = await client.ping();
    hostPings.set(client, ping);
    if (ping.protocolVersion !== NATIVE_TERMINAL_PROTOCOL_VERSION || !ping.generation?.trim() ||
      !Number.isSafeInteger(ping.hostPid) || ping.hostPid <= 0 ||
      !sameNativeTerminalSocket(identity, await inspectPrivateNativeTerminalSocket(socketPath))) {
      throw new Error("native host identity changed or handshake is invalid");
    }
  } catch (error) { client.close(); openClients.delete(client); throw error; }
  finally { signal?.removeEventListener("abort", abort); }
  return client;
}

class NativeOwnerError extends Error {
  constructor(readonly refusal: { code: string; id: string; reason?: string; sockets?: string[] }) {
    super(`native session ${refusal.id}: ${refusal.code}${refusal.reason ? ` (${refusal.reason})` : ""}`);
  }
}

function inventoryEndpoints(pinned?: string): readonly string[] {
  return knownNativeTerminalSocketPaths(pinned ? { H2A_NATIVE_SOCKET: pinned } : process.env);
}

async function inventoryFor(parsed: Parsed, pinned = parsed.flags.get("socket")): Promise<NativeInventory> {
  return collectNativeInventory(inventoryEndpoints(pinned), connectExisting, proveNativeTerminalEndpointAbsentReadOnly);
}

function creationCollisionCheck(parsed: Parsed) {
  const id = required(parsed, "id");
  const sidecar = parsed.flags.get("sidecar");
  const companion = id.endsWith(".h2a");
  const twin = companion ? id.slice(0, -".h2a".length) : `${id}.h2a`;
  if (companion ? !twin || twin.endsWith(".h2a") || sidecar !== undefined : sidecar !== undefined && sidecar !== twin) {
    throw new Error("invalid native companion name or --sidecar");
  }
  return (inventory: NativeInventory, launchSocket: string | undefined) => {
    const owner = launchSocket === undefined ? undefined : resolve(launchSocket);
    return inventory.sessions.find(session => {
      const otherSocket = resolve(session.socketPath) !== owner;
      if (companion && session.id === twin) return otherSocket;
      return (session.id === id || (!companion && session.id === twin)) &&
        (session.status !== "exited" || otherSocket);
    });
  };
}

function creationFence(parsed: Parsed, generation: string) {
  const incarnation = parsed.flags.get("incarnation");
  return {
    generation: incarnation === undefined ? parsed.flags.get("generation") ?? generation : required(parsed, "generation"),
    incarnation: incarnation ?? randomUUID(),
  };
}

function resolvePinnedOwner(id: string, inventory: NativeInventory, pinned?: string, requireComplete = false) {
  const owner = resolveNativeOwner(id, inventory, requireComplete);
  if (owner.state === "found" && pinned && resolve(pinned) !== resolve(owner.socketPath)) {
    return { state: "unknown" as const, reason: `session owner is on ${owner.socketPath}, outside pinned socket ${pinned}` };
  }
  return owner;
}

/** Same three-state proof for in-process callers and the one-shot probe.
 * Own these connections locally: an async caller must close them even when
 * another endpoint makes the inventory incomplete. */
export async function probeNativeSession(id: string, socketPath?: string, ensureHost = false, requireComplete = ensureHost) {
  async function readOwner() {
    const inventory = await collectNativeInventory(inventoryEndpoints(socketPath),
      path => connectExisting(path, false), proveNativeTerminalEndpointAbsentReadOnly);
    try { return resolvePinnedOwner(id, inventory, socketPath, requireComplete); }
    finally { for (const host of inventory.hosts) host.client?.close(); }
  }

  let owner = await readOwner();
  if (ensureHost && owner.state === "absent") {
    const client = socketPath ? await launchClient(socketPath) : (await selectLaunchClient(true)).client;
    client.close();
    openClients.delete(client);
    owner = await readOwner();
  }
  if (owner.state === "found") return { verdict: owner.session.status === "running" ? "live" : "dead",
    state: { ...owner.session, socketPath: owner.socketPath } };
  if (owner.state === "absent") return { verdict: "dead" };
  return { verdict: "unknown", code: owner.state,
    ...(owner.state === "unknown" ? { reason: owner.reason } : { sockets: owner.sockets, reason: "ambiguous-owner" }) };
}

async function owningClient(parsed: Parsed, id: string, requireComplete = false) {
  const owner = resolvePinnedOwner(id, await inventoryFor(parsed), parsed.flags.get("socket"), requireComplete);
  if (owner.state !== "found") throw new NativeOwnerError({ code: owner.state, id,
    ...(owner.state === "unknown" ? { reason: owner.reason } : {}),
    ...(owner.state === "ambiguous-owner" ? { sockets: owner.sockets } : {}) });
  return owner;
}

async function selectLaunchClient(fenced: boolean): Promise<{ client: NativeTerminalClient; socketPath: string }> {
  const [historical, compatible] = launchNativeTerminalSocketPaths();
  const client = await launchClient(historical);
  if (!compatible) return { client, socketPath: historical };
  try {
    const ping = await client.ping();
    if (!fenced) return { client, socketPath: historical };
    // Initialize the second known endpoint so admission obtains a complete
    // inventory even when the historical host already provides the fence.
    const second = await launchClient(compatible);
    const unused = ping.launchFence === true ? second : client;
    unused.close();
    openClients.delete(unused);
    return ping.launchFence === true ? { client, socketPath: historical } : { client: second, socketPath: compatible };
  } catch (error) { client.close(); openClients.delete(client); throw error; }
}

async function launchClient(socketPath: string): Promise<NativeTerminalClient> {
  assertNativeTerminalLaunchSocket(socketPath);
  assertNativeTerminalDowngradeSafe(socketPath);
  let failure: unknown;
  try { return await connectExisting(socketPath); }
  catch (error) { failure = error; }
  try {
    return await withNativeTerminalStartupLock(socketPath, () => launchClientUnderLock(socketPath, failure),
      signal => connectExisting(socketPath, true, signal));
  } catch (error) {
    // Election expiry is contention, just like publication-lock expiry. The
    // elected publisher can finish as our acquisition deadline expires. Spend
    // the existing successor-health budget on read-only adoption; never use
    // this failure as an absence proof or permission to spawn another host.
    if ((error as Error)?.name === "TimeoutError" || publicationContenderObserved(error)) {
      const successorSignal = AbortSignal.timeout(NATIVE_TERMINAL_HEALTH_TIMEOUT_MS);
      try { return await readNativeTerminalSuccessor(() => connectExisting(socketPath, true, successorSignal), true); }
      catch { /* Preserve the original fail-closed election diagnostic. */ }
    }
    throw error;
  }
}

async function launchClientUnderLock(socketPath: string, error: unknown): Promise<NativeTerminalClient> {
  let absent = false;
  let publisherObserved = false;
  // Launch-only reclamation: inventories never remove the stale inode.
  try { absent = await proveNativeTerminalEndpointAbsent(socketPath, error, undefined, undefined, true); }
  catch (proofError) {
    publisherObserved = publicationContenderObserved(proofError);
    error = new Error(`${error instanceof Error ? error.message : String(error)}; absence proof failed: ${proofError instanceof Error ? proofError.message : String(proofError)}`);
  }
  if (absent) return ensureClient(socketPath);
  // Publication may have completed while the absence proof held/waited for
  // its lock. A fresh handshake can adopt that winner without any takeover.
  try { return await readNativeTerminalSuccessor(() => connectExisting(socketPath), publisherObserved); }
  catch { /* Still uncertain: retain the original proof failure below. */ }
  throw Object.assign(new Error(`${socketPath}: ${error instanceof Error ? error.message : String(error)}; owner death is unproven. Inspect endpoint permissions and the owning process identity, restore probe access, then retry; do not remove a socket or lock while ownership is unproven.`), { socketPath });
}

async function ensureClient(socketPath: string): Promise<NativeTerminalClient> {
  const supervisor = new NativeTerminalHostSupervisor({
    socketPath,
    replayBytesPerSession: 4 * 1024 * 1024,
  });
  const client = await supervisor.client();
  openClients.add(client);
  return client;
}

async function withController<T>(
  client: NativeTerminalClient,
  id: string,
  action: (lease: NativeTerminalControllerLease) => Promise<T>,
): Promise<T> {
  const lease = await client.acquireController(id, `h2a-op-${process.pid}`);
  try {
    return await action(lease);
  } finally {
    await client.releaseController(lease).catch(() => {});
  }
}

async function readAll(client: NativeTerminalClient, id: string): Promise<string> {
  const replay = await client.readOutput(id, 0);
  return replay.chunks.map((chunk) => chunk.data).join("");
}

/**
 * Resolve the perennial instance address first, then its human-facing label,
 * through the runtime registry. The registry owns the native session name;
 * guessing a h2a-<slug> name here could inject into a homonymous session.
 */
type NativeDriveSessionResolution =
  | { readonly state: "found"; readonly id: string; readonly profile?: string }
  | { readonly state: "unresolved" }
  | { readonly state: "unknown" };

function nativeDriveSessionId(target: string): NativeDriveSessionResolution {
  const registry = loadRegistry();
  if (registry.state !== "ok") return { state: "unknown" };
  const labels = [target];
  const hostSeparator = target.indexOf(":");
  if (hostSeparator > 0 && hostSeparator < target.length - 1) {
    labels.push(target.slice(hostSeparator + 1));
  }
  const sessions = new Set<string>();
  const profiles = new Set<string>();
  let matches = 0;
  let hasUnknownSessionId = false;
  for (const label of labels) {
    if (unreadableRowsForTarget(label, registry.unreadable).length) return { state: "unknown" };
    for (const entry of registryEntriesForNativeTarget(label, registry.entries)) {
      matches += 1;
      if (entry.tmuxSession === undefined) hasUnknownSessionId = true;
      else sessions.add(entry.tmuxSession);
      if (entry.tool) profiles.add(entry.tool);
    }
  }
  if (matches === 0) return { state: "unresolved" };
  if (hasUnknownSessionId || sessions.size !== 1) return { state: "unknown" };
  const profile = profiles.size === 1 ? [...profiles][0] : undefined;
  return { state: "found", id: [...sessions][0]!, ...(profile ? { profile } : {}) };
}

function nativeDriveInstruction(text: string): string | undefined {
  // The PTY write appends the one submit CR below. Reject every embedded
  // control/format character (including CR, LF, escape, and Unicode line
  // separators) so an instruction can never add a second line or sequence.
  if (text.length === 0 || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text)) return undefined;
  return text;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const interactiveDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

export type NativeTerminalAttachRuntime = {
  connect(): Promise<NativeTerminalAttachClient>;
  stderr?: { write(line: string): unknown };
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  now(): number;
  delay(ms: number): Promise<void>;
  onResize(listener: () => void): void;
  offResize(listener: () => void): void;
  onTerminate?(listener: () => void): void;
  offTerminate?(listener: () => void): void;
  saveTerminalReset?(sequence: string): void;
  readonly terminalResponder?: boolean;
};

const ATTACH_STATE_POLL_MS = 1_000;
const ATTACH_STATE_POLL_MAX_MS = 16_000;
const ATTACH_ACTIVE_POLL_MS = 100;
const ATTACH_IDLE_POLL_MIN_MS = 100;
const ATTACH_IDLE_POLL_MAX_MS = 500;
const ATTACH_RECONNECT_MIN_MS = 100;
const ATTACH_RECONNECT_MAX_MS = 2_000;

/** Terminal half shared by the attach and the station runtimes. */
function defaultTerminalRuntime(): Omit<NativeTerminalAttachRuntime, "connect"> {
  const signals = { SIGTERM: 15, SIGHUP: 1, SIGINT: 2, SIGQUIT: 3 } as const;
  const handlers = new Map<NodeJS.Signals, () => void>();
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    now: () => Date.now(),
    delay: interactiveDelay,
    onResize: (listener) => process.on("SIGWINCH", listener),
    offResize: (listener) => process.removeListener("SIGWINCH", listener),
    saveTerminalReset: publishAttachReset,
    onTerminate: (listener) => {
      for (const [signal, number] of Object.entries(signals)) {
        const handler = () => { listener(); process.exit(128 + number); };
        handlers.set(signal as NodeJS.Signals, handler);
        process.on(signal, handler);
      }
      process.on("exit", listener);
      // Observe the fatal path without suppressing Node's error/exit behavior.
      process.on("uncaughtExceptionMonitor", listener);
    },
    offTerminate: (listener) => {
      for (const [signal, handler] of handlers) process.removeListener(signal, handler);
      handlers.clear();
      process.removeListener("exit", listener);
      process.removeListener("uncaughtExceptionMonitor", listener);
    },
  };
}

function defaultAttachRuntime(socketPath: string): NativeTerminalAttachRuntime {
  return {
    ...defaultTerminalRuntime(),
    stderr: process.stderr,
    // runAttach owns and closes every reconnecting client. Keeping these
    // long-lived clients in the one-shot op registry would retain each closed
    // connection until the user eventually detaches.
    connect: () => connectExisting(socketPath, false),
  };
}

/**
 * Station runtime: every owner endpoint of this machine, one untracked
 * connection per request of the station (it owns and closes them).
 */
/**
 * S2 product bound per `execH2a` call. It covers both legs of the `restart`
 * path (20 s + 20 s). It is not a criterion: the oracle is the issue.
 */
export const STATION_CLI_TIMEOUT_MS = 60_000;
export const STATION_AGY_CLI_TIMEOUT_MS = MCP_AGY_LAUNCH_BUDGET_MS;

function stationExecTimeoutMs(args: ReadonlyArray<string>): number {
  return classifyCliCommand(["h2a", ...args]) === "agy"
    ? STATION_AGY_CLI_TIMEOUT_MS
    : STATION_CLI_TIMEOUT_MS;
}

/**
 * S2 relaunch effect (plan 09-S2): async `execFile` without a shell, tokens
 * after the binary. The child is detached with a closed standard input and
 * captured outputs: it neither reads nor writes the station terminal, and
 * closing the station never cuts a relaunch in flight. Never throws.
 */
function stationExecH2a(request: StationCliRequest): Promise<StationCliResult> {
  const target = coreSpawnTarget(process.env);
  const timeoutMs = stationExecTimeoutMs(request.args);
  return new Promise((resolve) => {
    let settled = false;
    let killedByTimeout = false;
    let child: ChildProcess | undefined;
    const done = (result: StationCliResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killedByTimeout = true;
      try {
        child?.kill();
      } catch {
        /* already gone: the callback settles below */
      }
      done({ ok: false, code: "timeout", stdout: "", stderr: "" });
    }, timeoutMs);
    // The timer never holds the station open on its own: the child carries
    // the relaunch, and closing the station never cuts a relaunch in flight.
    timer.unref?.();
    try {
      child = execFile(
        target.command,
        [...target.prefixArgs, ...request.args],
        {
          cwd: request.cwd,
          env: { ...process.env, ...(request.env ?? {}) },
          // Absent from the execFile overloads but forwarded to `spawn`
          // at runtime (verified here): own process group for the child.
          detached: true,
        } as ExecFileOptionsWithStringEncoding & { detached: boolean },
        (error, stdout, stderr) => {
          if (!error) {
            done({ ok: true, stdout });
            return;
          }
          if (killedByTimeout) {
            done({ ok: false, code: "timeout", stdout, stderr });
            return;
          }
          const code = (error as NodeJS.ErrnoException | { code?: unknown }).code;
          if (code === "ENOENT") {
            // A missing working directory reports ENOENT too: only a
            // present cwd with an unresolvable binary is `binary-missing`.
            const cwdOk = existsSync(request.cwd);
            done({ ok: false, code: cwdOk ? "binary-missing" : "spawn-error", stdout, stderr });
            return;
          }
          if (typeof code === "number") {
            done({ ok: false, code: "exit-nonzero", exitCode: code, stdout, stderr });
            return;
          }
          done({ ok: false, code: "spawn-error", stdout, stderr });
        },
      );
      // The child never reads the station terminal; closing the station
      // never cuts a relaunch in flight, and unrefing child stdio pipes lets
      // `op.js station` exit cleanly on Ctrl-\ even when a relaunch is in flight.
      try {
        child.stdin?.end();
      } catch {
        /* already closed */
      }
      child.unref();
      (child.stdout as { unref?: () => void } | null)?.unref?.();
      (child.stderr as { unref?: () => void } | null)?.unref?.();
    } catch (error) {
      done({
        ok: false,
        code: "spawn-error",
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

function defaultStationRuntime(pinnedSocket?: string): StationRuntime {
  return {
    ...defaultTerminalRuntime(),
    endpoints: () => (pinnedSocket ? [pinnedSocket] : knownNativeTerminalSocketPaths()),
    connect: (socketPath) => connectExisting(socketPath, false),
    proveAbsent: proveNativeTerminalEndpointAbsentReadOnly,
    execH2a: stationExecH2a,
    copyToClipboard: (text) => copyWithLocalTools(text),
    readPrimarySelection: () => readPrimaryWithLocalTools(),
    openLink: (url) => openLinkTarget(url),
  };
}

export type NativeAttachStatusBarOptions = Omit<
  ReadNativeStatusBarOptions,
  "sessionName" | "linkState" | "nowMs"
> & {
  readonly enabled?: boolean;
  readonly env?: NodeJS.ProcessEnv;
};

export type NativeAttachRightPanelOptions = {
  readonly enabled?: boolean;
  readonly side?: PanelSide;
  readonly width?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly snapshot?: RightPanelSnapshot;
  readonly loadSnapshot?: () => RightPanelSnapshot | Promise<RightPanelSnapshot>;
  readonly snapshotOptions?: Omit<
    BuildLiveRightPanelSnapshotOptions,
    "currentSessionId" | "seenDecisionKeys" | "nowMs"
  >;
  readonly refreshIntervalMs?: number;
};

const STATUS_BAR_MIN_ROWS = 10;
const STATUS_BAR_REFRESH_MIN_MS = 1_000;
const MAX_PENDING_SEQ_LEN = 4_096;
const MAX_PENDING_OSC_LEN = MAX_PENDING_SEQ_LEN + MAX_LINK_LENGTH;
const OSC_START = /^(?:\x1b\]|\x9d)/;
const OSC_END = /[\x07\x18\x1a\x9c\x9d]|\x1b(?:\\|(?=[\s\S]))/g;
const OSC_OR_SPLIT_ESCAPE = /\x1b\]|\x9d|\x1b$/g;

function oscCommand(body: string): { separator: number; hyperlink: boolean; undecided: boolean } {
  const separator = body.indexOf(";");
  // Terminals can ignore C0 controls before the OSC command number.
  // eslint-disable-next-line no-control-regex
  const code = (separator < 0 ? body : body.slice(0, separator)).replace(/[\x00-\x1f]/g, "");
  return { separator, hyperlink: /^0*8$/.test(code), undecided: separator < 0 && /^0*$/.test(code) };
}
// Amber/orange background (#7C2D12) with warm light foreground (#FEF3C7), plus 256-color fallback.
const AMBER_BAR_SGR =
  "\x1b[48;5;166;38;5;231;48;2;124;45;18;38;2;254;243;199m";

interface HeadlessAttrData {
  isAttributeDefault(): boolean;
  isBold(): number | boolean;
  isDim(): number | boolean;
  isItalic(): number | boolean;
  isUnderline(): number | boolean;
  isBlink(): number | boolean;
  isInverse(): number | boolean;
  isInvisible(): number | boolean;
  isStrikethrough(): number | boolean;
  isOverline(): number | boolean;
  isFgRGB(): boolean;
  isFgPalette(): boolean;
  getFgColorMode(): number;
  getFgColor(): number;
  isBgRGB(): boolean;
  isBgPalette(): boolean;
  getBgColorMode(): number;
  getBgColor(): number;
  hasExtendedAttrs(): number | boolean;
  getUnderlineStyle(): number;
  isUnderlineColorDefault(): boolean;
  isUnderlineColorRGB(): boolean;
  isUnderlineColorPalette(): boolean;
  getUnderlineColor(): number;
}

interface HeadlessCellData extends HeadlessAttrData {
  getChars(): string;
  getWidth(): number;
}

interface HeadlessBufferLine {
  getCell(x: number): HeadlessCellData | undefined;
}

interface HeadlessInternalBuffer {
  x: number;
  y: number;
  ybase: number;
  scrollTop: number;
  scrollBottom: number;
}

interface HeadlessTerminal {
  readonly cols: number;
  readonly rows: number;
  readonly buffer: {
    readonly active: {
      readonly type: "normal" | "alternate";
      getLine(y: number): HeadlessBufferLine | undefined;
    };
  };
  readonly _core: {
    readonly _bufferService: {
      readonly buffer: HeadlessInternalBuffer;
      readonly buffers: {
        readonly normal: HeadlessInternalBuffer;
        readonly alt: HeadlessInternalBuffer;
      };
    };
    readonly coreService: {
      readonly isCursorHidden?: boolean;
      readonly modes: { readonly insertMode: boolean };
      readonly decPrivateModes: {
        readonly origin: boolean;
        readonly wraparound?: boolean;
      };
    };
    readonly _inputHandler: {
      readonly _curAttrData: HeadlessAttrData;
      parse(data: string): void;
    };
  };
  resize(cols: number, rows: number): void;
  reset(): void;
  dispose(): void;
}

type HeadlessTerminalConstructor = new (options: {
  cols: number;
  rows: number;
  scrollback: number;
  allowProposedApi: boolean;
}) => HeadlessTerminal;

type StatusBarRightPanelHost = {
  childCols(totalCols: number): number;
  geometry?(totalCols?: number, totalRows?: number): PanelGeometry;
  isPaintActive(): boolean;
  isOpen(): boolean;
  paint(): void;
};

/**
 * Quiet time after session output before the pane links the plain URLs a
 * wrap cut across rows (the right panel breaks the terminal's soft wraps, so
 * the terminal would only see the first row of such a URL).
 */
const LINKIFY_IDLE_MS = 150;

function formatExactColumns(text: string, cols: number): string {
  const glyphs = Array.from(text);
  if (glyphs.length >= cols) return glyphs.slice(0, cols).join("");
  return `${text}${" ".repeat(cols - glyphs.length)}`;
}

/** One bottom bar per displayed session: the station builds its own (S1). */
export function createNativeStatusBar(
  id: string,
  stdout: NodeJS.WriteStream,
  now: () => number,
  option?: boolean | NativeAttachStatusBarOptions,
): StationStatusBar {
  return new NativeStatusBarController(id, stdout, now, option);
}

class NativeStatusBarController {
  readonly #id: string;
  readonly #stdout: NodeJS.WriteStream;
  readonly #now: () => number;
  readonly #opts: NativeAttachStatusBarOptions;
  readonly #optionEnabled: boolean;
  readonly #isTty: boolean;
  #rightPanel: StatusBarRightPanelHost | undefined;
  #onBeforeActivate: (() => void) | undefined;
  #featureEnabled = false;
  #initialized = false;
  #headlessInitialized = false;
  #probeInFlight: Promise<void> | undefined;
  #readSnapshot:
    | ((opts: ReadNativeStatusBarOptions) => Promise<NativeStatusBarSnapshot>)
    | undefined;
  #renderLine:
    | ((snapshot: NativeStatusBarSnapshot, cols: number) => string)
    | undefined;
  #xtermCtor: HeadlessTerminalConstructor | undefined;
  #headless: HeadlessTerminal | undefined;
  /** Pane selection currently highlighted in the session zone. */
  #paintedSelection: SessionSelection | undefined;
  /**
   * OSC 8 hyperlink the session left open at the end of its last output: it
   * is closed after each relayed chunk (panel and status bar paints never
   * become part of it) and reopened before the next one.
   */
  #openHyperlink: string | undefined;
  /** Idle pass that links wrapped plain URLs (station-gated). */
  #linkifyTimer: ReturnType<typeof setTimeout> | undefined;
  #linkifyGate: (() => boolean) | undefined;

  #linkState: NativeStatusBarLinkState = "attached";
  #snapshot: NativeStatusBarSnapshot;
  #lastProbeAt: number | undefined;
  #wasActive = false;
  #activeRows = 0;
  #activeCols = 0;
  #lastRenderedLine = "";
  #needsRepaint = true;
  #panelDirty = false;
  #pendingRegionReapply = false;
  #restored = false;
  #pendingSeq = "";
  #discardingOsc = false;
  #lastGraphicChar = "";
  #observerBanner: string | undefined;
  #sawChildOutputInBatch = false;
  #childCursorPositioned = false;
  #lastChildStartCol = 1;
  #rightPanelMarkerProvider:
    | (() => NativeStatusBarRightPanelMarker | undefined)
    | undefined;
  #selectedDelegatedNamesProvider:
    | (() => readonly string[] | "unknown" | undefined)
    | undefined;

  setRightPanelMarkerProvider(
    provider: (() => NativeStatusBarRightPanelMarker | undefined) | undefined,
  ): void {
    this.#rightPanelMarkerProvider = provider;
  }

  setSelectedDelegatedNamesProvider(
    provider: (() => readonly string[] | "unknown" | undefined) | undefined,
  ): void {
    this.#selectedDelegatedNamesProvider = provider;
  }

  constructor(
    id: string,
    stdout: NodeJS.WriteStream,
    now: () => number,
    option?: boolean | NativeAttachStatusBarOptions,
  ) {
    this.#id = id;
    this.#stdout = stdout;
    this.#now = now;
    this.#opts = typeof option === "object" && option !== null ? option : {};
    this.#optionEnabled = option !== false && this.#opts.enabled !== false;
    this.#isTty = (stdout as { isTTY?: boolean }).isTTY === true;
    this.#snapshot = {
      cli: "unknown",
      sessionName: id,
      linkState: "attached",
      role: "unknown",
      workload: {
        j: { open: 0, attention: 0, degraded: true },
        i: { waiting: 0, degraded: true },
        l: { active: 0, attention: 0, degraded: true },
      },
      delegatedSessions: "unknown",
      gateway: { state: "unknown", clientSessionId: id },
    };
  }

  setRightPanel(panel: StatusBarRightPanelHost | undefined): void {
    this.#rightPanel = panel;
  }

  setOnBeforeActivate(cb: (() => void) | undefined): void {
    this.#onBeforeActivate = cb;
  }

  isActive(): boolean {
    const rows = this.#stdout.rows ?? 0;
    const cols = this.#stdout.columns ?? 0;
    return (
      this.#featureEnabled &&
      this.#isTty &&
      rows >= STATUS_BAR_MIN_ROWS &&
      cols > 0
    );
  }

  #panelGeometry(totalCols: number, totalRows?: number): PanelGeometry {
    if (this.#rightPanel && this.#rightPanel.isPaintActive()) {
      if (typeof this.#rightPanel.geometry === "function") {
        return this.#rightPanel.geometry(totalCols, totalRows);
      }
      const childCols = Math.max(1, this.#rightPanel.childCols(totalCols));
      const reserved = Math.max(0, totalCols - childCols);
      return computePanelGeometry({
        totalCols,
        totalRows,
        panelWidth: reserved,
        side: "right",
        enabled: reserved > 0,
        open: reserved > 0,
        statusBarActive: this.isActive(),
        collapsedStripSupported: reserved > 0,
      });
    }
    return computePanelGeometry({
      totalCols,
      totalRows,
      panelWidth: 0,
      side: "left",
      enabled: false,
      open: false,
      statusBarActive: this.isActive(),
    });
  }

  #outerCol(childCol1Based: number, geom: PanelGeometry): number {
    const maxChild = Math.max(1, geom.childCols);
    return geom.childColOffset + Math.max(1, Math.min(maxChild, childCol1Based));
  }

  #panelActive(): boolean {
    if (!this.#rightPanel || !this.#rightPanel.isPaintActive()) return false;
    const cols = this.#stdout.columns ?? 0;
    if (cols <= 0) return false;
    return this.#panelGeometry(cols, this.#stdout.rows).reservedCols > 0;
  }

  #containmentActive(): boolean {
    return this.isActive() || this.#panelActive();
  }

  #childCols(totalCols: number): number {
    if (!this.#panelActive()) return totalCols;
    return Math.max(1, this.#panelGeometry(totalCols, this.#stdout.rows).childCols);
  }

  childRows(): number | undefined {
    const rows = this.#stdout.rows;
    if (!rows) return undefined;
    return this.isActive() ? rows - 1 : rows;
  }

  onRightPanelGeometryChange(): void {
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    const geom = this.#panelGeometry(totalCols, totalRows || undefined);
    if (geom.childStartCol !== this.#lastChildStartCol) {
      this.#lastChildStartCol = geom.childStartCol;
      this.#childCursorPositioned = false;
    }
    if (totalCols > 0 && totalRows > 0 && this.#containmentActive()) {
      const childCols = this.#childCols(totalCols);
      const childRows = this.isActive() ? totalRows - 1 : totalRows;
      this.#ensureHeadless(childCols, childRows);
    }
    // The session redraws at its new size: a highlight is forgotten.
    this.#paintedSelection = undefined;
    if (this.isActive()) {
      this.paint(true);
    }
  }

  restoreChildStateSequence(): string {
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    if (totalCols <= 0 || totalRows <= 0) return "";
    const geom = this.#panelGeometry(totalCols, totalRows);
    const childCols = Math.max(1, geom.childCols);
    const childRows = this.isActive() ? totalRows - 1 : totalRows;
    return this.#restoreStateFromHeadless(childCols, childRows, geom);
  }

  #ensureHeadless(cols: number, childRows: number): HeadlessTerminal | undefined {
    if (!this.#xtermCtor) return undefined;
    if (!this.#headless) {
      this.#headless = new this.#xtermCtor({
        cols,
        rows: childRows,
        scrollback: 0,
        allowProposedApi: true,
      });
    } else if (
      this.#headless.cols !== cols ||
      this.#headless.rows !== childRows
    ) {
      this.#headless.resize(cols, childRows);
    }
    return this.#headless;
  }

  async #ensureHeadlessCtor(): Promise<void> {
    if (this.#headlessInitialized) return;
    this.#headlessInitialized = true;
    const xtermMod = await import("@xterm/headless");
    const xterm = (xtermMod.default ?? xtermMod) as unknown as {
      Terminal: HeadlessTerminalConstructor;
    };
    this.#xtermCtor = xterm.Terminal;
  }

  async probe(
    force = false,
    linkState?: NativeStatusBarLinkState,
  ): Promise<void> {
    const linkChanged =
      linkState !== undefined && linkState !== this.#linkState;
    if (linkState !== undefined) {
      this.#linkState = linkState;
      this.#snapshot = { ...this.#snapshot, linkState };
    }
    if (!this.#optionEnabled || !this.#isTty) {
      if (this.#rightPanel !== undefined) {
        await this.#ensureHeadlessCtor();
        const totalCols = this.#stdout.columns ?? 0;
        const totalRows = this.#stdout.rows ?? 0;
        if (totalCols > 0 && totalRows > 0 && this.#panelActive()) {
          this.#ensureHeadless(this.#childCols(totalCols), totalRows);
        }
      }
      return;
    }
    if (!this.#initialized) {
      this.#initialized = true;
      const [{ isStatusBarEnabled }, statusProjection] = await Promise.all([
        import("../config.js"),
        import("../status-projection.js"),
        this.#ensureHeadlessCtor(),
      ]);
      this.#readSnapshot = statusProjection.readNativeStatusBarSnapshot;
      this.#renderLine = statusProjection.renderNativeStatusBarLine;
      this.#featureEnabled = isStatusBarEnabled(this.#opts.env ?? process.env);
    }
    if (!this.#featureEnabled || !this.#readSnapshot) {
      if (this.#rightPanel !== undefined) {
        const totalCols = this.#stdout.columns ?? 0;
        const totalRows = this.#stdout.rows ?? 0;
        if (totalCols > 0 && totalRows > 0 && this.#panelActive()) {
          this.#ensureHeadless(this.#childCols(totalCols), totalRows);
        }
      }
      return;
    }
    if (!this.isActive()) {
      this.paint(linkChanged);
      return;
    }
    const nowMs = this.#now();
    const due =
      force ||
      this.#lastProbeAt === undefined ||
      nowMs - this.#lastProbeAt >= STATUS_BAR_REFRESH_MIN_MS;
    if (due) {
      this.#lastProbeAt = nowMs;
      const runRead = async (): Promise<void> => {
        try {
          this.#snapshot = await this.#readSnapshot!({
            ...this.#opts,
            sessionName: this.#id,
            linkState: this.#linkState,
            nowMs,
          });
        } catch {
          this.#snapshot = { ...this.#snapshot, linkState: this.#linkState };
        }
      };
      if (force) {
        await runRead();
      } else if (!this.#probeInFlight) {
        this.#probeInFlight = runRead().finally(() => {
          this.#probeInFlight = undefined;
          this.paint(false);
        });
        await this.#probeInFlight;
        return;
      }
    }
    if (linkChanged || due) {
      this.paint(linkChanged);
    }
  }

  onResize(): void {
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    const geom = this.#panelGeometry(totalCols, totalRows || undefined);
    if (geom.childStartCol !== this.#lastChildStartCol) {
      this.#lastChildStartCol = geom.childStartCol;
      this.#childCursorPositioned = false;
    }
    if (totalCols > 0 && totalRows > 0 && this.#containmentActive()) {
      this.#ensureHeadless(
        this.#childCols(totalCols),
        this.isActive() ? totalRows - 1 : totalRows,
      );
    }
    // The session redraws at its new size: a highlight is forgotten.
    this.#paintedSelection = undefined;
    this.paint(true);
  }

  flushAfterOutputBatch(): void {
    const hadChildOutput = this.#sawChildOutputInBatch;
    this.#sawChildOutputInBatch = false;
    if (hadChildOutput) this.#scheduleLinkify();
    if (this.#pendingSeq.length > 0) return;
    if (
      this.isActive() &&
      (this.#needsRepaint || (this.#observerBanner !== undefined && hadChildOutput))
    ) {
      this.paint(this.#observerBanner !== undefined && hadChildOutput);
    }
    if (this.#panelDirty && this.#panelActive()) {
      this.#panelDirty = false;
      this.#rightPanel!.paint();
    }
  }

  setObserverBanner(banner: string | undefined, repaint = true): boolean {
    const changed = this.#observerBanner !== banner;
    this.#observerBanner = banner;
    if (!this.isActive()) return false;
    if (repaint && (changed || banner !== undefined)) {
      this.#needsRepaint = true;
      this.paint(true);
    }
    return true;
  }

  flushPendingSequence(): string {
    if (this.#pendingSeq.length === 0 || this.#discardingOsc) return "";
    const splitEscape = this.#pendingSeq.endsWith("\x1b");
    const pending = splitEscape ? this.#pendingSeq.slice(0, -1) : this.#pendingSeq;
    this.#pendingSeq = splitEscape ? "\x1b" : "";
    const oscStart = OSC_START.exec(pending);
    if (oscStart) {
      const { hyperlink, undecided } = oscCommand(pending.slice(oscStart[0].length));
      if (!hyperlink && !undecided) return pending;
      this.#discardingOsc = true;
      return "";
    }
    return pending;
  }

  resumeAfterReset(): void {
    this.#restored = false;
    this.#pendingSeq = "";
    this.#lastRenderedLine = "";
    this.#needsRepaint = true;
    this.#panelDirty = this.#panelActive();
    this.#pendingRegionReapply = false;
    this.#lastGraphicChar = "";
    this.#childCursorPositioned = false;
    this.#headless?.reset();
    this.paint(true);
    if (this.#panelActive()) {
      this.#panelDirty = false;
      this.#rightPanel!.paint();
    }
  }

  dispose(): void {
    if (this.#linkifyTimer !== undefined) clearTimeout(this.#linkifyTimer);
    this.#linkifyTimer = undefined;
    this.#linkifyGate = undefined;
    this.#headless?.dispose();
    this.#headless = undefined;
  }

  peekRestoreSequence(): string {
    if (!this.#wasActive || this.#restored) return "";
    const rows = this.#activeRows || (this.#stdout.rows ?? 24);
    const cols = this.#activeCols || (this.#stdout.columns ?? 80);
    const headless = this.#headless;
    const inAltScreen =
      headless !== undefined && headless.buffer.active.type === "alternate";
    if (inAltScreen && headless) {
      const normalBuf = headless._core._bufferService.buffers.normal;
      const mainRow = Math.min(rows, Math.max(1, normalBuf.y + 1));
      const mainCol = Math.min(cols, Math.max(1, normalBuf.x + 1));
      return `\x1b[?6l\x1b[r\x1b[${rows};1H\x1b[2K\x1b[?1049l\x1b[?1047l\x1b[?47l\x1b[?6l\x1b[r\x1b[${rows};1H\x1b[2K\x1b[${mainRow};${mainCol}H\x1b[0m`;
    }
    const activeBuf = headless?._core._bufferService.buffer;
    const row = Math.min(rows, Math.max(1, (activeBuf?.y ?? 0) + 1));
    const col = Math.min(cols, Math.max(1, (activeBuf?.x ?? 0) + 1));
    return `\x1b[?6l\x1b[r\x1b[${rows};1H\x1b[2K\x1b[${row};${col}H\x1b[0m`;
  }

  restoreSequence(): string {
    const seq = this.peekRestoreSequence();
    if (!seq) return "";
    this.#restored = true;
    this.#pendingRegionReapply = false;
    return seq;
  }

  #restoreStateFromHeadless(
    cols: number,
    childRows: number,
    geom?: PanelGeometry,
  ): string {
    const headless = this.#headless;
    const totalCols = this.#stdout.columns ?? cols;
    const g = geom ?? this.#panelGeometry(totalCols, this.#stdout.rows);
    this.#childCursorPositioned = true;
    const childStartCol = g.childStartCol || 1;
    if (!headless) return `\x1b[1;${childStartCol}H\x1b[0m`;
    const hasHorizontalMargin = g.reservedCols > 0;
    const core = headless._core;
    const buf = core._bufferService.buffer;
    const originMode = core.coreService.decPrivateModes.origin === true;
    const insertMode = core.coreService.modes.insertMode === true;
    const activeSgr = sgrSequenceFromAttr(core._inputHandler._curAttrData);
    const top = Math.min(childRows - 1, Math.max(1, buf.scrollTop + 1));
    const row = Math.min(childRows, Math.max(1, buf.y + 1));
    const col = Math.min(cols, Math.max(1, buf.x + 1));
    const outerCol = this.#outerCol(col, g);
    const targetRow = originMode ? Math.max(1, row - top + 1) : row;
    const originPrefix = originMode ? "\x1b[?6h" : "";
    const insertSuffix = insertMode ? "\x1b[4h" : "";

    if (!hasHorizontalMargin && buf.x >= cols && !insertMode) {
      const line = headless.buffer.active.getLine(buf.ybase + buf.y);
      if (line) {
        let startCol = cols;
        let cell = line.getCell(cols - 1);
        if (cell && cell.getWidth() === 0 && cols >= 2) {
          startCol = cols - 1;
          cell = line.getCell(cols - 2);
        }
        if (cell) {
          const chars = cell.getChars();
          const glyph = chars.length > 0 ? chars : " ";
          const cellSgr = sgrSequenceFromAttr(cell);
          return `${originPrefix}\x1b[${targetRow};${startCol}H\x1b[0m${cellSgr}${glyph}\x1b[0m${activeSgr}${insertSuffix}`;
        }
      }
    }
    return `${originPrefix}\x1b[${targetRow};${outerCol}H\x1b[0m${activeSgr}${insertSuffix}`;
  }

  #reapplyScrollRegionAndState(cols: number, childRows: number, geom?: PanelGeometry): string {
    if (!this.isActive()) return "";
    const buf = this.#headless?._core._bufferService.buffer;
    const top = Math.min(childRows - 1, Math.max(1, (buf?.scrollTop ?? 0) + 1));
    const bottom = Math.min(
      childRows,
      Math.max(top + 1, (buf?.scrollBottom ?? childRows - 1) + 1),
    );
    return `\x1b[?6l\x1b[${top};${bottom}r${this.#restoreStateFromHeadless(cols, childRows, geom)}`;
  }

  #flushPendingRegionReapply(cols: number, childRows: number, geom?: PanelGeometry): string {
    if (!this.#pendingRegionReapply) return "";
    this.#pendingRegionReapply = false;
    return this.#reapplyScrollRegionAndState(cols, childRows, geom);
  }

  paint(force = false): void {
    if (this.#restored) return;
    if (this.#pendingSeq.length > 0) {
      this.#needsRepaint = true;
      return;
    }
    if (!this.isActive()) {
      this.#pendingRegionReapply = false;
      if (this.#wasActive && this.#activeRows >= STATUS_BAR_MIN_ROWS) {
        const currentRows = this.#stdout.rows ?? 1;
        const currentCols = this.#stdout.columns ?? 1;
        const geom = this.#panelGeometry(currentCols, currentRows);
        const buf = this.#headless?._core._bufferService.buffer;
        const activeSgr = this.#headless
          ? sgrSequenceFromAttr(this.#headless._core._inputHandler._curAttrData)
          : "";
        const targetRow = Math.min(
          Math.max(1, currentRows),
          Math.max(1, (buf?.y ?? 0) + 1),
        );
        const targetCol = Math.min(
          Math.max(1, currentCols),
          this.#outerCol(Math.max(1, (buf?.x ?? 0) + 1), geom),
        );
        // Only clear the previous status row if the terminal did not shrink past it;
        // otherwise \x1b[activeRows;1H\x1b[2K clamps to the new bottom row and erases the child's last line.
        const clearOldBar =
          this.#activeRows <= currentRows
            ? `\x1b[${this.#activeRows};1H\x1b[2K`
            : "";
        this.#stdout.write(
          `\x1b[?6l\x1b[r${clearOldBar}\x1b[${targetRow};${targetCol}H\x1b[0m${activeSgr}`,
        );
        this.#wasActive = false;
        this.#lastRenderedLine = "";
        this.#needsRepaint = true;
      }
      return;
    }

    const rows = this.#stdout.rows!;
    const cols = this.#stdout.columns!;
    const geom = this.#panelGeometry(cols, rows);
    const childCols = Math.max(1, geom.childCols);
    const childRows = rows - 1;
    const headless = this.#ensureHeadless(childCols, childRows);
    const rowsChanged = !this.#wasActive || rows !== this.#activeRows;
    const geometryChanged = rowsChanged || cols !== this.#activeCols;
    let clearPreviousRow = "";
    if (geometryChanged) {
      if (
        this.#wasActive &&
        this.#activeRows !== rows &&
        this.#activeRows > 0 &&
        this.#activeRows < rows
      ) {
        clearPreviousRow = `\x1b[${this.#activeRows};1H\x1b[2K`;
      }
      this.#wasActive = true;
      this.#activeRows = rows;
      this.#activeCols = cols;
      this.#needsRepaint = true;
    }

    if (!this.#renderLine && this.#observerBanner === undefined) return;
    const panelMarker = this.#rightPanelMarkerProvider?.();
    const selectedDelegatedNames = this.#selectedDelegatedNamesProvider?.();
    const renderSnapshot: NativeStatusBarSnapshot =
      panelMarker !== undefined || selectedDelegatedNames !== undefined
        ? {
            ...this.#snapshot,
            ...(panelMarker !== undefined ? { rightPanelMarker: panelMarker } : {}),
            ...(selectedDelegatedNames !== undefined
              ? { selectedDelegatedNames }
              : {}),
          }
        : this.#snapshot;
    const line =
      this.#observerBanner !== undefined
        ? formatExactColumns(this.#observerBanner, cols)
        : this.#renderLine!(renderSnapshot, cols);
    if (
      !force &&
      !this.#needsRepaint &&
      !geometryChanged &&
      line === this.#lastRenderedLine
    ) {
      return;
    }

    this.#lastRenderedLine = line;
    this.#needsRepaint = false;
    this.#pendingRegionReapply = false;
    const buf = headless?._core._bufferService.buffer;
    const top = Math.min(childRows - 1, Math.max(1, (buf?.scrollTop ?? 0) + 1));
    const bottom = Math.min(
      childRows,
      Math.max(top + 1, (buf?.scrollBottom ?? childRows - 1) + 1),
    );
    const restoreSeq = this.#restoreStateFromHeadless(childCols, childRows, geom);
    const insertOff = this.#panelActive() ? "\x1b[4l" : "";
    // Publish the status-bar restore receipt BEFORE activating DECSTBM on stdout.
    this.#onBeforeActivate?.();
    this.#stdout.write(
      `${clearPreviousRow}\x1b[?6l${insertOff}\x1b[${top};${bottom}r\x1b[${rows};1H${AMBER_BAR_SGR}${line}\x1b[0m${restoreSeq}`,
    );
  }

  /** Session output; a pane selection highlight goes before it is relayed. */
  transformChildOutput(data: string): string {
    // Live output moves cells: the highlight is removed first.
    const prefix = this.#paintedSelection ? this.setSessionSelection(undefined) : "";
    // A hyperlink left open by the previous chunk was closed after it: the
    // session's text continues inside the same link.
    const reopen = this.#openHyperlink ?? "";
    const body = this.#relayChildOutput(data);
    if (!this.#containmentActive()) this.#openHyperlink = undefined;
    const close = this.#openHyperlink !== undefined ? OSC8_CLOSE : "";
    return prefix + (body.length > 0 || close ? reopen : "") + body + close;
  }

  /**
   * Link under a cell of the session zone (0-based), from the mirror of the
   * live screen: its OSC 8 hyperlink, else a plain URL of its logical line
   * (wrapped rows joined). Raw: the opener validates it.
   */
  linkAt(point: SessionPoint, guard?: HistoryLinkGuard): string | undefined {
    const term = this.#selectionTerminal();
    const area = this.#sessionArea();
    if (!term || !area) return undefined;
    if (point.row < 0 || point.row >= Math.min(area.rows, term.rows)) return undefined;
    const buf = term.buffer.active;
    if (point.col < 0 || point.col >= term.cols) return undefined;
    const row = buf.baseY + point.row;
    const line = buf.getLine(row);
    const cell = line?.getCell(point.col);
    const explicit = linkLookupOf(term)?.(cellUrlId(cell));
    if (explicit) return explicit.uri;
    const url = plainUrlAt(buf, row, point.col, term.cols);
    if (url === undefined || !guard || !line) return url;

    let end = row;
    while (buf.getLine(end + 1)?.isWrapped) end += 1;
    const endColumn = guard.uncertainEndColumn(end - buf.baseY);
    if (endColumn === undefined || (row === end && point.col >= endColumn)) return url;
    let start = row;
    while (buf.getLine(start)?.isWrapped) start -= 1;
    let text = "";
    let clicked = 0;
    const col = cell?.getWidth() === 0 ? point.col - 1 : point.col;
    for (let y = start; y <= end; y += 1) {
      const part = buf.getLine(y);
      if (y === row) clicked = text.length + line.translateToString(false, 0, col).length;
      text += part?.translateToString(false, 0, y === end ? endColumn : term.cols) ?? "";
    }
    // A probe character detects a URL that could extend past the edge, even
    // when the last visible character was trimmed as trailing punctuation.
    if (findUrls(text + "x").some((match) => match.start <= clicked && match.end > text.length)) {
      guard.onCut();
      return undefined;
    }
    return url;
  }

  /**
   * The station allows the idle linking pass only while it shows this live
   * session undisturbed (no history, card, selection, switch).
   */
  setLinkifyGate(gate: (() => boolean) | undefined): void {
    this.#linkifyGate = gate;
    if (!gate && this.#linkifyTimer !== undefined) {
      clearTimeout(this.#linkifyTimer);
      this.#linkifyTimer = undefined;
    }
  }

  #scheduleLinkify(): void {
    if (!this.#linkifyGate) return;
    if (this.#linkifyTimer !== undefined) clearTimeout(this.#linkifyTimer);
    const timer = setTimeout(() => {
      this.#linkifyTimer = undefined;
      const frame = this.linkifyWrappedUrls();
      if (frame) this.#stdout.write(frame);
    }, LINKIFY_IDLE_MS);
    timer.unref?.();
    this.#linkifyTimer = timer;
  }

  /**
   * Repaint, as OSC 8 links, the plain URLs of the normal screen that a wrap
   * cut across rows of the session zone. With a panel beside the session the
   * terminal sees each row as a separate line: without this, its own
   * Ctrl+click would open only the first row of the URL. Returns what to
   * write ("" when there is nothing to link or the station disallows it).
   */
  linkifyWrappedUrls(): string {
    if (!this.#linkifyGate?.()) return "";
    const term = this.#selectionTerminal();
    const area = this.#sessionArea();
    const headless = this.#headless;
    if (!term || !area || !headless) return "";
    // A full-screen application keeps its own screen untouched.
    if (headless.buffer.active.type !== "normal") return "";
    const totalCols = this.#stdout.columns ?? 0;
    const geom = this.#panelGeometry(totalCols, this.#stdout.rows);
    const horizontalMargin = geom.childColOffset > 0 || (geom.reservedCols > 0 && geom.childEndCol < totalCols);
    if (!horizontalMargin) return "";
    const buf = term.buffer.active;
    const rows = Math.min(area.rows, term.rows);
    const spans = wrappedUrlSpans(buf, buf.baseY, buf.baseY + rows - 1, term.cols).map((span) => ({
      ...span,
      row: span.row - buf.baseY,
    }));
    if (spans.length === 0) return "";
    const frame = renderSessionRows(term, area, {
      fromRow: Math.min(...spans.map((span) => span.row)),
      toRow: Math.max(...spans.map((span) => span.row)),
      linkSpans: spans,
      ...(this.#paintedSelection ? { selection: this.#paintedSelection } : {}),
    });
    return `\x1b[?2026h${frame}${this.#liveCursorSequence(area)}\x1b[?2026l`;
  }

  /**
   * Paint `selection` (or none) over the live screen: only the rows of the
   * previous and the new selection are repainted, from the mirror of the
   * session screen. Returns what to write.
   */
  setSessionSelection(selection: SessionSelection | undefined): string {
    const term = this.#selectionTerminal();
    const area = this.#sessionArea();
    const previous = this.#paintedSelection;
    this.#paintedSelection = selection;
    if (!term || !area || (!previous && !selection)) return "";
    const rows = [previous, selection].flatMap((sel) => (sel ? [sel.anchor.row, sel.head.row] : []));
    const frame = renderSessionRows(term, area, {
      ...(selection ? { selection } : {}),
      fromRow: Math.min(...rows),
      toRow: Math.max(...rows),
    });
    return `\x1b[?2026h${frame}${this.#liveCursorSequence(area)}\x1b[?2026l`;
  }

  /** Exact text under `selection` on the live screen. */
  selectionText(selection: SessionSelection): string {
    const term = this.#selectionTerminal();
    return term ? selectionText(term, selection) : "";
  }

  #selectionTerminal(): SelectionTerminal | undefined {
    if (!this.#containmentActive() || this.#pendingSeq.length > 0) return undefined;
    return this.#headless as unknown as SelectionTerminal | undefined;
  }

  #sessionArea(): SessionArea | undefined {
    const totalCols = this.#stdout.columns ?? 0;
    const totalRows = this.#stdout.rows ?? 0;
    if (totalCols <= 0 || totalRows <= 0) return undefined;
    const geom = this.#panelGeometry(totalCols, totalRows);
    const cols = this.#childCols(totalCols);
    const rows = this.isActive() ? totalRows - 1 : totalRows;
    if (cols <= 0 || rows <= 0) return undefined;
    return { startRow: 1, startCol: this.#panelActive() ? geom.childStartCol || 1 : 1, cols, rows };
  }

  /** Cursor, attributes, region and modes of the live screen, from the mirror. */
  #liveCursorSequence(area: SessionArea): string {
    const totalCols = this.#stdout.columns ?? area.cols;
    const geom = this.#panelGeometry(totalCols, this.#stdout.rows);
    return this.isActive()
      ? this.#reapplyScrollRegionAndState(area.cols, area.rows, geom)
      : this.#restoreStateFromHeadless(area.cols, area.rows, geom);
  }

  /** Keep a canonical OSC 8 sequence to reopen across output chunks. */
  #relayHyperlink(paramsAndUri: string): string {
    const sep = paramsAndUri.indexOf(";");
    const id = sep >= 0 ? /(?:^|:)id=([A-Za-z0-9._+-]{1,64})(?=:|$)/.exec(paramsAndUri.slice(0, sep))?.[1] : undefined;
    const uri = sep >= 0 ? paramsAndUri.slice(sep + 1) : "";
    const open = osc8Open({ uri }, id);
    this.#openHyperlink = open || undefined;
    return open || OSC8_CLOSE;
  }

  #relayOsc(input: string, start: number, uncontained = false): { next: number; sequence: string } {
    const bodyStart = start + (input[start] === "\x9d" ? 1 : 2);
    OSC_END.lastIndex = bodyStart;
    const end = OSC_END.exec(input);
    const body = input.slice(bodyStart, end?.index);
    const { separator, hyperlink, undecided } = oscCommand(body);
    if (!end) {
      const protect = hyperlink || undecided;
      const maxPending = protect ? MAX_PENDING_OSC_LEN : MAX_PENDING_SEQ_LEN;
      if (!protect && (uncontained || input.length - start > maxPending)) {
        const splitEscape = input.endsWith("\x1b");
        if (splitEscape) this.#pendingSeq = "\x1b";
        return { next: input.length, sequence: input.slice(start, splitEscape ? -1 : undefined) };
      }
      if (input.length - start <= maxPending) {
        this.#pendingSeq = input.slice(start);
        return { next: input.length, sequence: "" };
      }
      // Discard an unfinished hyperlink across chunks once it exceeds the cap.
      this.#discardingOsc = true;
      if (input.endsWith("\x1b")) this.#pendingSeq = "\x1b";
      return { next: input.length, sequence: this.#relayHyperlink("") };
    }
    const startsSequence = end[0] === "\x1b" || end[0] === "\x9d";
    const cancelled = end[0] === "\x18" || end[0] === "\x1a";
    const next = end.index + (startsSequence ? 0 : end[0].length);
    const sequence = hyperlink
      ? this.#relayHyperlink(!startsSequence && !cancelled && separator >= 0 ? body.slice(separator + 1) : "")
      : input.slice(start, next);
    return { next, sequence };
  }

  #relayWithoutContainment(input: string): string {
    let out = "";
    let i = 0;
    while (i < input.length) {
      OSC_OR_SPLIT_ESCAPE.lastIndex = i;
      const match = OSC_OR_SPLIT_ESCAPE.exec(input);
      if (!match) return out + input.slice(i);
      out += input.slice(i, match.index);
      if (match[0] === "\x1b") {
        this.#pendingSeq = match[0];
        break;
      }
      const { next, sequence } = this.#relayOsc(input, match.index, true);
      out += sequence;
      i = next;
    }
    return out;
  }

  #relayChildOutput(data: string): string {
    if (data.length > 0) this.#sawChildOutputInBatch = true;
    if (data.length === 0) return data;
    let input = this.#pendingSeq + data;
    this.#pendingSeq = "";
    if (this.#discardingOsc) {
      OSC_END.lastIndex = 0;
      const end = OSC_END.exec(input);
      if (!end) {
        if (input.endsWith("\x1b")) this.#pendingSeq = "\x1b";
        return "";
      }
      this.#discardingOsc = false;
      input = input.slice(end.index + (end[0] === "\x1b" || end[0] === "\x9d" ? 0 : end[0].length));
    }
    if (!this.#containmentActive()) return this.#relayWithoutContainment(input);
    const rows = this.#stdout.rows!;
    const totalCols = this.#stdout.columns!;
    const geom = this.#panelGeometry(totalCols, rows);
    const childCols = Math.max(1, geom.childCols);
    const childRows = this.isActive() ? rows - 1 : rows;
    const childStartCol = geom.childStartCol || 1;
    const childEndCol = geom.childEndCol || totalCols;
    const hasLeftMargin = geom.childColOffset > 0;
    const hasRightMargin = geom.reservedCols > 0 && geom.childEndCol < totalCols;
    const hasHorizontalMargin = hasLeftMargin || hasRightMargin;
    const outerCol = (childCol1Based: number): number =>
      this.#outerCol(childCol1Based, geom);
    const cr = hasLeftMargin ? `\x1b[${childStartCol}G` : "\r";
    const crlf = hasLeftMargin ? `\n\x1b[${childStartCol}G` : "\r\n";
    const headless = this.#ensureHeadless(childCols, childRows);
    if (!headless) return this.#relayWithoutContainment(input);
    const ih = headless._core._inputHandler;
    let out = "";
    if (hasLeftMargin && !this.#childCursorPositioned) {
      out += this.#restoreStateFromHeadless(childCols, childRows, geom);
    }
    let i = 0;
    while (i < input.length) {
      const ch = input[i]!;
      if (ch === "\x9d" || (ch === "\x1b" && input[i + 1] === "]")) {
        const { next, sequence } = this.#relayOsc(input, i);
        if (sequence) ih.parse(sequence);
        out += sequence;
        i = next;
        continue;
      }
      if (ch === "\x1b") {
        if (i + 1 >= input.length) {
          this.#pendingSeq = input.slice(i);
          break;
        }
        const next = input[i + 1]!;
        if (next === "\x1b" || next === "\x9d") {
          ih.parse(ch);
          out += ch;
          i += 1;
          continue;
        }
        if (next === "[") {
          let j = i + 2;
          while (
            j < input.length &&
            input.charCodeAt(j) >= 0x30 &&
            input.charCodeAt(j) <= 0x3f
          ) {
            j += 1;
          }
          const params = input.slice(i + 2, j);
          const intStart = j;
          while (
            j < input.length &&
            input.charCodeAt(j) >= 0x20 &&
            input.charCodeAt(j) <= 0x2f
          ) {
            j += 1;
          }
          const intermediates = input.slice(intStart, j);
          if (j >= input.length) {
            if (input.length - i <= MAX_PENDING_SEQ_LEN) {
              this.#pendingSeq = input.slice(i);
              break;
            }
            ih.parse(input.slice(i));
            out += input.slice(i);
            break;
          }
          if (
            input.charCodeAt(j) >= 0x40 &&
            input.charCodeAt(j) <= 0x7e
          ) {
            const final = input[j]!;
            const rawSeq = input.slice(i, j + 1);
            out += this.#processCsi(
              headless,
              params,
              intermediates,
              final,
              rawSeq,
              childRows,
              childCols,
              geom,
            );
            i = j + 1;
            continue;
          }
          ih.parse("\x1b[");
          out += "\x1b[";
          i += 2;
          continue;
        } else if (
          next === "P" ||
          next === "X" ||
          next === "^" ||
          next === "_"
        ) {
          let j = i + 2;
          let closed = false;
          let interrupted = false;
          while (j < input.length) {
            const c = input[j]!;
            if (c === "\x9c") {
              j += 1;
              closed = true;
              break;
            }
            if (c === "\x18" || c === "\x1a" || c === "\x9d") {
              interrupted = true;
              break;
            }
            if (c === "\x1b") {
              if (j + 1 >= input.length) {
                break;
              }
              if (input[j + 1] === "\\") {
                j += 2;
                closed = true;
                break;
              }
              interrupted = true;
              break;
            }
            j += 1;
          }
          if (!closed && !interrupted && input.length - i <= MAX_PENDING_SEQ_LEN) {
            this.#pendingSeq = input.slice(i);
            break;
          }
          const sequence = input.slice(i, j);
          ih.parse(sequence);
          out += sequence;
          i = j;
          continue;
        } else if (next.charCodeAt(0) >= 0x20 && next.charCodeAt(0) <= 0x2f) {
          let j = i + 2;
          while (
            j < input.length &&
            input.charCodeAt(j) >= 0x20 &&
            input.charCodeAt(j) <= 0x2f
          ) {
            j += 1;
          }
          if (j >= input.length) {
            if (input.length - i <= MAX_PENDING_SEQ_LEN) {
              this.#pendingSeq = input.slice(i);
              break;
            }
            ih.parse(input.slice(i));
            out += input.slice(i);
            break;
          }
          const end = input[j] === "\x1b" || input[j] === "\x9d" ? j : j + 1;
          const rawSeq = input.slice(i, end);
          ih.parse(rawSeq);
          if (hasHorizontalMargin && rawSeq === "\x1b#8") {
            this.#panelDirty = true;
          }
          out += rawSeq;
          i = end;
          continue;
        } else {
          const rawSeq = input.slice(i, i + 2);
          out += this.#processEsc(
            headless,
            next,
            rawSeq,
            childRows,
            childCols,
            geom,
          );
          i += 2;
          continue;
        }
      }

      const codeUnit = input.charCodeAt(i);
      if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && i + 1 >= input.length) {
        this.#pendingSeq = input.slice(i);
        break;
      }
      const cp = input.codePointAt(i)!;
      const step = cp > 0xffff ? 2 : 1;
      const glyph = input.slice(i, i + step);
      if (cp !== 0x0d) {
        out += this.#flushPendingRegionReapply(childCols, childRows, geom);
      }
      const buf = headless._core._bufferService.buffer;
      const prevY = buf.y;
      const prevX = buf.x;
      const prevScrollTop = buf.scrollTop;
      const prevScrollBottom = buf.scrollBottom;
      const prevInsert = headless._core.coreService.modes.insertMode === true;
      ih.parse(glyph);

      if (this.isActive() && prevY === childRows - 1 && prevScrollBottom < childRows - 1) {
        if (cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x84) {
          out +=
            prevX >= childCols
              ? this.#restoreStateFromHeadless(childCols, childRows, geom)
              : "";
          i += step;
          continue;
        }
        if (cp === 0x85) {
          out += cr;
          i += step;
          continue;
        }
        if (
          cp >= 0x20 &&
          !(cp >= 0x7f && cp <= 0x9f) &&
          prevX >= childCols &&
          buf.x <= prevX
        ) {
          this.#lastGraphicChar = glyph;
          out += `${cr}${glyph}`;
          if (hasHorizontalMargin && buf.x >= childCols) {
            out += `\x1b[${childEndCol}G`;
          }
          i += step;
          continue;
        }
      }

      if (!hasHorizontalMargin) {
        out += glyph;
        i += step;
        continue;
      }

      // Column-containment path (PANEL:182, ARCH.md §3 L4; outer terminal ignores ?69/DECSLRM).
      if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
        if (cp === 0x0d) {
          out += cr;
        } else if (cp === 0x09) {
          out += `\x1b[${outerCol(buf.x + 1)}G`;
        } else if (cp === 0x08 && (prevX >= childCols || (hasLeftMargin && prevX === 0))) {
          out += `\x1b[${outerCol(buf.x + 1)}G`;
        } else if (cp === 0x0a || cp === 0x0b || cp === 0x0c || cp === 0x84) {
          if (prevY === prevScrollBottom) this.#panelDirty = true;
          out += glyph;
          if (prevX >= childCols) {
            out += `\x1b[${outerCol(buf.x + 1)}G`;
          }
        } else if (cp === 0x85) {
          if (prevY === prevScrollBottom) this.#panelDirty = true;
          out += hasLeftMargin ? crlf : glyph;
        } else if (cp === 0x8d) {
          if (prevY === prevScrollTop) this.#panelDirty = true;
          out += glyph;
          if (prevX >= childCols) {
            out += `\x1b[${outerCol(buf.x + 1)}G`;
          }
        } else {
          out += glyph;
        }
        i += step;
        continue;
      }

      this.#lastGraphicChar = glyph;
      if (prevInsert && hasRightMargin) this.#panelDirty = true;

      if (prevX === childCols - 1 && buf.y === prevY && buf.x === prevX) {
        // Wide glyph at right boundary with autowrap disabled: clear boundary cell without writing glyph.
        out += `\x1b[${childEndCol}G\x1b[1X`;
      } else if (prevX >= childCols - 1 && (buf.y !== prevY || buf.x < prevX)) {
        // Autowrap occurred at childCols (either pending-wrap or wide glyph straddling boundary).
        if (prevX === childCols - 1) {
          out += `\x1b[${childEndCol}G\x1b[1X`;
        }
        if (prevY === prevScrollBottom) {
          this.#panelDirty = true;
          out += `${crlf}${glyph}`;
        } else if (prevY === childRows - 1 && prevScrollBottom < childRows - 1) {
          out += `${cr}${glyph}`;
        } else {
          out += `${crlf}${glyph}`;
        }
        if (buf.x >= childCols) {
          out += `\x1b[${childEndCol}G`;
        }
      } else if (prevX >= childCols && buf.y === prevY && buf.x >= childCols) {
        // Autowrap disabled at right boundary: overwrite last child cell and clamp cursor inside child area.
        out += `\x1b[${childEndCol}G${glyph}\x1b[${childEndCol}G`;
      } else {
        out += glyph;
        if (buf.x >= childCols) {
          out += `\x1b[${childEndCol}G`;
        }
      }
      i += step;
    }
    return out;
  }

  #processEsc(
    headless: HeadlessTerminal,
    next: string,
    rawSeq: string,
    childRows: number,
    cols: number,
    geom: PanelGeometry,
  ): string {
    const hasLeftMargin = geom.childColOffset > 0;
    const hasRightMargin = geom.reservedCols > 0 && geom.childEndCol < geom.totalCols;
    const hasHorizontalMargin = hasLeftMargin || hasRightMargin;
    const childStartCol = geom.childStartCol || 1;
    const outerCol = (childCol1Based: number): number =>
      this.#outerCol(childCol1Based, geom);
    const cr = hasLeftMargin ? `\x1b[${childStartCol}G` : "\r";
    const crlf = hasLeftMargin ? `\n\x1b[${childStartCol}G` : "\r\n";

    const prefix = this.#flushPendingRegionReapply(cols, childRows, geom);
    const core = headless._core;
    const buf = core._bufferService.buffer;
    const prevY = buf.y;
    const prevX = buf.x;
    const prevScrollTop = buf.scrollTop;
    const prevScrollBottom = buf.scrollBottom;
    core._inputHandler.parse(rawSeq);
    if (next === "c") {
      this.#needsRepaint = true;
      if (hasHorizontalMargin) this.#panelDirty = true;
      this.#pendingRegionReapply = this.isActive();
      return `${prefix}${rawSeq}${hasLeftMargin ? `\x1b[${childStartCol}G` : ""}`;
    }
    if (next === "8") {
      return `${prefix}${rawSeq}${this.#restoreStateFromHeadless(cols, childRows, geom)}`;
    }
    if (this.isActive() && prevY === childRows - 1 && prevScrollBottom < childRows - 1) {
      if (next === "D") {
        return `${prefix}${
          prevX >= cols
            ? this.#restoreStateFromHeadless(cols, childRows, geom)
            : ""
        }`;
      }
      if (next === "E") {
        return `${prefix}${cr}`;
      }
    }
    if (hasHorizontalMargin) {
      if (next === "D") {
        if (prevY === prevScrollBottom) this.#panelDirty = true;
        return `${prefix}${rawSeq}${prevX >= cols ? `\x1b[${outerCol(buf.x + 1)}G` : ""}`;
      }
      if (next === "E") {
        if (prevY === prevScrollBottom) this.#panelDirty = true;
        return `${prefix}${hasLeftMargin ? crlf : rawSeq}`;
      }
      if (next === "M") {
        if (prevY === prevScrollTop) this.#panelDirty = true;
        return `${prefix}${rawSeq}${prevX >= cols ? `\x1b[${outerCol(buf.x + 1)}G` : ""}`;
      }
    }
    return `${prefix}${rawSeq}`;
  }

  #emitContainedRep(
    glyph: string,
    count: number,
    prevX: number,
    prevY: number,
    prevScrollBottom: number,
    childCols: number,
    childRows: number,
    wraparound: boolean,
    geom: PanelGeometry,
  ): string {
    const hasLeftMargin = geom.childColOffset > 0;
    const childStartCol = geom.childStartCol || 1;
    const childEndCol = geom.childEndCol || childCols;
    const cr = hasLeftMargin ? `\x1b[${childStartCol}G` : "\r";
    const crlf = hasLeftMargin ? `\n\x1b[${childStartCol}G` : "\r\n";
    let out = "";
    let curX = prevX;
    let curY = prevY;
    let remaining = Math.min(count, 65535);
    while (remaining > 0) {
      if (curX >= childCols) {
        if (!wraparound) {
          out += `\x1b[${childEndCol}G${glyph}\x1b[${childEndCol}G`;
          return out;
        }
        if (curY === prevScrollBottom) {
          this.#panelDirty = true;
          out += crlf;
        } else if (curY === childRows - 1 && prevScrollBottom < childRows - 1) {
          out += cr;
        } else {
          out += crlf;
          curY = Math.min(childRows - 1, curY + 1);
        }
        curX = 0;
      }
      const take = Math.min(remaining, childCols - curX);
      out += glyph.repeat(take);
      curX += take;
      remaining -= take;
    }
    if (curX >= childCols) {
      out += `\x1b[${childEndCol}G`;
    }
    return out;
  }

  #processCsi(
    headless: HeadlessTerminal,
    params: string,
    intermediates: string,
    final: string,
    rawSeq: string,
    childRows: number,
    cols: number,
    geom: PanelGeometry,
  ): string {
    const hasLeftMargin = geom.childColOffset > 0;
    const hasRightMargin = geom.reservedCols > 0 && geom.childEndCol < geom.totalCols;
    const hasHorizontalMargin = hasLeftMargin || hasRightMargin;
    const childStartCol = geom.childStartCol || 1;
    const childEndCol = geom.childEndCol || cols;
    const outerCol = (childCol1Based: number): number =>
      this.#outerCol(childCol1Based, geom);
    const cr = hasLeftMargin ? `\x1b[${childStartCol}G` : "\r";

    const isPassthroughModeCsi =
      intermediates === "" &&
      ((final === "u" && /^[<>]\d*$/.test(params)) ||
        ((final === "h" || final === "l") &&
          /^\?\d+(;\d+)*$/.test(params) &&
          !params
            .slice(1)
            .split(";")
            .some((m) => Number(m) === 6 || Number(m) === 1048)));
    const prefix = isPassthroughModeCsi
      ? ""
      : this.#flushPendingRegionReapply(cols, childRows, geom);

    const core = headless._core;
    const prevBuf = core._bufferService.buffer;
    const prevX = prevBuf.x;
    const prevY = prevBuf.y;
    const prevScrollBottom = prevBuf.scrollBottom;
    const prevOrigin = core.coreService.decPrivateModes.origin === true;
    const prevInsert = core.coreService.modes.insertMode === true;
    const prevWraparound = core.coreService.decPrivateModes.wraparound !== false;

    core._inputHandler.parse(rawSeq);
    const buf = core._bufferService.buffer;

    if (intermediates === "!" && final === "p" && params === "") {
      this.#needsRepaint = true;
      if (hasHorizontalMargin) this.#panelDirty = true;
      this.#pendingRegionReapply = this.isActive();
      return `${prefix}${rawSeq}${hasLeftMargin ? `\x1b[${childStartCol}G` : ""}`;
    }
    if (intermediates !== "") return `${prefix}${rawSeq}`;

    const isStandardParams = !/^[<=>?]/.test(params);
    if (final === "r" && isStandardParams) {
      const parts = params.length === 0 ? [] : params.split(";");
      const rawTop = parts[0] ? Number.parseInt(parts[0], 10) : 1;
      const rawBottom =
        parts.length < 2 || !parts[1]
          ? childRows
          : Number.parseInt(parts[1], 10);
      const top = rawTop || 1;
      const bottom =
        !rawBottom || rawBottom > childRows ? childRows : rawBottom;
      if (bottom <= top) {
        return prefix;
      }
      const leftShift = hasLeftMargin ? `\x1b[${outerCol(buf.x + 1)}G` : "";
      if (this.isActive()) {
        this.#needsRepaint = true;
        this.#pendingRegionReapply = false;
        return `${prefix}\x1b[${buf.scrollTop + 1};${buf.scrollBottom + 1}r${leftShift}`;
      }
      return `${prefix}${rawSeq}${leftShift}`;
    }

    if ((final === "H" || final === "f") && isStandardParams) {
      const parts = params.split(";");
      const rawRow = Number.parseInt(parts[0] || "1", 10) || 1;
      const rawCol = Number.parseInt(parts[1] || "1", 10) || 1;
      const rowClamped = !prevOrigin && rawRow > childRows;
      const colClamped = hasHorizontalMargin && rawCol > cols;
      if (rowClamped || colClamped || hasLeftMargin) {
        const targetRow = prevOrigin
          ? Math.max(1, buf.y - buf.scrollTop + 1)
          : buf.y + 1;
        return `${prefix}\x1b[${targetRow};${outerCol(buf.x + 1)}${final}`;
      }
      return `${prefix}${rawSeq}`;
    }

    if ((final === "G" || final === "`") && isStandardParams) {
      if (hasLeftMargin) {
        return `${prefix}\x1b[${outerCol(buf.x + 1)}G`;
      }
      if (hasRightMargin) {
        const rawCol = Number.parseInt(params || "1", 10) || 1;
        if (rawCol > cols || prevX >= cols) {
          return `${prefix}\x1b[${outerCol(buf.x + 1)}G`;
        }
      }
      return `${prefix}${rawSeq}`;
    }

    if ((final === "C" || final === "a") && isStandardParams) {
      if (hasHorizontalMargin) {
        const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
        if (prevX + n >= cols || prevX >= cols) {
          return `${prefix}\x1b[${outerCol(buf.x + 1)}G`;
        }
      }
      return `${prefix}${rawSeq}`;
    }

    if (final === "D" && isStandardParams) {
      if (hasHorizontalMargin) {
        const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
        if (prevX >= cols || (hasLeftMargin && prevX < n)) {
          return `${prefix}\x1b[${outerCol(buf.x + 1)}G`;
        }
      }
      return `${prefix}${rawSeq}`;
    }

    if ((final === "I" || final === "Z") && isStandardParams) {
      if (hasHorizontalMargin) {
        return `${prefix}\x1b[${outerCol(buf.x + 1)}G`;
      }
      return `${prefix}${rawSeq}`;
    }

    if (final === "d" && isStandardParams) {
      let out = rawSeq;
      if (!prevOrigin) {
        const rawRow = Number.parseInt(params || "1", 10) || 1;
        if (rawRow > childRows) {
          out = `\x1b[${buf.y + 1}d`;
        }
      }
      if (hasHorizontalMargin && prevX >= cols) {
        out += `\x1b[${outerCol(buf.x + 1)}G`;
      }
      return `${prefix}${out}`;
    }

    if (final === "A" && isStandardParams) {
      if (hasHorizontalMargin && prevX >= cols) {
        return `${prefix}${rawSeq}\x1b[${outerCol(buf.x + 1)}G`;
      }
      return `${prefix}${rawSeq}`;
    }

    if (final === "F" && isStandardParams) {
      if (hasLeftMargin) {
        return `${prefix}${rawSeq}\x1b[${childStartCol}G`;
      }
      return `${prefix}${rawSeq}`;
    }

    if (
      (final === "B" || final === "e" || final === "E") &&
      isStandardParams
    ) {
      const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
      let out = rawSeq;
      if ((prevY > prevScrollBottom || final === "e") && prevY + n >= childRows) {
        const maxDown = Math.max(0, buf.y - prevY);
        if (final === "E") {
          out = maxDown > 0 ? `\x1b[${maxDown}E` : cr;
        } else {
          out = maxDown > 0 ? `\x1b[${maxDown}${final}` : "";
        }
      }
      if (final === "E" && hasLeftMargin && out !== cr) {
        out += `\x1b[${childStartCol}G`;
      } else if (hasHorizontalMargin && final !== "E" && prevX >= cols) {
        out += `\x1b[${outerCol(buf.x + 1)}G`;
      }
      return `${prefix}${out}`;
    }

    if (final === "K" && (params === "" || /^\??\d+$/.test(params))) {
      if (hasHorizontalMargin) {
        const mode = Number.parseInt(params.replace(/^\?/, "") || "0", 10);
        if (mode === 0) {
          if (prevX >= cols) return prefix;
          const count = cols - prevX;
          return `${prefix}\x1b[${count}X`;
        }
        if (mode === 1) {
          if (hasLeftMargin) {
            const count = Math.min(cols, prevX + 1);
            return `${prefix}\x1b[${childStartCol}G\x1b[${count}X\x1b[${outerCol(buf.x + 1)}G`;
          }
          return `${prefix}${prevX >= cols ? `\x1b[${cols}G` : ""}\x1b[1K`;
        }
        if (mode === 2) {
          return `${prefix}\x1b[${childStartCol}G\x1b[${cols}X\x1b[${outerCol(buf.x + 1)}G`;
        }
      }
      return `${prefix}${rawSeq}`;
    }

    if (final === "X" && isStandardParams) {
      if (hasHorizontalMargin) {
        const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
        const x = Math.min(prevX, cols - 1);
        const clamped = Math.min(n, Math.max(0, cols - x));
        return `${prefix}${clamped > 0 ? `\x1b[${clamped}X` : ""}`;
      }
      return `${prefix}${rawSeq}`;
    }

    if (final === "@" && isStandardParams) {
      if (hasHorizontalMargin) {
        if (hasRightMargin) this.#panelDirty = true;
        const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
        const x = Math.min(prevX, cols - 1);
        const clamped = Math.min(n, Math.max(1, cols - x));
        return `${prefix}\x1b[${outerCol(x + 1)}G\x1b[${clamped}@\x1b[${outerCol(buf.x + 1)}G`;
      }
      return `${prefix}${rawSeq}`;
    }

    if (final === "P" && isStandardParams) {
      if (hasHorizontalMargin) {
        if (hasRightMargin) this.#panelDirty = true;
        const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
        const x = Math.min(prevX, cols - 1);
        const k = Math.min(n, Math.max(0, cols - x));
        if (k <= 0) return prefix;
        // DCH on outer terminal pulls cells from rightward columns into [childEndCol-k .. childEndCol].
        // Immediately erase those rightmost k child cells so panel/overflow cells never enter the child area.
        return `${prefix}\x1b[${outerCol(x + 1)}G\x1b[${k}P\x1b[${outerCol(cols - k + 1)}G\x1b[${k}X\x1b[${outerCol(buf.x + 1)}G`;
      }
      return `${prefix}${rawSeq}`;
    }

    if (final === "b" && isStandardParams) {
      if (hasHorizontalMargin) {
        const n = Math.max(1, Number.parseInt(params || "1", 10) || 1);
        if (buf.x === prevX && buf.y === prevY && !prevInsert) {
          return prefix;
        }
        if (prevInsert && hasRightMargin) this.#panelDirty = true;
        if ((prevX + n >= cols || prevInsert) && this.#lastGraphicChar.length > 0) {
          return `${prefix}${this.#emitContainedRep(
            this.#lastGraphicChar,
            n,
            prevX,
            prevY,
            prevScrollBottom,
            cols,
            childRows,
            prevWraparound,
            geom,
          )}`;
        }
      }
      return `${prefix}${rawSeq}`;
    }

    if ((final === "L" || final === "M" || final === "S" || final === "T") && isStandardParams) {
      if (hasHorizontalMargin) {
        this.#panelDirty = true;
        if (hasLeftMargin || ((final === "S" || final === "T") && prevX >= cols)) {
          return `${prefix}${rawSeq}\x1b[${outerCol(buf.x + 1)}G`;
        }
      }
      return `${prefix}${rawSeq}`;
    }

    if (final === "u" && params === "") {
      return `${prefix}${rawSeq}${this.#restoreStateFromHeadless(cols, childRows, geom)}`;
    }

    if (final === "J" && (params === "" || /^\??\d+$/.test(params))) {
      const mode = Number.parseInt(params.replace(/^\?/, "") || "0", 10);
      if (hasHorizontalMargin) {
        this.#panelDirty = true;
      }
      if (mode === 0 || mode === 2 || mode === 3) {
        this.#needsRepaint = true;
        this.#pendingRegionReapply = this.isActive();
      }
      if (hasHorizontalMargin && mode === 0 && prevX >= cols) {
        // Under pendingWrap, ED 0 preserves cell cols-1 on prevY and only erases rows below.
        const targetRow = prevOrigin
          ? Math.max(1, prevY - buf.scrollTop + 1)
          : prevY + 1;
        if (hasRightMargin) {
          return `${prefix}\x1b[${targetRow};${cols + 1}H\x1b[J\x1b[${targetRow};${cols}H`;
        }
        if (prevY + 1 < childRows) {
          return `${prefix}\x1b[${targetRow + 1};${childStartCol}H\x1b[J\x1b[${targetRow};${childEndCol}H`;
        }
        return prefix;
      }
      return `${prefix}${rawSeq}`;
    }

    if (
      (final === "h" || final === "l") &&
      /^\?\d+(;\d+)*$/.test(params)
    ) {
      const modes = params.slice(1).split(";").map(Number);
      if (modes.some((m) => m === 47 || m === 1047 || m === 1049)) {
        this.#needsRepaint = true;
        if (hasHorizontalMargin) this.#panelDirty = true;
        this.#pendingRegionReapply = this.isActive();
        return `${prefix}${rawSeq}${hasLeftMargin ? this.#restoreStateFromHeadless(cols, childRows, geom) : ""}`;
      }
      if (modes.includes(6) && hasLeftMargin) {
        return `${prefix}${rawSeq}\x1b[${outerCol(buf.x + 1)}G`;
      }
      if (final === "l" && modes.includes(1048)) {
        return `${prefix}${rawSeq}${this.#restoreStateFromHeadless(cols, childRows, geom)}`;
      }
      return `${prefix}${rawSeq}`;
    }

    return `${prefix}${rawSeq}`;
  }
}

/**
 * Follow one native PTY without owning its lifetime. A transport failure closes
 * only this observer/controller connection; the host-owned PTY is never stopped
 * or recreated. Reconnection resumes from the last rendered sequence number.
 */
export async function runAttach(
  id: string,
  runtime: NativeTerminalAttachRuntime = defaultAttachRuntime(socketPathFromEnv()),
  options: {
    takeover?: boolean;
    expectedSession?: Pick<NativeTerminalSessionState, "generation" | "incarnation">;
    statusBar?: boolean | NativeAttachStatusBarOptions;
    rightPanel?: boolean | NativeAttachRightPanelOptions;
  } = {},
): Promise<number> {
  runtime.stderr?.write(
    "[h2a] A writable attachment pauses automatic inbox wakes, even while idle. Use /h2a receive to check mail.\n" +
    "[h2a] Save and clear any draft before detaching. After detach, a wake may append to your draft and submit it.\n",
  );
  const stdin = runtime.stdin;
  const stdout = runtime.stdout;
  const statusBar = new NativeStatusBarController(
    id,
    stdout,
    () => runtime.now(),
    options.statusBar,
  );
  let rightPanelRefresher: RightPanelSnapshotRefresher | undefined;
  const rightPanel = ((): RightPanelController | undefined => {
    const opt =
      typeof options.rightPanel === "object" && options.rightPanel !== null
        ? options.rightPanel
        : undefined;
    if (options.rightPanel === false || opt?.enabled === false) return undefined;
    let config: ReturnType<typeof readRemoteConfig> | undefined;
    try {
      config = readRemoteConfig();
    } catch {
      config = undefined;
    }
    const enabled =
      opt?.enabled ??
      (options.rightPanel === true
        ? true
        : resolveRightPanelEnabled(opt?.env ?? process.env, config));
    if (!enabled) return undefined;
    const initialSnapshot =
      opt?.snapshot ??
      buildRightPanelSnapshot({
        currentSessionId: id,
        groups: [],
        decisions: [],
        degraded: true,
      });
    const controller = new RightPanelController({
      stdout: stdout as unknown as {
        columns?: number;
        rows?: number;
        write(chunk: string): boolean;
      },
      snapshot: initialSnapshot,
      side: opt?.side ?? resolvePanelSide(config),
      width:
        opt?.width ??
        resolveRightPanelWidth(opt?.env ?? process.env, config),
      /* QA-5 inc 8: the pane sweeps the root its own snapshots read. */
      webjobsRoot: resolvePanelH2aRoot(
        opt?.snapshotOptions?.home ?? homedir(),
        opt?.snapshotOptions?.h2aRoot ?? (opt?.snapshotOptions?.env ?? opt?.env ?? process.env).H2A_ROOT,
      ),
      onOpen: () => {
        const updated = rightPanelRefresher?.markCurrentDecisionsSeen();
        if (updated) {
          controller.setSnapshot(updated);
          statusBar.paint(false);
        }
      },
      restoreChildState: () => statusBar.restoreChildStateSequence(),
      isStatusBarActive: () => statusBar.isActive(),
      onSelectionChange: () => {
        statusBar.paint(false);
      },
    });
    if (!opt?.snapshot) {
      const panelEnv = opt?.env ?? process.env;
      const trackCache =
        opt?.snapshotOptions?.trackCache ??
        new TrackJournalCache({ env: panelEnv });
      const cliQuestions = new CliQuestionWatcher();
      rightPanelRefresher = new RightPanelSnapshotRefresher({
        currentSessionId: id,
        initialSnapshot,
        now: () => runtime.now(),
        minIntervalMs: opt?.refreshIntervalMs ?? 1_000,
        load: async (seenDecisionKeys) => {
          if (opt?.loadSnapshot) {
            return await opt.loadSnapshot();
          }
          refreshPendingMuseConvIds({
            registryPath: opt?.snapshotOptions?.registryPath,
            home: opt?.snapshotOptions?.home,
            env: opt?.snapshotOptions?.env ?? panelEnv,
          });
          return buildLiveRightPanelSnapshot({
            ...opt?.snapshotOptions,
            currentSessionId: id,
            env: opt?.snapshotOptions?.env ?? panelEnv,
            ...(opt?.snapshotOptions?.config !== undefined
              ? { config: opt.snapshotOptions.config }
              : config !== undefined
                ? { config }
                : {}),
            nowMs: runtime.now(),
            seenDecisionKeys,
            trackCache,
            cliQuestions,
          });
        },
        onUpdate: (next) => {
          controller.setSnapshot(next);
          statusBar.paint(false);
        },
      });
    }
    return controller;
  })();
  if (rightPanel) {
    statusBar.setRightPanelMarkerProvider(() => rightPanel.statusBarMarker());
    statusBar.setSelectedDelegatedNamesProvider(() =>
      rightPanel.selectedDelegatedNamesForBar(),
    );
  }
  statusBar.setRightPanel(rightPanel);
  const isTtyResponder =
    runtime.terminalResponder ??
    (stdin.isTTY === true &&
      (stdout as { isTTY?: boolean }).isTTY === true &&
      process.env["TERM"] !== "dumb");
  let tty = "not-a-tty";
  try { tty = readlinkSync("/proc/self/fd/0"); } catch { /* Non-Linux terminal. */ }

  const view = createSessionView({
    sessionId: id,
    stdout,
    now: () => runtime.now(),
    delay: (ms) => runtime.delay(ms),
    tty,
    statusBar,
    takeover: options.takeover,
    terminalResponder: isTtyResponder,
    remoteObserver: true,
    ownOuterMouse: rightPanel !== undefined,
    saveTerminalReset: runtime.saveTerminalReset,
    getChildCols: () =>
      rightPanel ? rightPanel.childCols(stdout.columns ?? 0) : stdout.columns,
  });
  statusBar.setOnBeforeActivate(() => view.saveReset());

  let ttyState: TtyState | undefined;
  let uninstallSuspend: (() => void) | undefined;
  let terminated = false;
  const restoreAttachTty = (onReset?: () => void): void => {
    const resetAction = (): void => {
      try {
        view.flushRelay();
      } catch {
        // Best effort on exit.
      }
      onReset?.();
      view.resetModes();
    };
    if (ttyState) {
      restoreTtyState(ttyState, stdin, resetAction);
    } else {
      resetAction();
    }
  };
  const terminate = (): void => {
    if (terminated) return;
    terminated = true;
    view.detached = true;
    try {
      restoreAttachTty();
    } finally {
      stdin.pause();
      view.closeActive();
    }
  };
  runtime.onTerminate?.(terminate);

  let pendingEscapeAt: number | undefined;
  const enqueueChildBytes = (bytes: Buffer): void => {
    if (bytes.length === 0) return;
    if (!view.enqueueInput(bytes, ATTACH_PENDING_INPUT_MAX_BYTES)) {
      view.restoreBarForNotice();
      stdout.write(
        "\r\n[h2a] native attach input buffer full during reconnect; detaching " +
          "without stopping the session\r\n",
      );
      appendCrashLog("attach", { event: "refusal", sessionId: view.sessionId, reason: "input-buffer-full" });
      view.detached = true;
      view.closeActive();
      return;
    }
  };

  const applyPanelResult = (handled: ReturnType<RightPanelController["handleInputBytes"]>): void => {
    if (handled.actions.some((a) => a.type === "detach")) {
      view.detached = true;
      view.closeActive();
      return;
    }
    if (handled.actions.some((a) => a.type === "toggle")) {
      statusBar.onRightPanelGeometryChange();
      view.sendChildResize();
    }
    if (handled.forwardBytes && handled.forwardBytes.length > 0) {
      enqueueChildBytes(handled.forwardBytes);
    }
  };

  const onInput = (value: Buffer | string): void => {
    const chunk = Buffer.isBuffer(value) ? Buffer.from(value) : Buffer.from(value);
    if (chunk.includes(DETACH_BYTE)) {
      view.detached = true;
      view.closeActive();
      return;
    }
    if (rightPanel) {
      const handled = rightPanel.handleInputBytes(chunk, {
        cliMouseEnabled: view.modes.isMouseTrackingEnabled(),
        cliMouseMode: view.modes.mouseTrackingMode(),
        cliMouseEncoding: view.modes.mouseEncoding(),
        bracketedPasteEnabled: view.modes.isBracketedPasteEnabled(),
        kittyKeyboardEnabled: view.modes.isKittyKeyboardEnabled(),
        statusBarActive: statusBar.isActive(),
      });
      pendingEscapeAt = rightPanel.hasPendingEscape() ? runtime.now() : undefined;
      applyPanelResult(handled);
      return;
    }
    enqueueChildBytes(chunk);
  };
  stdin.on("data", onInput);
  const onEnd = (): void => { view.detached = true; view.closeActive(); };
  stdin.on("end", onEnd);
  const resize = (): void => {
    view.sendChildResize();
    view.statusBar.onResize();
    rightPanel?.onResize();
    view.saveReset();
  };
  runtime.onResize(resize);

  const connectAndAcquire = (expected = options.expectedSession): Promise<NativeTerminalSessionState> =>
    view.connectAndAcquire(
      () => runtime.connect(),
      () => {
        if (rightPanel) {
          view.enableOuterMouse();
          rightPanel.paint();
          void rightPanelRefresher?.maybeRefresh(true);
        }
      },
      expected,
    );

  // Paint the existing scrollback once, then follow the stream.
  try {
    if (stdin.isTTY === true || (stdout as { isTTY?: boolean }).isTTY === true) {
      runtime.saveTerminalReset?.(CLIENT_TERMINAL_RESET_SEQUENCE);
    }
    ttyState = enterRawOutputTty(stdin, stdout as TtyStdout);
    if (stdin.isTTY === true || (stdout as { isTTY?: boolean }).isTTY === true) {
      uninstallSuspend = installTtySuspendHandlers({
        state: ttyState,
        stdin,
        stdout: stdout as TtyStdout,
        beforeSuspend: () => {
          const active = view.active;
          if (active && isTtyResponder) {
            void active.client.setControllerResponder?.(active.lease, false).catch(() => {});
          }
          try {
            view.flushRelay();
            view.resetModes();
          } catch {
            // Best effort before suspend.
          }
        },
        afterResume: () => {
          view.modesSuspended = false;
          if (rightPanel) {
            view.enableOuterMouse();
            rightPanel.paint();
          }
          void view.statusBar.probe(true, "attached");
          view.saveReset();
          view.sendChildResize();
          const active = view.active;
          if (active && isTtyResponder) {
            void active.client
              .setControllerResponder?.(active.lease, true)
              .then((res) => {
                if (typeof res?.responderFromSeq === "number") {
                  view.setCatchUpUntilSeq(res.responderFromSeq);
                }
              })
              .catch(() => {});
          }
        },
      });
    }
    stdin.resume();
    let initial: NativeTerminalSessionState;
    try {
      initial = await connectAndAcquire();
    } catch (error) {
      // Attaching to a provably absent session is an observed session end,
      // not a crash without a record. Anything else still throws.
      if (!isDefinitiveNativeTerminalAbsence(error)) throw error;
      appendCrashLog("attach", sessionExitCrashEntry(
        { exit: null, stopSignal: null },
        { sessionId: view.sessionId, reason: "definitive-absence", detail: "session absent at attach; exit code unknown" },
      ));
      return 1;
    }
    if (initial.status === "exited") {
      appendCrashLog("attach", sessionExitCrashEntry(initial, { sessionId: view.sessionId, detail: "session already exited at attach" }));
      return initial.exit?.exitCode ?? 0;
    }
    let idlePollMs = ATTACH_IDLE_POLL_MIN_MS;
    let statePollMs = ATTACH_STATE_POLL_MS;
    let nextStatePollAt = runtime.now() + statePollMs;
    let otherHolderSince: { controllerId: string; at: number } | undefined;

    for (;;) {
      if (view.detached || view.terminalEnded) break;

      if (
        (view.active === undefined && !view.observing) ||
        view.transportFailure !== undefined
      ) {
        const disconnectStartedAt = view.interruptedAt ?? runtime.now();
        const failureCause =
          view.transportFailure instanceof Error
            ? view.transportFailure.message
            : view.transportFailure !== undefined
              ? String(view.transportFailure)
              : "connection interrupted";
        const failureReason =
          view.transportFailure instanceof NativeTerminalRequestTimeoutError
            ? `timeout:${view.transportFailure.operation}`
            : "transport-interrupted";
        view.closeActive();
        await view.statusBar.probe(false, "reconnecting");
        let reconnectDelayMs = ATTACH_RECONNECT_MIN_MS;
        for (;;) {
          if (view.detached) break;
          try {
            const state = await connectAndAcquire(initial);
            const durationMs = Math.max(0, runtime.now() - disconnectStartedAt);
            view.interruptedAt = undefined;
            if (state.status === "exited") {
              view.exitCode = state.exit?.exitCode ?? 0;
              appendCrashLog("attach", {
                ...sessionExitCrashEntry(state, {
                  sessionId: view.sessionId,
                  detail: `session exited during reconnect after ${durationMs}ms (${failureCause})`,
                }),
                durationMs,
              });
              view.terminalEnded = true;
              break;
            }
            appendCrashLog("attach", {
              event: "reconnect",
              sessionId: view.sessionId,
              instanceId: state.generation,
              reason: failureReason,
              durationMs,
              detail: `reconnected after ${durationMs}ms (${failureCause})`,
            });
            idlePollMs = ATTACH_IDLE_POLL_MIN_MS;
            statePollMs = ATTACH_STATE_POLL_MS;
            nextStatePollAt = runtime.now() + statePollMs;
            break;
          } catch (error) {
            const durationMs = Math.max(0, runtime.now() - disconnectStartedAt);
            if (error instanceof NativeTerminalSessionReplacedError) {
              view.purgePendingInput();
              view.restoreBarForNotice();
              stdout.write("\r\n[h2a] session replaced. Open a fresh attachment to continue.\r\n");
              view.exitCode = 1;
              view.terminalEnded = true;
              break;
            }
            if (error instanceof NativeTerminalRemoteError && error.message.includes("already has a controller")) {
              view.restoreBarForNotice();
              stdout.write(`\r\n[h2a] ${error.message}; attach detached\r\n`);
              appendCrashLog("attach", {
                event: "refusal",
                sessionId: view.sessionId,
                reason: "already-has-controller",
                durationMs,
                detail: error.message,
              });
              view.terminalEnded = true;
              break;
            }
            if (isDefinitiveNativeTerminalAbsence(error)) {
              appendCrashLog("attach", {
                ...sessionExitCrashEntry(
                  { exit: null, stopSignal: null },
                  {
                    sessionId: view.sessionId,
                    reason: "definitive-absence",
                    detail: `session proven absent during reconnect after ${durationMs}ms (${failureCause}); exit code unknown`,
                  },
                ),
                durationMs,
              });
              view.exitCode = 1;
              view.terminalEnded = true;
              break;
            }
            await runtime.delay(reconnectDelayMs);
            reconnectDelayMs = Math.min(
              ATTACH_RECONNECT_MAX_MS,
              reconnectDelayMs * 2,
            );
          }
        }
        if (view.terminalEnded) break;
        continue;
      }

      const current = view.active;
      const client = current?.client ?? view.observerClient;
      if (!client) continue;
      try {
        const replay = await client.readOutput(
          view.sessionId,
          view.seq,
          NATIVE_TERMINAL_INTERACTIVE_READ_TIMEOUT_MS,
        );
        if (view.detached) break;
        if (replay.state !== undefined) {
          view.handleRemoteSwitchState(replay.state);
        }
        // Inc5-4 (A): the first read of an attach repaints the current screen
        // and a bounded history, never the whole retained byte stream.
        const firstRead = view.seq === 0 && !view.observing;
        const caughtUp = view.catchUpUntilSeq();
        const painted = firstRead
          ? await view.condenseCatchUp(
              replay,
              caughtUp > 0 ? caughtUp : Number.POSITIVE_INFINITY,
              () => view.detached,
            )
          : replay;
        if (view.detached) break;
        view.feedReplay(painted);
        if (
          rightPanel &&
          pendingEscapeAt !== undefined &&
          runtime.now() - pendingEscapeAt >= 25
        ) {
          pendingEscapeAt = undefined;
          applyPanelResult(
            rightPanel.flushPending({
              cliMouseEnabled: view.modes.isMouseTrackingEnabled(),
              cliMouseMode: view.modes.mouseTrackingMode(),
              cliMouseEncoding: view.modes.mouseEncoding(),
              bracketedPasteEnabled: view.modes.isBracketedPasteEnabled(),
              kittyKeyboardEnabled: view.modes.isKittyKeyboardEnabled(),
              statusBarActive: statusBar.isActive(),
            }),
          );
        }
        void rightPanelRefresher?.maybeRefresh();
        await view.statusBar.probe(false);
        view.seq = replay.latestSeq;
        if (replay.chunks.length === 0) {
          await runtime.delay(idlePollMs);
          idlePollMs = Math.min(ATTACH_IDLE_POLL_MAX_MS, idlePollMs * 2);
        } else {
          idlePollMs = ATTACH_IDLE_POLL_MIN_MS;
          // A continuously busy PTY must still yield between snapshots. Without
          // this bound, a non-empty replay would turn the follow loop into a
          // tight local RPC spin under sustained model output.
          await runtime.delay(ATTACH_ACTIVE_POLL_MS);
        }
        if (view.detached || view.terminalEnded) break;

        let observedState: NativeTerminalSessionState | undefined;
        if (replay.state !== undefined) {
          statePollMs = ATTACH_STATE_POLL_MS;
          nextStatePollAt = runtime.now() + statePollMs;
          observedState = replay.state;
        } else if (runtime.now() >= nextStatePollAt) {
          try {
            observedState = await client.state(view.sessionId);
            statePollMs = ATTACH_STATE_POLL_MS;
            nextStatePollAt = runtime.now() + statePollMs;
          } catch (stateError) {
            // A slow state probe must not kill a live attachment while readOutput
            // is healthy; tolerate state timeouts with bounded backoff.
            if (!isStateRequestTimeout(stateError)) throw stateError;
            statePollMs = Math.min(ATTACH_STATE_POLL_MAX_MS, statePollMs * 2);
            nextStatePollAt = runtime.now() + statePollMs;
          }
        }

        while (observedState !== undefined && !view.detached && !view.terminalEnded) {
          if (view.observing) {
            const incChanged =
              view.observerIncarnation !== undefined &&
              (observedState.generation !== view.observerIncarnation.generation ||
                observedState.incarnation !== view.observerIncarnation.incarnation);
            if (
              incChanged ||
              observedState.stopSignal !== null ||
              observedState.status === "exited"
            ) {
              otherHolderSince = undefined;
              if (
                observedState.status === "exited" &&
                !observedState.stopSignal &&
                !incChanged
              ) {
                view.clearObserverForExit();
                view.exitCode = observedState.exit?.exitCode ?? 0;
                appendCrashLog(
                  "attach",
                  sessionExitCrashEntry(observedState, {
                    sessionId: view.sessionId,
                    detail: "session exited during attach",
                  }),
                );
                view.terminalEnded = true;
              } else {
                const reason = observedState.stopSignal
                  ? `session stopped (${observedState.stopSignal})`
                  : "controller released or session replaced";
                view.reportObserverLoss(
                  observedState,
                  reason,
                  observedState.status === "exited" ||
                    observedState.stopSignal !== null,
                );
              }
              break;
            }
            const holderKind = observedState.holderKind ?? "none";
            if (holderKind === "none" && observedState.status === "running") {
              otherHolderSince = undefined;
              if (!view.isTakebackInFlight()) {
                const ret = await view.returnFromObserverPassive();
                if (!ret.returned) {
                  observedState = ret.retryState;
                  continue;
                }
              }
              break;
            }
            if (holderKind === "remote") {
              otherHolderSince = undefined;
              break;
            }
            // holderKind is "human" or "automation": two readings >= 1000ms apart with same public id
            const cid = observedState.controller?.controllerId;
            if (cid) {
              if (otherHolderSince?.controllerId === cid) {
                if (runtime.now() - otherHolderSince.at >= 1_000) {
                  const reason = observedState.controller
                    ? `controller taken over by pid=${observedState.controller.pid ?? "unknown"} tty=${observedState.controller.tty} since=${observedState.controller.since}`
                    : "controller released or session replaced";
                  view.reportObserverLoss(observedState, reason, false);
                  otherHolderSince = undefined;
                }
              } else {
                otherHolderSince = { controllerId: cid, at: runtime.now() };
              }
            } else {
              otherHolderSince = undefined;
            }
            break;
          }

          otherHolderSince = undefined;
          if (current !== undefined && view.active === current) {
            if (view.controllerChanged(observedState, current.lease)) break;
            if (observedState.status === "exited") {
              view.exitCode = observedState.exit?.exitCode ?? 0;
              appendCrashLog(
                "attach",
                sessionExitCrashEntry(observedState, {
                  sessionId: view.sessionId,
                  detail: "session exited during attach",
                }),
              );
              view.terminalEnded = true;
            }
          }
          break;
        }
        if (view.terminalEnded) break;
      } catch (error) {
        if (view.detached) break;
        if (isDefinitiveNativeTerminalAbsence(error)) {
          view.clearObserverForExit();
          appendCrashLog("attach", sessionExitCrashEntry(
            { exit: null, stopSignal: null },
            { sessionId: view.sessionId, reason: "definitive-absence", detail: "session proven absent during attach; exit code unknown" },
          ));
          view.exitCode = 1;
          break;
        }
        if (view.observing && client === view.observerClient) {
          view.markObserverTransportFailure(client, error);
        } else if (current !== undefined) {
          view.markTransportFailure(current, error);
        }
      }
    }
  } finally {
    try {
      restoreAttachTty(() => {
        if (view.detached) {
          view.restoreBarForNotice();
          stdout.write("\r\n[h2a] detached from native session (session keeps running)\r\n");
        }
      });
    } finally {
      runtime.offTerminate?.(terminate);
      runtime.offResize(resize);
      uninstallSuspend?.();
      stdin.removeListener("data", onInput);
      stdin.removeListener("end", onEnd);
      stdin.pause();
      await view.drainInputPump();
      rightPanelRefresher?.dispose();
      rightPanel?.dispose();
      await view.releaseActive();
      view.dispose();
    }
  }
  return view.exitCode;
}

export async function runNativeTerminalOp(
  argv: ReadonlyArray<string>,
  emit: (payload: unknown) => void = emitResult,
  signal?: AbortSignal,
  deadline = Infinity,
): Promise<number> {
  const checkDeadline = () => {
    signal?.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("native host operation deadline exceeded");
  };
  checkDeadline();
  const parsed = parseArgv(argv);
  const socketPath = parsed.flags.get("socket") ?? socketPathFromEnv();

  switch (parsed.op) {
    case "ensure-host": {
      let selected: { client: NativeTerminalClient; socketPath: string };
      try {
        assertNativeTerminalLaunchSocket(socketPath);
        assertNativeTerminalDowngradeSafe(socketPath);
        selected = parsed.flags.has("socket") ? { client: await connectExisting(socketPath), socketPath }
          : await selectLaunchClient(parsed.flags.get("fenced") === "true");
      } catch (error) {
        emit({ code: "native-inventory-unknown", hosts: [{ socketPath: (error as { socketPath?: string })?.socketPath ?? socketPath,
          reason: error instanceof Error ? error.message : String(error) }] });
        return 1;
      }
      const { client } = selected;
      const ping = await client.ping();
      client.close();
      emit({
        hostPid: ping.hostPid,
        generation: ping.generation,
        socketPath: selected.socketPath,
        launchFence: ping.launchFence === true,
        softRespawn: ping.softRespawn === true,
        hostIsolated: ping.hostIsolated === true,
      });
      return 0;
    }
    case "list": {
      const inventory = await inventoryFor(parsed);
      emit({ sessions: inventory.sessions, complete: inventory.complete,
        hosts: inventory.hosts.map(({ socketPath, reason, absent }) => ({ socketPath, reachable: !absent && reason === undefined, ...(absent ? { absent } : {}), ...(reason ? { reason } : {}) })) });
      return 0;
    }
    case "state": {
      const owner = await owningClient(parsed, required(parsed, "id"));
      const { client } = owner;
      const state = await client.state(required(parsed, "id"));
      client.close();
      emit({ ...state, socketPath: owner.socketPath });
      return 0;
    }
    case "probe": {
      // 3-state liveness probe (F2). Emits a VERDICT on exit 0 instead of a
      // generic nonzero exit, so the synchronous caller never has to guess
      // whether a failure meant "no session" or "the op broke":
      //  - live:    a reachable host answered and the session is running
      //  - dead:    every known reachable endpoint proves absence, or the
      //             owning endpoint reports an exited session
      //  - unknown: an incomplete inventory without a found owner; even
      //             transport errors without an independent owner-death proof.
      const id = required(parsed, "id");
      emit(await probeNativeSession(id, parsed.flags.get("socket"), false, parsed.flags.get("require-complete") === "true"));
      return 0;
    }
    case "admit": {
      assertNativeTerminalLaunchSocket(socketPath);
      const launchSocket = parsed.flags.get("launch-socket");
      if (launchSocket !== undefined) assertNativeTerminalLaunchSocket(launchSocket);
      assertNativeTerminalDowngradeSafe(socketPath);
      if (launchSocket !== undefined && launchSocket !== socketPath) assertNativeTerminalDowngradeSafe(launchSocket);
      const findCollision = creationCollisionCheck(parsed);
      const inventory = await inventoryFor(parsed, launchSocket);
      const collision = findCollision(inventory, launchSocket);
      emit(collision ? { code: "native-name-collision", id: collision.id, socketPath: collision.socketPath }
        : !inventory.complete ? { code: "native-inventory-unknown", hosts: inventory.hosts.map(({ socketPath, reason }) => ({ socketPath, reason })) }
        : { admitted: true });
      return 0;
    }
    case "create": {
      assertNativeTerminalLaunchSocket(socketPath);
      assertNativeTerminalDowngradeSafe(socketPath);
      const findCollision = creationCollisionCheck(parsed);
      const client = parsed.flags.has("socket") ? await connectExisting(socketPath) : await launchClient(socketPath);
      const id = required(parsed, "id");
      const rawMemoryPolicy = parsed.flags.get("memory-policy");
      const rawSessionClass = parsed.flags.get("session-class");
      const memoryPolicy: NativeMemoryPolicy | undefined =
        rawMemoryPolicy === "agy" ? "agy" : rawMemoryPolicy === "default" ? "default" : undefined;
      const sessionClass: NativeSessionClass | undefined =
        rawSessionClass === "human" ? "human" : rawSessionClass === "background" ? "background" : undefined;
      const ping = await client.ping();
      const redactFile = parsed.flags.get("redact-file");
      if (redactFile !== undefined && ping.redactFile !== true) {
        client.close();
        throw new Error("selected native host does not support redactFile; refusing an unscrubbed credential launch");
      }
      if (memoryPolicy === "agy" && !verifyNativeHostScopeFromProc(ping.hostPid, ping.hostIsolated === true)) {
        client.close();
        emit({
          code: "cli-memory-scope-unavailable",
          phase: "memory-slice",
          error: "native terminal host is not isolated inside app.slice",
          hint: "ensure systemd user scope isolation works before launching agy on the native host",
          hostPid: ping.hostPid,
          generation: ping.generation,
        });
        return 1;
      }
      if ((parsed.flags.has("incarnation") || parsed.flags.has("generation")) && ping.launchFence !== true) {
        client.close();
        throw new Error("selected native host does not provide launchFence");
      }
      const inventory = await inventoryFor(parsed, socketPath);
      if (!inventory.complete || findCollision(inventory, socketPath)) {
        client.close();
        throw new Error("native creation admission changed; refusing possible name collision");
      }
      const cwd = required(parsed, "cwd");
      const cols = Number(parsed.flags.get("cols") ?? 160);
      const rows = Number(parsed.flags.get("rows") ?? 48);
      const envFile = parsed.flags.get("env-file");
      const env = envFile !== undefined
        ? (JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>)
        : Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          );
      if (parsed.command.length === 0) throw new Error("create requires -- command");
      try {
        await refreshInteractiveDisplayEnv(env, parsed.flags.get("refresh-display-env") === "true");
        checkDeadline();
        const state = await client.create({
          ...(ping.launchFence === true ? { launchFence: creationFence(parsed, ping.generation) } : {}),
          id,
          command: parsed.command[0]!,
          args: parsed.command.slice(1),
          cwd,
          env,
          cols,
          rows,
          ...(memoryPolicy !== undefined ? { memoryPolicy } : {}),
          ...(sessionClass !== undefined ? { sessionClass } : {}),
          ...(redactFile !== undefined ? { redactFile } : {}),
        });
        client.close();
        emit(state);
        return 0;
      } catch (error) {
        client.close();
        const msg = error instanceof Error ? error.message : String(error);
        const prefix = "[h2a-onboarding-error:";
        const startIdx = msg.indexOf(prefix);
        const endIdx = startIdx >= 0 ? msg.indexOf("]", startIdx) : -1;
        if (startIdx >= 0 && endIdx > startIdx) {
          try {
            emit(JSON.parse(msg.slice(startIdx + prefix.length, endIdx)));
            return 1;
          } catch {
            /* fall through */
          }
        }
        throw error;
      }
    }
    case "launch": {
      assertNativeTerminalLaunchSocket(socketPath);
      assertNativeTerminalDowngradeSafe(socketPath);
      const findCollision = creationCollisionCheck(parsed);
      // R3 P1 single-fork fast path: ensure-host + admit + probe + create
      // share ONE client and ONE inventory in ONE Node process. Admission
      // and identity proofs stay under the host lock: an incomplete
      // inventory still refuses, and a fenced create re-checks admission
      // atomically like "create" does. Emits the host identity together
      // with the session state so callers skip their pid re-probes.
      const fenced = parsed.flags.has("incarnation") || parsed.flags.has("generation") || parsed.flags.has("fenced");
      const rawMemoryPolicy = parsed.flags.get("memory-policy");
      const rawSessionClass = parsed.flags.get("session-class");
      const memoryPolicy: NativeMemoryPolicy | undefined =
        rawMemoryPolicy === "agy" ? "agy" : rawMemoryPolicy === "default" ? "default" : undefined;
      const sessionClass: NativeSessionClass | undefined =
        rawSessionClass === "human" ? "human" : rawSessionClass === "background" ? "background" : undefined;
      const selected = parsed.flags.has("socket")
        ? { client: await connectExisting(socketPath), socketPath }
        : await selectLaunchClient(fenced);
      const client = selected.client;
      const launchSocket = selected.socketPath;
      try {
        checkDeadline();
        const ping = await client.ping();
        const redactFile = parsed.flags.get("redact-file");
        if (redactFile !== undefined && ping.redactFile !== true) {
          throw new Error("selected native host does not support redactFile; refusing an unscrubbed credential launch");
        }
        if (fenced && ping.launchFence !== true) {
          emit({ code: "native-host-capability-mismatch", socketPath: launchSocket,
            hostPid: ping.hostPid, generation: ping.generation, launchFence: false });
          return 0;
        }
        if (memoryPolicy === "agy" && !verifyNativeHostScopeFromProc(ping.hostPid, ping.hostIsolated === true)) {
          emit({
            code: "cli-memory-scope-unavailable",
            phase: "memory-slice",
            error: "native terminal host is not isolated inside app.slice",
            hint: "ensure systemd user scope isolation works before launching agy on the native host",
            socketPath: launchSocket,
            hostPid: ping.hostPid,
            generation: ping.generation,
            launchFence: ping.launchFence === true,
          });
          return 0;
        }
        const inventory = await inventoryFor(parsed, launchSocket);
        const id = required(parsed, "id");
        const collision = findCollision(inventory, launchSocket);
        if (collision) {
          emit({ code: "native-name-collision", id: collision.id, socketPath: collision.socketPath,
            hostPid: ping.hostPid, generation: ping.generation, launchFence: ping.launchFence === true });
          return 0;
        }
        if (!inventory.complete) {
          emit({ code: "native-inventory-unknown",
            hosts: inventory.hosts.map(({ socketPath: p, reason }) => ({ socketPath: p, reason })),
            hostPid: ping.hostPid, generation: ping.generation, launchFence: ping.launchFence === true });
          return 0;
        }
        const existing = inventory.sessions.find(session => session.id === id && session.status !== "exited" &&
          session.socketPath === launchSocket);
        // A credential launch never adopts: the existing session holds neither this handoff nor its scrubber.
        if (existing && parsed.flags.get("refuse-existing") !== "true" && redactFile === undefined) {
          const { socketPath: _droppedSocket, ...existingRest } = existing;
          emit({ ...existingRest, hostPid: ping.hostPid, socketPath: launchSocket, generation: ping.generation,
            launchFence: ping.launchFence === true, adopted: true });
          return 0;
        }
        if (existing) {
          emit({ code: "native-name-collision", id: existing.id, socketPath: launchSocket,
            hostPid: ping.hostPid, generation: ping.generation, launchFence: ping.launchFence === true });
          return 0;
        }
        const cwd = required(parsed, "cwd");
        const cols = Number(parsed.flags.get("cols") ?? 160);
        const rows = Number(parsed.flags.get("rows") ?? 48);
        const envFile = parsed.flags.get("env-file");
        const env = envFile !== undefined
          ? (JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>)
          : Object.fromEntries(
              Object.entries(process.env).filter(
                (entry): entry is [string, string] => entry[1] !== undefined,
              ),
            );
        if (parsed.command.length === 0) throw new Error("launch requires -- command");
        await refreshInteractiveDisplayEnv(env, parsed.flags.get("refresh-display-env") === "true");
        checkDeadline();
        let state: Awaited<ReturnType<typeof client.create>>;
        try {
          state = await client.create({
            ...(ping.launchFence === true ? { launchFence: creationFence(parsed, ping.generation) } : {}),
            id,
            command: parsed.command[0]!,
            args: parsed.command.slice(1),
            cwd,
            env,
            cols,
            rows,
            ...(memoryPolicy !== undefined ? { memoryPolicy } : {}),
            ...(sessionClass !== undefined ? { sessionClass } : {}),
            ...(redactFile !== undefined ? { redactFile } : {}),
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          const prefix = "[h2a-onboarding-error:";
          const startIdx = msg.indexOf(prefix);
          const endIdx = startIdx >= 0 ? msg.indexOf("]", startIdx) : -1;
          if (startIdx >= 0 && endIdx > startIdx) {
            try {
              const parsedErr = JSON.parse(msg.slice(startIdx + prefix.length, endIdx)) as Record<string, unknown>;
              emit({ ...parsedErr, socketPath: launchSocket, hostPid: ping.hostPid, generation: ping.generation,
                launchFence: ping.launchFence === true });
              return 0;
            } catch {
              /* fall through */
            }
          }
          throw error;
        }
        // The create reply generation is projected as received: the provider binding validates it, never the ping value.
        const { socketPath: _droppedStateSocket, ...stateRest } = state as Record<string, unknown>;
        emit({ ...stateRest, hostPid: ping.hostPid, socketPath: launchSocket, launchFence: ping.launchFence === true });
        return 0;
      } finally {
        client.close();
      }
    }
    case "drive": {
      const explicitProfile = parsed.flags.get("profile");
      const target: NativeDriveSessionResolution = parsed.flags.has("id")
        ? {
            state: "found",
            id: required(parsed, "id"),
            ...(explicitProfile !== undefined ? { profile: explicitProfile } : {}),
          }
        : nativeDriveSessionId(required(parsed, "target"));
      if (target.state === "unresolved") {
        emit({ outcome: "unresolved" });
        return 0;
      }
      if (target.state === "unknown") {
        emit({ outcome: "deferred", guard: "registry" });
        return 0;
      }
      const text = nativeDriveInstruction(
        Buffer.from(required(parsed, "b64"), "base64").toString("utf8"),
      );
      if (text === undefined) {
        emit({
          outcome: "failed",
          reason: "native drive instruction must be exactly one text line with no control characters",
        });
        return 0;
      }
      let client: NativeTerminalClient;
      try {
        ({ client } = await owningClient(parsed, target.id, true));
      } catch (error) {
        // An ambiguous owner stays a structured refusal; only an unreachable owner is a guard.
        if (!parsed.flags.has("wake") && error instanceof NativeOwnerError && error.refusal.code === "ambiguous-owner") throw error;
        emit(parsed.flags.has("wake") ? { outcome: "unavailable" } : { outcome: "deferred", guard: "unavailable" });
        return 0;
      }
      try {
        let lease: NativeTerminalControllerLease;
        try {
          // This is one host-side operation. An older host that does not
          // support it rejects the request, which is deliberately deferred.
          lease = await client.acquireAutomationControllerIfNoRecentHuman(
            target.id,
            `h2a-drive-${process.pid}`,
            NATIVE_TERMINAL_AUTOMATION_ACTIVITY_FLOOR_MS,
          );
        } catch (error) {
          const message = error instanceof NativeTerminalRemoteError ? error.message : "";
          const guard = message === `terminal session already has a controller: ${target.id}` ? "controller-held"
            : message === `terminal session has recent human activity: ${target.id}` ? "recent-activity"
            : "acquisition";
          emit({ outcome: "deferred", guard, ...(parsed.flags.has("wake") && guard === "controller-held" ? { code: guard } : {}) });
          return 0;
        }
        try {
          const profile = parsed.flags.get("profile") ?? target.profile;
          const ping = hostPings.get(client);
          const hostSupportsReadOutput =
            ping?.softRespawn === true || ping?.applicationFacetVersion !== undefined;
          const requireClear = parsed.flags.has("require-clear");
          if (hostSupportsReadOutput || profile === "agy" || requireClear) {
            let capture: string | undefined;
            try {
              // Rendering yields. Retry one redraw and defer if output keeps changing.
              for (let attempt = 0; attempt < 2; attempt++) {
                const replay = await client.readOutput(target.id, 0);
                const raw = replay.chunks.map(chunk => chunk.data).join("");
                const screen = (await renderTerminalScreen(raw)).slice(-16384);
                const latest = await client.readOutput(target.id, replay.latestSeq);
                if (latest.incarnation !== replay.incarnation || latest.generation !== replay.generation) break;
                if (latest.latestSeq !== replay.latestSeq) continue;
                capture = screen;
                break;
              }
            } catch {
              capture = undefined;
            }
            const guard = guardPaneBeforeAutomatedInput(
              capture,
              profile,
              "cli-input",
            );
            const draft = detectComposerDraft(capture, profile === "agent" ? undefined : profile);
            if (capture !== undefined && (guard.ok || !guard.modal) &&
                (draft === "occupied" || (requireClear && draft !== "clear"))) {
              emit({ outcome: "deferred", guard: "draft" });
              return 0;
            }
            if (!guard.ok) {
              emit({
                outcome: guard.outcome === "blocked" ? "failed" : "deferred",
                guard: guard.modal ? "modal" : capture === undefined ? "capture-unavailable" : "pane-not-ready",
                reason: guard.reason,
                ...(guard.modal?.code ? { code: guard.modal.code } : {}),
              });
              return 0;
            }
          }
          // One validated text line plus one submit CR: no bracketed-paste or
          // embedded controls can turn this into multiple terminal actions.
          await client.write(lease, `${text}\r`);
        } finally {
          await client.releaseController(lease).catch(() => {});
        }
      } finally {
        client.close();
      }
      emit({ outcome: "driven" });
      return 0;
    }
    case "write":
    case "paste": {
      const id = required(parsed, "id");
      const { client } = await owningClient(parsed, id, true);
      const text = Buffer.from(required(parsed, "b64"), "base64").toString("utf8");
      await withController(client, id, async (lease) => {
        if (parsed.op === "paste") {
          // Bracketed paste: the TUI receives ONE block (tmux paste-buffer -p twin).
          await client.write(lease, `[200~${text}[201~`);
        } else {
          await client.write(lease, text);
        }
      });
      client.close();
      emit({ ok: true });
      return 0;
    }
    case "enter": {
      const { client } = await owningClient(parsed, required(parsed, "id"), true);
      await withController(client, required(parsed, "id"), (lease) =>
        client.write(lease, "\r"),
      );
      client.close();
      emit({ ok: true });
      return 0;
    }
    case "capture": {
      const { client } = await owningClient(parsed, required(parsed, "id"));
      const raw = await readAll(client, required(parsed, "id"));
      client.close();
      const budget = Number(parsed.flags.get("bytes") ?? 16384);
      // Cutting/stripping the stream first loses cursor positioning, joins
      // words and retains erased startup/modal text. Inspect the drawn screen.
      emit({ text: (await renderTerminalScreen(raw)).slice(-budget) });
      return 0;
    }
    case "capture-since": {
      const id = required(parsed, "id");
      const afterSeq = Number(parsed.flags.get("after-seq") ?? 0);
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) {
        throw new Error(`invalid after-seq: ${parsed.flags.get("after-seq")}`);
      }
      const { client } = await owningClient(parsed, id);
      const replay = await client.readOutput(id, afterSeq);
      const state = replay.state ?? (await client.state(id));
      client.close();
      const raw = replay.chunks.map((chunk) => chunk.data).join("");
      const budget = Number(parsed.flags.get("bytes") ?? 16384);
      const lastLineOnly = parsed.flags.get("format") === "last-line";
      const screen = lastLineOnly
        ? (raw ? await renderTerminalLastLine(raw, Boolean(replay.gap)) : "")
        : (raw ? await renderTerminalScreen(raw) : "");
      emit({
        text: lastLineOnly ? screen : screen.slice(-budget),
        ...(lastLineOnly && replay.gap ? { gap: true } : {}),
        latestSeq: replay.latestSeq,
        status: state.status,
        pid: state.pid,
        generation: state.generation,
        incarnation: state.incarnation,
      });
      return 0;
    }
    case "pid": {
      const { client } = await owningClient(parsed, required(parsed, "id"));
      const state = await client.state(required(parsed, "id"));
      client.close();
      emit({ pid: state.pid, status: state.status });
      return 0;
    }
    case "resize": {
      const id = required(parsed, "id");
      const { client } = await owningClient(parsed, id, true);
      await withController(client, id, lease => client.resize(lease, Number(required(parsed, "cols")), Number(required(parsed, "rows"))));
      emit({ ok: true });
      return 0;
    }
    case "stop":
    case "kill":
    case "stop-if-incarnation":
    case "kill-if-incarnation": {
      const id = required(parsed, "id");
      const { client } = await owningClient(parsed, id);
      const signal = parsed.flags.get("signal") ?? "SIGTERM";
      if (signal !== "SIGTERM" && signal !== "SIGKILL" && signal !== "SIGINT" && signal !== "SIGHUP") {
        throw new Error(`unsupported signal: ${signal}`);
      }
      const before = await client.state(id);
      const fenced = parsed.op.endsWith("-if-incarnation");
      const generation = fenced ? required(parsed, "generation") : before.generation;
      const incarnation = fenced ? required(parsed, "incarnation") : before.incarnation;
      if (before.generation !== generation) {
        appendCrashLog("cli", { event: "refusal", sessionId: id, instanceId: generation, reason: "stale-terminal-host-generation" });
        throw new Error("stale terminal host generation");
      }
      if (before.incarnation !== incarnation) {
        appendCrashLog("cli", { event: "refusal", sessionId: id, instanceId: generation, reason: "stale-terminal-session-incarnation" });
        throw new Error("stale terminal session incarnation");
      }
      if (before.status !== "exited") {
        await client.stopIfIncarnation(
          id,
          generation,
          incarnation,
          signal,
        );
        const deadline = Date.now() + 4_000;
        for (;;) {
          const state = await client.state(id);
          if (state.status === "exited") break;
          if (Date.now() >= deadline) {
            // Escalation stays fenced to the SAME preflight incarnation. If a
            // same-name replacement appeared, the host refuses instead of
            // killing it.
            await client.stopIfIncarnation(
              id,
              generation,
              incarnation,
              "SIGKILL",
            );
            await delay(300);
            break;
          }
          await delay(100);
        }
      }
      const after = await client.state(id);
      client.close();
      if (after.generation !== generation || after.incarnation !== incarnation) {
        appendCrashLog("cli", { event: "refusal", sessionId: id, instanceId: generation, reason: "incarnation-changed-while-stopping" });
        throw new Error("native session changed incarnation while stopping; replacement was not stopped");
      }
      if (after.status !== "exited") {
        appendCrashLog("cli", { event: "exit", sessionId: id, instanceId: generation, reason: "kill-escalation-failed", detail: `status=${after.status}` });
        throw new Error(`native session ${id} pid=${after.pid} did not exit after ${signal} and SIGKILL (status=${after.status})`);
      }
      appendCrashLog("cli", { event: "sessionExit", sessionId: id, instanceId: generation, reason: `killed-${signal}`, signal });
      emit(after);
      return 0;
    }
    case "respawn-if-incarnation": {
      const id = required(parsed, "id");
      const generation = required(parsed, "generation");
      const incarnation = required(parsed, "incarnation");
      const cwd = required(parsed, "cwd");
      const signal = parsed.flags.get("signal") ?? "SIGTERM";
      if (signal !== "SIGTERM" && signal !== "SIGKILL" && signal !== "SIGINT" && signal !== "SIGHUP") {
        throw new Error(`unsupported signal: ${signal}`);
      }
      const rawTimeout = parsed.flags.get("timeout-ms");
      const timeoutMs = rawTimeout === undefined ? undefined : Number(rawTimeout);
      if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) {
        throw new Error(`invalid timeout-ms: ${rawTimeout}`);
      }
      const envFile = parsed.flags.get("env-file");
      const env = envFile !== undefined
        ? (JSON.parse(readFileSync(envFile, "utf8")) as Record<string, string>)
        : Object.fromEntries(
            Object.entries(process.env).filter(
              (entry): entry is [string, string] => entry[1] !== undefined,
            ),
          );
      if (parsed.command.length === 0) throw new Error("respawn-if-incarnation requires -- command");
      const owner = await owningClient(parsed, id);
      const { client } = owner;
      try {
        const ping = await client.ping();
        if (ping.softRespawn !== true) {
          appendCrashLog("cli", {
            event: "refusal",
            sessionId: id,
            instanceId: ping.generation,
            reason: "host-soft-restart-unsupported",
            detail: owner.socketPath,
          });
          emit({
            code: "host-soft-restart-unsupported",
            id,
            generation: ping.generation,
            socketPath: owner.socketPath,
          });
          return 1;
        }
        const before = await client.state(id);
        if (before.generation !== generation) {
          appendCrashLog("cli", { event: "refusal", sessionId: id, instanceId: generation, reason: "stale-terminal-host-generation" });
          throw new Error("stale terminal host generation");
        }
        if (before.incarnation !== incarnation) {
          appendCrashLog("cli", { event: "refusal", sessionId: id, instanceId: generation, reason: "stale-terminal-session-incarnation" });
          throw new Error("stale terminal session incarnation");
        }
        await refreshInteractiveDisplayEnv(env, parsed.flags.get("refresh-display-env") === "true");
        checkDeadline();
        const after = await client.respawnIfIncarnation({
          id,
          generation,
          incarnation,
          command: parsed.command[0]!,
          args: parsed.command.slice(1),
          cwd,
          env,
          signal,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        emit({ ...after, socketPath: owner.socketPath });
        return 0;
      } catch (error) {
        if (
          error instanceof NativeTerminalRemoteError &&
          error.code === "invalid-request" &&
          /unknown terminal operation/i.test(error.message)
        ) {
          appendCrashLog("cli", {
            event: "refusal",
            sessionId: id,
            instanceId: generation,
            reason: "host-soft-restart-unsupported",
            detail: owner.socketPath,
          });
          emit({
            code: "host-soft-restart-unsupported",
            id,
            generation,
            socketPath: owner.socketPath,
          });
          return 1;
        }
        throw error;
      } finally {
        client.close();
      }
    }
    case "attach": {
      const id = required(parsed, "id");
      let owner: Awaited<ReturnType<typeof owningClient>>;
      try {
        owner = await owningClient(parsed, id, true);
      } catch (error) {
        const refusal = error instanceof NativeOwnerError ? error.refusal : undefined;
        appendCrashLog("attach", { event: "refusal", sessionId: id, reason: refusal?.code ?? "owner-unproven", detail: refusal?.reason });
        throw error;
      }
      owner.client.close();
      // Reconnects retain this owner for the entire interactive operation.
      return runAttach(id, defaultAttachRuntime(owner.socketPath), {
        takeover: parsed.flags.get("takeover") === "true",
        expectedSession: owner.session,
      });
    }
    case "station": {
      // Internal entry of `h2a restore --station` (no new CLI verb).
      const statePath = parsed.flags.get("state-file");
      const group = parsed.flags.get("group");
      const lazy = parsed.flags.get("lazy") === "true";
      const forceGateway = parsed.flags.get("force-gateway");
      let tty = "not-a-tty";
      try { tty = readlinkSync("/proc/self/fd/0"); } catch { /* Non-Linux terminal. */ }
      return runStation(defaultStationRuntime(parsed.flags.get("socket")), {
        createStatusBar: (id) => createNativeStatusBar(id, process.stdout, () => Date.now()),
        ...(statePath ? { statePath } : {}),
        ...(group !== undefined ? { group } : {}),
        ...(lazy ? { lazy: true as const } : {}),
        ...(forceGateway === "gateway" || forceGateway === "direct" ? { forceGateway } : {}),
        // L5: bounded legacy-tmux probe once after the first paint (deferred
        // display, zero takeover). Unit tests omit it (no tmux touch).
        legacyTmuxProbe: true,
        tty,
      });
    }
    case "host-stop": {
      let client: NativeTerminalClient;
      try {
        client = await connectExisting(socketPath);
      } catch {
        emit({ ok: true, note: "host was not running" });
        return 0;
      }
      const ping = await client.ping();
      client.close();
      process.kill(ping.hostPid, "SIGTERM");
      emit({ ok: true, hostPid: ping.hostPid });
      return 0;
    }
    default:
      throw new Error(`unknown native terminal operation: ${parsed.op}`);
  }
}

function isEntryPoint(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return dirname(fileURLToPath(import.meta.url)) === dirname(argv1)
      ? import.meta.url === new URL(`file://${argv1}`).href
      : false;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  installCrashHandlers("cli");
  runNativeTerminalOp(process.argv)
    .then(
      (code) => {
        process.exitCode = code;
      },
      (error: unknown) => {
        if (error instanceof NativeOwnerError) emitResult(error.refusal);
        process.stderr.write(
          `[h2a-native-op] ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exitCode = 1;
      },
    )
    .finally(() => {
      closeAllNativeTerminalOpClients();
      // ARCH.md §1 L3.4: after station teardown finishes (TTY restored, active
      // leases released, links closed), do not let detached background refresh
      // probes keep the exiting station process alive past the <= 500 ms budget.
      if (process.argv[2] === "station") {
        setImmediate(() => process.exit(typeof process.exitCode === "number" ? process.exitCode : 0));
      }
    });
}

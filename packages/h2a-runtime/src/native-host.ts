import { providerLaunch } from "./provider-evidence.js";
import { assertWorkPath, scopedMkdtemp, scopedLaunchEnv } from "./scoped-temp.mjs";
/**
 * Native-PTY-backed session management — the tmux.ts twin for sessions hosted
 * by the native terminal host (native-terminal/*) instead of a tmux server.
 *
 * Most verbs are synchronous and tmux-shaped, bridging the socket protocol
 * through native-terminal/op.js. The async run action uses that same operation
 * in-process for its name proof and single-shot launch, avoiding repeated Node
 * bootstrap during concurrent restores. The native host process itself is
 * the long-lived "server" (the tmux-server twin): it is spawned on first use,
 * survives CLI exits, and owns every PTY.
 *
 * Sessions reuse the h2a-<slug> naming contract from tmux.ts so slugs,
 * addressing and registry entries stay uniform across hosts.
 */
import { spawnSync } from "node:child_process";
import { sanitizeEnvJson, type MaterializedSeat } from "./cli-seat-materialization.js";
import type { LaneCredentialInjection } from "./lane-account-adapters.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { nativePtyRequirements } from "./pty.js";
import {
  HEADLESS_TERMINAL_SIZE,
  buildLocalWrapperCommand,
  headlessCommand,
  interactiveExitRecordDir,
  localRelaunchCommand,
  localSessionName,
  procReaderDeps,
  slugify,
  stampDirectRoutingScrub,
  createStructuredReadinessChallenge,
  cleanupStructuredReadinessChallenge,
  probeStructuredReadiness,
  type StructuredReadinessFailure,
} from "./tmux.js";
import { readProcessTreeCpuMs, readWorkerPid, parseProcStat } from "./proc-cpu.js";
import { nativeAgentPid, type NativeLaunchForeground } from "./native-agent-presence.js";
import { applicationForeground, type NativePaneStopFence } from "./native-terminal/protocol.js";
import type { NativeTerminalClient } from "./native-terminal/client.js";
import type { NativeTerminalSessionState } from "./native-terminal/host.js";
import { writeNativeExitTail } from "./native-terminal/exit-tail.js";
import { coerceRegistryTool, finalizeOwnerStopIntent, recordOwnerStopIntent, type OwnerStopTarget } from "./registry.js";
import {
  detectHostModal,
  paneHasBlockingActivity,
  paneIsReady,
  sleepSync,
  type HostModal,
  type PromptDeliveryDeps,
} from "./prompt-delivery.js";
import { SESSION_CLASS_ENV, type SessionClass } from "./session-class.js";
import { scrubCallerSessionEnv } from "./caller-session-env.js";
import { withAttachTerminalRecovery } from "./native-terminal/attach-recovery.js";
import { appendCrashLog, redactCrashText } from "./crash-log.js";
import { recordInjectionBestEffort } from "./injection-ledger.js";
import {
  classifyCliCommand,
  OnboardingLaunchError,
  safeRealpath,
  withAgyStartQueueAsync,
  withAgyStartQueueSync,
  type MemorySliceFailureCode,
  type OnboardingFailureCode,
  type StartQueueFailureCode,
  type StructuredLaunchPhase,
} from "./onboarding-core.js";

const OP_TIMEOUT_MS = 15_000;
const H2A_NATIVE_TARGET_SESSION_ENV = "H2A_NATIVE_TARGET_SESSION";

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isNonWorldWritableExecutable(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || (st.mode & 0o002) !== 0) return false;
    accessSync(filePath, constants.X_OK);
    const real = realpathSync(filePath);
    const realSt = statSync(real);
    return realSt.isFile() && (realSt.mode & 0o002) === 0;
  } catch {
    return false;
  }
}

function isSafeBinDirectory(dirPath: string, requireOwned = false): boolean {
  if (!dirPath || !isAbsolute(dirPath)) return false;
  try {
    const st = statSync(dirPath);
    if (!st.isDirectory() || (st.mode & 0o002) !== 0) return false;
    if (requireOwned && typeof process.getuid === "function") {
      const uid = process.getuid();
      if (st.uid !== uid && st.uid !== 0) return false;
    }
    const real = realpathSync(dirPath);
    const realSt = statSync(real);
    if (!realSt.isDirectory() || (realSt.mode & 0o002) !== 0) return false;
    if (requireOwned && typeof process.getuid === "function") {
      const uid = process.getuid();
      if (realSt.uid !== uid && realSt.uid !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function prefixBinDirFromInstalledPath(filePath: string): string | undefined {
  try {
    const real = realpathSync(filePath);
    const match =
      real.match(/^(.*)\/lib\/node_modules\/@sentropic\/(?:h2a|h2a-runtime)(?:\/|$)/) ??
      real.match(/^(.*)\/h2a-managed\/\d+\/images\/[0-9a-f]{64}(?:\/|$)/);
    return match?.[1] ? join(match[1], "bin") : undefined;
  } catch {
    return undefined;
  }
}

function hasExecutableOnPath(pathValue: string | undefined, binaryName: string): boolean {
  if (!pathValue) return false;
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!dir || !isAbsolute(dir)) continue;
    if (isNonWorldWritableExecutable(join(dir, binaryName))) return true;
  }
  return false;
}

export interface ResolveRunningH2aBinDirOptions {
  argv1?: string | undefined;
  moduleUrl?: string;
  execPath?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * Locate the bin directory containing the `h2a` executable corresponding to
 * this running process (so Claude SessionStart/SessionEnd hooks and in-session
 * `h2a` calls resolve `h2a` even when the parent daemon / MCP server runs with
 * a narrowed PATH that omits `~/.npm-global/bin`).
 */
export function resolveRunningH2aBinDir(
  options: ResolveRunningH2aBinDirOptions = {},
): string | undefined {
  const argv1 = options.argv1 !== undefined ? options.argv1 : process.argv[1];
  const moduleUrl = options.moduleUrl ?? import.meta.url;
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;

  const candidates: Array<{ dir: string; requireOwned: boolean }> = [];
  if (argv1 && argv1.trim().length > 0) {
    const resolvedArgv1 = resolve(argv1);
    if (basename(resolvedArgv1) === "h2a") {
      candidates.push({ dir: dirname(resolvedArgv1), requireOwned: false });
    }
    const prefixBin = prefixBinDirFromInstalledPath(resolvedArgv1);
    if (prefixBin) candidates.push({ dir: prefixBin, requireOwned: false });
  }
  try {
    const modulePath = fileURLToPath(moduleUrl);
    const prefixBin = prefixBinDirFromInstalledPath(modulePath);
    if (prefixBin) candidates.push({ dir: prefixBin, requireOwned: false });
  } catch {
    /* ignore non-file URL */
  }
  if (execPath && isAbsolute(execPath)) {
    candidates.push({ dir: dirname(execPath), requireOwned: false });
  }
  const h2aPrefix = env["H2A_PREFIX"]?.trim();
  if (h2aPrefix && isAbsolute(h2aPrefix)) {
    candidates.push({ dir: join(h2aPrefix, "bin"), requireOwned: false });
  }
  const npmPrefix = env["NPM_CONFIG_PREFIX"]?.trim();
  if (npmPrefix && isAbsolute(npmPrefix)) {
    candidates.push({ dir: join(npmPrefix, "bin"), requireOwned: false });
  }
  const home = env["HOME"]?.trim();
  if (home && isAbsolute(home)) {
    candidates.push(
      { dir: join(home, ".local", "share", "h2a", "upgrade", "current", "bin"), requireOwned: true },
      { dir: join(home, ".npm-global", "bin"), requireOwned: true },
      { dir: join(home, ".local", "bin"), requireOwned: true },
      { dir: join(home, ".local", "share", "pnpm"), requireOwned: true },
    );
  }

  const seen = new Set<string>();
  for (const { dir, requireOwned } of candidates) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    if (isSafeBinDirectory(dir, requireOwned) && isNonWorldWritableExecutable(join(dir, "h2a"))) {
      return dir;
    }
  }
  return undefined;
}

/**
 * Ensure the child PTY environment's `PATH` can resolve `h2a` (and `node` for
 * `#!/usr/bin/env node`) when the launcher's `PATH` lacks the installed `h2a`
 * bin directory. Appends (never prepends) so user/test PATH entries keep
 * precedence.
 */
export function ensureH2aBinOnPath(
  env: Record<string, string>,
  options: Omit<ResolveRunningH2aBinDirOptions, "env"> = {},
): Record<string, string> {
  if (hasExecutableOnPath(env["PATH"], "h2a")) return env;
  const h2aBinDir = resolveRunningH2aBinDir({ ...options, env });
  if (!h2aBinDir) return env;
  const parts = (env["PATH"] ?? "").split(delimiter).filter((entry) => entry.length > 0);
  if (!parts.includes(h2aBinDir)) {
    parts.push(h2aBinDir);
  }
  env["PATH"] = parts.join(delimiter);
  const execPath = options.execPath ?? process.execPath;
  if (!hasExecutableOnPath(env["PATH"], "node") && execPath && isAbsolute(execPath)) {
    const execDir = dirname(execPath);
    if (isExecutableFile(join(execDir, "node")) && !parts.includes(execDir)) {
      parts.push(execDir);
      env["PATH"] = parts.join(delimiter);
    }
  }
  return env;
}

export type SessionHostKind = "native" | "local-tmux";

/**
 * Which host runs a NEW session's terminal. The native PTY host is the
 * default; `--tmux` (per command) or H2A_SESSION_HOST=tmux (fleet-wide safety
 * valve) selects tmux. Existing sessions are NEVER re-routed here — verbs that
 * act on a recorded session honor its registry kind instead.
 */
export function resolveSessionHostKind(
  opts: { readonly tmux?: boolean },
  env: Readonly<Record<string, string | undefined>> = process.env,
): SessionHostKind {
  if (opts.tmux === true) return "local-tmux";
  if ((env["H2A_SESSION_HOST"] ?? "").toLowerCase() === "tmux") {
    return "local-tmux";
  }
  return "native";
}

/** Companion native session that hosts the h2a MCP sidecar for `name`. */
export function nativeSidecarName(name: string): string {
  return `${name}.h2a`;
}

export type NativeSessionState = {
  readonly socketPath?: string;
  readonly id: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly pid: number;
  readonly status: "running" | "stopping" | "exited";
  readonly latestSeq?: number;
  readonly exit: { readonly exitCode: number; readonly signal?: number } | null;
  /**
   * Controller-visibility bit (never the controller's identity): true when an
   * exclusive input controller is attached. OPTIONAL because an older running
   * host does not report it — consumers must treat absence as an UNKNOWN view
   * and fail closed (report, don't relaunch), never as "uncontrolled".
   */
  readonly controlled?: boolean;
} & Partial<import("./native-terminal/protocol.js").ApplicationForeground>;

const providerForeground = (state: NativeSessionState) => (timeoutMs: number): NativeLaunchForeground => {
  if (state.applicationFacet === "cli" || !state.incarnation) return state;
  const fresh = decodeNativeStateProbe(runOp(["probe", "--id", state.id], { allowFailure: true, socketPath: state.socketPath, timeoutMs }));
  return fresh.state === "found" && fresh.session.pid === state.pid && fresh.session.generation === state.generation &&
    fresh.session.incarnation === state.incarnation ? fresh.session : state;
};
export type NativeStartResult = {
  readonly name: string;
  readonly slug: string;
  /** The pty LEADER pid — the launch wrapper, NOT the agent (see nativeAgentPid). */
  readonly pid: number;
  /**
   * The pid a registry row may record as the session's AGENT, when this launch
   * could prove one. The leader is the `LOCAL_WRAPPER` bash, which `exec`s the
   * login shell in the same pid and start-time, so recording it makes an empty
   * pty read as a live agent to every pid-based guard.
   */
  readonly agentPid?: number;
  /** The application foreground the host published at creation (facet proof). */
  readonly foreground?: NativeLaunchForeground;
} & Partial<NativeParentReceipt>;

type NativeParentReceipt = Pick<NativeLaunchOwnership, "socketPath" | "generation" | "incarnation">;

function nativeParentReceipt({ socketPath, generation, incarnation }: Partial<NativeParentReceipt>): NativeParentReceipt | undefined {
  if (typeof socketPath === "string" && socketPath && typeof generation === "string" && generation &&
      typeof incarnation === "string" && incarnation) {
    return { socketPath, generation, incarnation };
  }
}

function opEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const sibling = join(here, "native-terminal", "op.js");
  if (existsSync(sibling)) return sibling;
  // Under vitest this module executes from src/, where only op.ts lives — the
  // runnable entrypoint is the COMPILED twin in dist/. Production always runs
  // from dist/ and takes the first branch (its sibling op.js exists), so this
  // fallback is reachable only from a src/ execution context. When neither
  // exists, return the sibling path so the spawn fails with the same loud
  // MODULE_NOT_FOUND as before (an unbuilt tree must not fail silently).
  if (basename(here) === "src") {
    const built = join(dirname(here), "dist", "native-terminal", "op.js");
    if (existsSync(built)) return built;
  }
  return sibling;
}

/** node-pty loadable + containment binaries present. Pure preflight. */
export function nativeHostAvailable():
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string } {
  return nativePtyRequirements();
}

function decodeStructuredOnboardingError(payload: unknown): OnboardingLaunchError | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const p = payload as Record<string, unknown>;
  const phase = p.phase;
  const code = p.code;
  if (
    typeof code === "string" &&
    (phase === "onboarding" || phase === "start-queue" || phase === "memory-slice")
  ) {
    return new OnboardingLaunchError({
      code: code as OnboardingFailureCode | StartQueueFailureCode | MemorySliceFailureCode,
      phase: phase as StructuredLaunchPhase,
      message: typeof p.error === "string" ? p.error : typeof p.reason === "string" ? p.reason : code,
      ...(typeof p.hint === "string" ? { hint: p.hint } : {}),
      ...(typeof p.retrySafe === "boolean" ? { retrySafe: p.retrySafe } : {}),
    });
  }
  return undefined;
}

function runOp(
  args: ReadonlyArray<string>,
  options: { allowFailure?: boolean; onCreateAttempt?: (() => void) | undefined; socketPath?: string | undefined; timeoutMs?: number | undefined } = {},
): { status: number | null; payload: unknown } {
  const cwdIndex = args[0] === "create" || args[0] === "respawn" ? args.indexOf("--cwd") : -1;
  const cwd = (cwdIndex < 0 ? undefined : args[cwdIndex + 1]) ?? process.cwd();
  const env = { ...process.env, ...scopedLaunchEnv(process.env, cwd, "native-client") };
  options.onCreateAttempt?.();
  const r = spawnSync(process.execPath, [opEntryPath(), ...args, ...(options.socketPath ? ["--socket", options.socketPath] : [])], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs ?? OP_TIMEOUT_MS,
    env,
  });
  if (r.error) {
    // The op child never started: a startup failure, not a child exit.
    appendCrashLog("cli", { event: "startupError", reason: `op:${args[0] ?? "unknown"}`, detail: r.error.message });
    throw new Error(
      `native host operation ${args.join(" ")} failed: ${r.error.message}`,
      { cause: r.error },
    );
  }
  // A null status means the child never exited with a code (killed by a
  // signal, OOM, timeout): record the signal and omit exitCode rather than
  // inventing one. Callers compare `status === 0`, which stays false here.
  const status = r.status;
  const signal = typeof r.signal === "string" && r.signal.length > 0 ? r.signal : undefined;
  let payload: unknown;
  const stdout = (r.stdout ?? "").trim();
  if (stdout.length > 0) {
    try {
      payload = JSON.parse(stdout.split("\n").pop()!);
    } catch {
      payload = undefined;
    }
  }
  if (status !== 0 && options.allowFailure !== true) {
    const onboardingErr = decodeStructuredOnboardingError(payload);
    if (onboardingErr) {
      appendCrashLog("cli", { event: "refusal", reason: onboardingErr.code, detail: onboardingErr.message });
      throw onboardingErr;
    }
    const diagnostic = payload as ConstructorParameters<typeof NativeLaunchAdmissionError>[0] | undefined;
    if (args[0] === "ensure-host" && diagnostic?.code === "native-inventory-unknown") {
      appendCrashLog("cli", { event: "refusal", reason: diagnostic.code, detail: `ensure-host refused (${args[0]})` });
      throw new NativeLaunchAdmissionError(diagnostic);
    }
    const detail = (r.stderr ?? "").trim() || (r.stdout ?? "").trim() || (signal ? `killed by ${signal}` : "");
    appendCrashLog("cli", {
      event: "childExit",
      reason: `op:${args[0] ?? "unknown"}`,
      ...(status !== null ? { exitCode: status } : {}),
      ...(signal ? { signal } : {}),
      ...(detail ? { detail } : {}),
    });
    throw new Error(`native host operation ${args[0]} failed: ${detail}`);
  }
  return { status, payload };
}

/** The async run path already loaded these modules for its name proof. Keep
 * the one-shot operation's 15 s deadline without bootstrapping another Node.
 * An abort closes pending RPCs and is checked before the create request. */
async function runOpAsync(args: ReadonlyArray<string>, onCreateAttempt?: () => void): Promise<unknown> {
  const { runNativeTerminalOp, closeAllNativeTerminalOpClients } = await import("./native-terminal/op.js");
  const controller = new AbortController();
  const deadline = Date.now() + OP_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(new Error(`native host operation ${args[0]} timed out after ${OP_TIMEOUT_MS}ms`)), OP_TIMEOUT_MS);
  let payload: unknown;
  let abort: () => void = () => {};
  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => { closeAllNativeTerminalOpClients(); reject(controller.signal.reason); };
      controller.signal.addEventListener("abort", abort, { once: true });
    });
    onCreateAttempt?.();
    const operation = runNativeTerminalOp([process.execPath, opEntryPath(), ...args], value => { payload = value; }, controller.signal, deadline)
      .finally(closeAllNativeTerminalOpClients);
    const status = await Promise.race([operation, aborted]);
    if (status !== 0) throw new Error(`native host operation ${args[0]} exited ${status}`);
    return payload;
  } catch (error) {
    appendCrashLog("cli", { event: "startupError", reason: `op:${args[0]}`, detail: String(error) });
    throw error;
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", abort);
    closeAllNativeTerminalOpClients();
  }
}

/** Spawn-or-adopt the per-user host; returns its identity. */
export function ensureNativeHost(options: { fenced?: boolean } = {}): { hostPid: number; socketPath: string; generation: string; launchFence: boolean; hostIsolated?: boolean } {
  const { payload } = runOp(["ensure-host", ...(options.fenced ? ["--fenced", "true"] : [])]);
  const record = payload as { hostPid?: number; socketPath?: string; generation?: string; launchFence?: boolean; hostIsolated?: boolean } | undefined;
  if (!record || typeof record.hostPid !== "number" || typeof record.socketPath !== "string" || typeof record.generation !== "string") {
    throw new Error("native host did not report a valid identity");
  }
  return { hostPid: record.hostPid, socketPath: record.socketPath, generation: record.generation, launchFence: record.launchFence === true, hostIsolated: record.hostIsolated === true };
}

export type NativeLaunchOwnership = { name: string; generation: string; incarnation: string; socketPath: string };

/** Certified pre-create refusal. It cannot erase an earlier component create. */
export class NativeLaunchAdmissionError extends Error {
  constructor(readonly diagnostic: { code: "native-name-collision" | "native-inventory-unknown"; id?: string; socketPath?: string; hosts?: unknown }) {
    super(`Launch refused before creation: ${diagnostic.code}${diagnostic.id ? ` (${diagnostic.id})` : ""}. No session was created by this attempt.${diagnostic.code === "native-inventory-unknown" ? ` Endpoints: ${JSON.stringify(diagnostic.hosts)}. Inspect endpoint permissions and the owning process identity, restore probe access, then retry; do not remove sockets or locks while ownership is unproven.` : ""}`);
  }
  toRunFailure(launchId: string) {
    return { kind: "h2a.run.failure", version: 1, state: "not-started", launchId,
      phase: "admission", creationAttempted: false, retrySafe: true, ...this.diagnostic };
  }
}

function admitNativeCreation(name: string, sidecar?: string, launchSocket?: string): void {
  const { payload } = runOp(["admit", "--id", name, ...(sidecar ? ["--sidecar", sidecar] : []),
    ...(launchSocket ? ["--launch-socket", launchSocket] : [])]);
  const diagnostic = payload as { admitted?: boolean; code?: "native-name-collision" | "native-inventory-unknown" } | undefined;
  if (diagnostic?.admitted === true) return;
  appendCrashLog("cli", { event: "refusal", sessionId: name, reason: diagnostic?.code ?? "native-inventory-unknown", detail: "launch refused before creation" });
  throw new NativeLaunchAdmissionError(diagnostic?.code ? diagnostic as ConstructorParameters<typeof NativeLaunchAdmissionError>[0]
    : { code: "native-inventory-unknown" });
}

export type NativeHostCapabilityFailure = {
  kind: "h2a.run.failure";
  version: 1;
  state: "not-started";
  code: "native-host-capability-mismatch";
  launchId: string;
  phase: "host-selection";
  creationAttempted: false;
  retrySafe: true;
  missingCapabilities: ["launchFence"];
  host: { socketPath: string; generation: string; hostPid: number };
  recovery: { action: "select-compatible-generation"; automaticRetry: false };
};

/** Evidence for this component only; callers must rule out earlier creates. */
export class NativeHostCapabilityMismatchError extends Error {
  constructor(readonly host: NativeHostCapabilityFailure["host"]) {
    super(`Launch refused before creation: host ${host.generation} on ${host.socketPath} does not provide launchFence. ` +
      "No session was created by this attempt. Its existing sessions remain active. " +
      "Use automatic generation selection with the corrected runtime; if this socket was explicitly imposed, " +
      "remove that constraint only for the new launch. No restart of the existing host is necessary.");
    this.name = "NativeHostCapabilityMismatchError";
  }

  toRunFailure(launchId: string): NativeHostCapabilityFailure {
    return {
      kind: "h2a.run.failure", version: 1, state: "not-started",
      code: "native-host-capability-mismatch", launchId, phase: "host-selection",
      creationAttempted: false, retrySafe: true, missingCapabilities: ["launchFence"],
      host: this.host, recovery: { action: "select-compatible-generation", automaticRetry: false },
    };
  }
}

export function preflightNativeLaunch(name: string, sidecar = nativeSidecarName(name), ownerSocket?: string): ReturnType<typeof ensureNativeHost> {
  const selected = ownerSocket ? runOp(["ensure-host"], { socketPath: ownerSocket }).payload as ReturnType<typeof ensureNativeHost>
    : ensureNativeHost({ fenced: true });
  const { launchFence, hostPid, socketPath, generation } = selected;
  if (!launchFence) {
    appendCrashLog("cli", { event: "refusal", sessionId: name, instanceId: generation, reason: "native-host-capability-mismatch", detail: socketPath });
    throw new NativeHostCapabilityMismatchError({ generation, hostPid, socketPath });
  }
  admitNativeCreation(name, sidecar, socketPath);
  return selected;
}

function prepareNativeOwnership(name: string, beforeCreate?: (value: NativeLaunchOwnership) => void, sidecar?: string, ownerSocket?: string) {
  const selected = sidecar !== undefined ? preflightNativeLaunch(name, sidecar, ownerSocket)
    : ownerSocket ? runOp(["ensure-host"], { socketPath: ownerSocket }).payload as ReturnType<typeof ensureNativeHost>
    : ensureNativeHost({ fenced: true });
  const { generation, launchFence, hostPid, socketPath } = selected;
  if (!launchFence) {
    appendCrashLog("cli", { event: "refusal", sessionId: name, instanceId: generation, reason: "native-host-capability-mismatch", detail: socketPath });
    throw new NativeHostCapabilityMismatchError({ generation, hostPid, socketPath });
  }
  if (sidecar === undefined) admitNativeCreation(name, undefined, socketPath);
  const incarnation = randomUUID();
  beforeCreate?.({ name, generation, incarnation, socketPath });
  return { socketPath, args: ["--socket", socketPath, "--generation", generation, "--incarnation", incarnation,
    ...(sidecar ? ["--sidecar", sidecar] : [])] };
}

export function listNativeSessions(): ReadonlyArray<NativeSessionState> & { readonly complete?: boolean } {
  const { payload } = runOp(["list"]);
  const record = payload as { sessions?: ReadonlyArray<NativeSessionState>; complete?: boolean } | undefined;
  return Object.assign([...(record?.sessions ?? [])], { complete: record?.complete === true });
}

/**
 * 3-state session probe (F2). The lie this type removes: a failed `state` op
 * used to flatten into `undefined`/`alive=false` — indistinguishable from a
 * PROVEN dead/absent session, which let destructive acts read an op failure
 * as a death certificate. The states:
 *  - "found": a reachable host answered with the session's state;
 *  - "absent": POSITIVE proof of absence — a reachable host does not know
 *    the session across every known reachable endpoint;
 *  - "unknown": the op failed (spawn error, timeout, protocol failure) —
 *    NEVER proof of death without the endpoint's independent identity proof;
 *    destructive callers must fail closed on it.
 * The classification happens IN-BAND in the `probe` op (op.ts), where the
 * error codes live — never by parsing a generic failure on this side.
 */
export type NativeStateProbe =
  | { readonly state: "found"; readonly session: NativeSessionState }
  | { readonly state: "absent" }
  | { readonly state: "unknown"; readonly reason: string; readonly code?: "ambiguous-owner"; readonly sockets?: readonly string[] };

export function nativeSessionState(name: string, socketPath?: string, requireComplete = false): NativeStateProbe {
  let result: { status: number | null; payload: unknown };
  try {
    result = runOp(["probe", "--id", name, ...(requireComplete ? ["--require-complete", "true"] : [])],
      { allowFailure: true, socketPath });
  } catch (error) {
    // Spawn-level failure (timeout, ENOMEM, …): nothing was proven.
    return {
      state: "unknown",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  return decodeNativeStateProbe(result);
}

/** The run action is already async. Avoid another Node bootstrap for its
 * name probe while preserving exactly the one-shot probe's identity checks. */
export async function nativeSessionStateAsync(name: string, ensureHost = false): Promise<NativeStateProbe> {
  try {
    const { probeNativeSession } = await import("./native-terminal/op.js");
    return decodeNativeStateProbe({ status: 0, payload: await probeNativeSession(name, undefined, ensureHost) });
  } catch (error) {
    return { state: "unknown", reason: error instanceof Error ? error.message : String(error) };
  }
}

function decodeNativeStateProbe(result: { status: number | null; payload: unknown }): NativeStateProbe {
  const record = result.payload as
    | { verdict?: string; state?: NativeSessionState; reason?: string; code?: string; sockets?: string[] }
    | undefined;
  if (result.status !== 0 || record === undefined) {
    return { state: "unknown", reason: "native probe op returned no verdict" };
  }
  if ((record.verdict === "live" || record.verdict === "dead") && record.state) {
    return { state: "found", session: record.state };
  }
  if (record.verdict === "dead") return { state: "absent" };
  return {
    state: "unknown",
    reason: record.reason ?? "native probe op returned no verdict",
    ...(record.code === "ambiguous-owner" ? { code: "ambiguous-owner" as const,
      ...(record.sockets ? { sockets: record.sockets } : {}) } : {}),
  };
}

/**
 * 3-state liveness (F2): `true` / `false` are POSITIVE verdicts; "unknown"
 * is a probe failure that destructive paths must refuse on. Never throws.
 */
export function nativeSessionLiveness(name: string): true | false | "unknown" {
  const probe = nativeSessionState(name);
  if (probe.state === "found") return probe.session.status === "running";
  if (probe.state === "absent") return false;
  return "unknown";
}

export function nativeSessionPid(name: string): number | undefined {
  // A pid is a read, not an act: absent AND unknown both yield undefined
  // (there is no pid to report either way); acts must not key off this.
  const probe = nativeSessionState(name);
  return probe.state === "found" && probe.session.status !== "exited"
    ? probe.session.pid
    : undefined;
}

export type NativeLaunchMetadata = {
  beforeCreate?: (value: NativeLaunchOwnership) => void;
  onCreateAttempt?: () => void;
  readonly label?: string;
  readonly resumeId?: string;
  readonly sessionClass?: SessionClass;
  /** Launch-only display refresh for sessions that a human will open later. */
  readonly refreshDisplayEnv?: boolean;
  readonly terminateOnAgentExit?: boolean;
  readonly refuseExisting?: boolean;
  readonly seat?: MaterializedSeat;
  readonly launchBudgetMs?: number;
  /** Prepared lane credential handoff (#1140): the launch owns it and removes it if the launch fails. */
  readonly credentialInjection?: LaneCredentialInjection;
};

function interactiveDisplayArgs(metadata: NativeLaunchMetadata): string[] {
  // Materialized seats supply a closed launch environment.
  return (metadata.sessionClass === "human" || metadata.refreshDisplayEnv === true) && !metadata.seat
    ? ["--refresh-display-env", "true"]
    : [];
}

/** Non-secret H2A_CRED_* metadata only; the ambient credential and its conflicting vars never reach the PTY env. */
function applyCredentialEnv(env: Record<string, string>, cred: LaneCredentialInjection | undefined): void {
  if (!cred) return;
  for (const key of [cred.credentialVar, ...cred.unsetVars]) delete env[key];
  Object.assign(env, cred.env);
}

/** A failed credential launch removes its handoff; a stuck removal is reported together with the launch error. */
function rollbackCredential(cred: LaneCredentialInjection | undefined, error: unknown): never {
  try { cred?.cleanup(); } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], "native launch failed and its lane credential handoff could not be removed");
  }
  throw error;
}

export function startNativeSession(profile: string, command: string, cwd: string, args: ReadonlyArray<string> = [],
  label?: string, metadata: NativeLaunchMetadata = {}): NativeStartResult {
  try { return launchNativeSession(profile, command, cwd, args, label, metadata); }
  catch (error) { return rollbackCredential(metadata.credentialInjection, error); }
}

export async function startNativeSessionSingleShot(profile: string, command: string, cwd: string,
  args: ReadonlyArray<string> = [], label?: string, metadata: NativeLaunchMetadata = {}): Promise<NativeSingleShotResult> {
  try { return await launchNativeSessionSingleShot(profile, command, cwd, args, label, metadata); }
  catch (error) { return rollbackCredential(metadata.credentialInjection, error); }
}

function isAgyNativeLaunch(profile: string, command: string, args: ReadonlyArray<string>): boolean {
  return profile === "agy" || classifyCliCommand([command, ...args]) === "agy";
}

/**
 * startLocalSession twin. Runs the SAME bash wrapper contract as the tmux
 * path (LOCAL_WRAPPER drop-to-shell / STRUCTURED_LOCAL_WRAPPER exec-only), so
 * agent exit semantics are identical across hosts.
 */
function launchNativeSession(
  profile: string,
  command: string,
  cwd: string,
  args: ReadonlyArray<string> = [],
  label?: string,
  metadata: NativeLaunchMetadata = {},
): NativeStartResult {
  const slug = slugify(label ?? cwd);
  const name = localSessionName(slug);
  const existing = nativeSessionState(name);
  if (existing.state === "unknown" && !metadata.beforeCreate) {
    // An unprovable host state must never be read as absence: creating here
    // could fabricate a twin over a live session (fail closed).
    appendCrashLog("cli", { event: "refusal", sessionId: name, reason: "unknown-host-state", detail: existing.reason });
    throw new Error(
      `native session ${slug}: host state is unknown (${existing.reason}); refusing to create over an unprovable session`,
    );
  }
  if (existing.state === "found" && existing.session.status !== "exited") {
    if (metadata.refuseExisting || metadata.credentialInjection) {
      if (metadata.beforeCreate) throw new NativeLaunchAdmissionError({ code: "native-name-collision", id: name,
        ...(existing.session.socketPath ? { socketPath: existing.session.socketPath } : {}) });
      throw new Error(`native session ${slug} already exists; no agent was started`);
    }
    return { name, slug, pid: existing.session.pid, ...nativeParentReceipt(existing.session) };
  }
  const agentCommand = buildLocalWrapperCommand({
    profile: coerceRegistryTool(profile) ?? profile,
    command,
    args,
    name: label ?? slug,
    ...(metadata.resumeId ? { resumeId: metadata.resumeId } : {}),
    ...(metadata.terminateOnAgentExit
      ? { terminateOnAgentExit: true }
      : {
          relaunch: localRelaunchCommand(
            profile,
            cwd,
            label,
            metadata.resumeId ? ["--resume", metadata.resumeId] : [],
          ),
        }),
  });
  const isAgy = isAgyNativeLaunch(profile, command, args);
  assertWorkPath(cwd);
  const effectiveCwd = isAgy ? (safeRealpath(cwd) ?? cwd) : cwd;
  const effectiveSessionClass = metadata.sessionClass ?? "background";
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata.seat?.childEnv ?? process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (!metadata.seat) ensureH2aBinOnPath(env);
  // Caller-session markers never reach the new session (caller-session-env.ts).
  const observeProvider = providerLaunch(profile, command, args, effectiveCwd, name, effectiveSessionClass, env);
  scrubCallerSessionEnv(env, profile);
  if (isAgy) env["PWD"] = effectiveCwd;
  env["TERM"] = "xterm-256color";
  // The launch runtime may still be connected to an older protocol-v1 host.
  env["H2A_NATIVE_TERMINAL"] = "1";
  env["H2A_NATIVE_PTY_SESSION"] = name;
  // Direct launches carry the wrapper scrub sentinel so a login/init script
  // cannot reintroduce routing vars before the CLI exec (tmux twin:
  // tmuxEnvironmentArgs stamps the same sentinel via -e).
  stampDirectRoutingScrub(env);
  applyCredentialEnv(env, metadata.credentialInjection);
  if (metadata.sessionClass !== undefined) {
    env[SESSION_CLASS_ENV] = metadata.sessionClass;
  }
  if (metadata.terminateOnAgentExit) prepareNativeExitRecord(env, effectiveCwd, slug, profile);
  const runCreate = () => {
    Object.assign(env, scopedLaunchEnv(env, effectiveCwd, name));
    const envDir = scopedMkdtemp("env-", effectiveCwd, name);
    const envFile = join(envDir, "env.json");
    try {
      // Private IPC payload consumed by the PTY child, including its auth.
      // Seat launches already supply the materializer's closed childEnv.
      writeFileSync(envFile, JSON.stringify(env), { mode: 0o600, flag: "wx" });
      const ownership = prepareNativeOwnership(name, metadata.beforeCreate, nativeSidecarName(name));
      const { payload } = runOp([
        "create",
        ...ownership.args,
        "--id",
        name,
        "--cwd",
        effectiveCwd,
        "--cols",
        String(HEADLESS_TERMINAL_SIZE.cols),
        "--rows",
        String(HEADLESS_TERMINAL_SIZE.rows),
        "--memory-policy",
        isAgy ? "agy" : "default",
        "--session-class",
        effectiveSessionClass,
        ...interactiveDisplayArgs(metadata),
        "--env-file",
        envFile,
        ...(metadata.credentialInjection ? ["--redact-file", metadata.credentialInjection.redactFile] : []),
        "--",
        ...agentCommand,
      ], { onCreateAttempt: metadata.onCreateAttempt });
      const state = payload as NativeSessionState | undefined;
      if (!state || typeof state.pid !== "number") {
        throw new Error(`native host did not return a session state for ${slug}`);
      }
      const foreground = applicationForeground(state);
      const agentPid = nativeAgentPid({ ...foreground, pid: state.pid });
      observeProvider(state.pid, providerForeground(state), state);
      return { result: { name, slug, pid: state.pid, ...nativeParentReceipt({ ...state, socketPath: ownership.socketPath }),
        ...(agentPid !== undefined ? { agentPid } : {}), foreground }, workerPid: state.pid };
    } finally {
      rmSync(envDir, { recursive: true, force: true });
    }
  };
  return isAgy
    ? withAgyStartQueueSync(runCreate, {
        ...(metadata.launchBudgetMs !== undefined ? { launchBudgetMs: metadata.launchBudgetMs } : {}),
      })
    : runCreate().result;
}

export type NativeSingleShotResult = NativeStartResult & {
  readonly socketPath: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly workerPid?: number | undefined;
};

/**
 * Single-shot path for `run` (fresh/resume): ONE in-process `launch`
 * invocation shares one async client and one inventory for ensure-host +
 * admit + probe + create, and returns pid/identity so callers skip their
 * re-probes. Admission stays atomic under the host lock: a
 * `native-name-collision` or `native-inventory-unknown` payload throws the
 * same certified refusal as the multi-fork path (no check removed without
 * an atomic equivalent). With `beforeCreate`, one fenced `ensure-host`
 * precedes the launch so the launch-guard ownership (generation +
 * incarnation) is still recorded before creation. That fenced preparation
 * keeps its existing helper; the launch itself stays in-process.
 */
async function launchNativeSessionSingleShot(
  profile: string,
  command: string,
  cwd: string,
  args: ReadonlyArray<string> = [],
  label?: string,
  metadata: NativeLaunchMetadata = {},
): Promise<NativeSingleShotResult> {
  const slug = slugify(label ?? cwd);
  const name = localSessionName(slug);
  const agentCommand = buildLocalWrapperCommand({
    profile: coerceRegistryTool(profile) ?? profile,
    command,
    args,
    name: label ?? slug,
    ...(metadata.resumeId ? { resumeId: metadata.resumeId } : {}),
    ...(metadata.terminateOnAgentExit
      ? { terminateOnAgentExit: true }
      : {
          relaunch: localRelaunchCommand(
            profile,
            cwd,
            label,
            metadata.resumeId ? ["--resume", metadata.resumeId] : [],
          ),
        }),
  });
  const isAgy = isAgyNativeLaunch(profile, command, args);
  assertWorkPath(cwd);
  const effectiveCwd = isAgy ? (safeRealpath(cwd) ?? cwd) : cwd;
  const effectiveSessionClass = metadata.sessionClass ?? "background";
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata.seat?.childEnv ?? process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (!metadata.seat) ensureH2aBinOnPath(env);
  const observeProvider = providerLaunch(profile, command, args, effectiveCwd, name, effectiveSessionClass, env);
  scrubCallerSessionEnv(env, profile);
  if (isAgy) env["PWD"] = effectiveCwd;
  env["TERM"] = "xterm-256color";
  env["H2A_NATIVE_TERMINAL"] = "1";
  env["H2A_NATIVE_PTY_SESSION"] = name;
  // Same last-point scrub sentinel as the interactive native path.
  stampDirectRoutingScrub(env);
  applyCredentialEnv(env, metadata.credentialInjection);
  if (metadata.sessionClass !== undefined) {
    env[SESSION_CLASS_ENV] = metadata.sessionClass;
  }
  if (metadata.terminateOnAgentExit) prepareNativeExitRecord(env, effectiveCwd, slug, profile);
  const runSingleShot = async () => {
    Object.assign(env, scopedLaunchEnv(env, effectiveCwd, name));
    const envDir = scopedMkdtemp("env-", effectiveCwd, name);
    const envFile = join(envDir, "env.json");
    try {
      writeFileSync(envFile, JSON.stringify(env), { mode: 0o600, flag: "wx" });
      // Fenced path (launch-guard): pin generation first so `beforeCreate`
      // still records ownership before the creation it guards.
      let fencedArgs: string[] = [];
      if (metadata.beforeCreate) {
        const selected = ensureNativeHost({ fenced: true });
        const { generation, launchFence, hostPid, socketPath } = selected;
        if (!launchFence) throw new NativeHostCapabilityMismatchError({ generation, hostPid, socketPath });
        const incarnation = randomUUID();
        metadata.beforeCreate({ name, generation, incarnation, socketPath });
        fencedArgs = ["--socket", socketPath, "--generation", generation, "--incarnation", incarnation,
          "--sidecar", nativeSidecarName(name)];
      }
      // Always fenced, like the synchronous path (no silent downgrade).
      const payload = await runOpAsync([
        "launch",
        ...fencedArgs,
        ...(!metadata.beforeCreate ? ["--sidecar", nativeSidecarName(name)] : []),
        ...(metadata.refuseExisting || metadata.credentialInjection ? ["--refuse-existing", "true"] : []),
        "--fenced", "true",
        "--id",
        name,
        "--cwd",
        effectiveCwd,
        "--cols",
        String(HEADLESS_TERMINAL_SIZE.cols),
        "--rows",
        String(HEADLESS_TERMINAL_SIZE.rows),
        "--memory-policy",
        isAgy ? "agy" : "default",
        "--session-class",
        effectiveSessionClass,
        ...interactiveDisplayArgs(metadata),
        "--env-file",
        envFile,
        ...(metadata.credentialInjection ? ["--redact-file", metadata.credentialInjection.redactFile] : []),
        "--",
        ...agentCommand,
      ], metadata.onCreateAttempt);
      const record = payload as (NativeSessionState & { code?: string; id?: string;
        socketPath?: string; hostPid?: number; generation?: string;
        launchFence?: boolean; adopted?: boolean; reason?: string; hosts?: unknown } | undefined);
      if (!record || typeof record.pid !== "number") {
        const onboardingErr = decodeStructuredOnboardingError(record);
        if (onboardingErr) {
          appendCrashLog("cli", { event: "refusal", sessionId: name, reason: onboardingErr.code, detail: onboardingErr.message });
          throw onboardingErr;
        }
        if (record?.code === "native-host-capability-mismatch") {
          const host = { generation: typeof record.generation === "string" ? record.generation : "",
            hostPid: typeof record.hostPid === "number" ? record.hostPid : 0,
            socketPath: record.socketPath ?? "" };
          appendCrashLog("cli", { event: "refusal", sessionId: name, instanceId: host.generation,
            reason: "native-host-capability-mismatch", detail: host.socketPath });
          throw new NativeHostCapabilityMismatchError(host);
        }
        if (record?.code === "native-name-collision") {
          if (metadata.beforeCreate) throw new NativeLaunchAdmissionError({ code: "native-name-collision",
            id: record.id ?? name, ...(record.socketPath ? { socketPath: record.socketPath } : {}) });
          throw new Error(`native session ${slug} already exists; no agent was started`);
        }
        if (record?.code === "native-inventory-unknown") {
          appendCrashLog("cli", { event: "refusal", sessionId: name, reason: "native-inventory-unknown",
            detail: "launch refused before creation" });
          throw new NativeLaunchAdmissionError({ code: "native-inventory-unknown",
            ...(record.socketPath ? { socketPath: record.socketPath } : {}), hosts: record.hosts });
        }
        throw new Error(`native host did not return a session state for ${slug}`);
      }
      if (!record.adopted) observeProvider(record.pid, providerForeground(record as NativeSessionState), record as NativeSessionState);
      const socketPath = record.socketPath ?? "";
      const generation = typeof (record as { generation?: unknown }).generation === "string"
        ? (record as { generation: string }).generation : "";
      const incarnation = typeof record.incarnation === "string" ? record.incarnation : "";
      let workerPid: number | undefined;
      try { workerPid = readWorkerPid(record.pid, procReaderDeps(record.pid)); } catch { workerPid = undefined; }
      return {
        result: { name, slug, pid: record.pid, socketPath, generation, incarnation, ...(workerPid !== undefined ? { workerPid } : {}) },
        workerPid: workerPid ?? record.pid,
      };
    } finally {
      rmSync(envDir, { recursive: true, force: true });
    }
  };
  return isAgy
    ? withAgyStartQueueAsync(runSingleShot, {
        ...(metadata.launchBudgetMs !== undefined ? { launchBudgetMs: metadata.launchBudgetMs } : {}),
      })
    : (await runSingleShot()).result;
}

const pendingNativeInput = new Map<string, string>();

/** sendKeysLiteral twin: raw keystrokes, no interpretation. */
export function nativeSendKeysLiteral(name: string, text: string, socketPath?: string): boolean {
  if (text === "\u0015") {
    pendingNativeInput.delete(name);
  } else if (text.trim().length > 0) {
    recordInjectionBestEffort(`native:${name}`, text);
    pendingNativeInput.set(name, text);
  }
  const { status } = runOp(
    ["write", "--id", name, "--b64", Buffer.from(text, "utf8").toString("base64")],
    { allowFailure: true, socketPath },
  );
  return status === 0;
}

/** paste-buffer -p twin: the text lands as ONE bracketed block. */
export function nativePasteBlock(name: string, text: string, socketPath?: string): boolean {
  recordInjectionBestEffort(`native:${name}`, text);
  pendingNativeInput.set(name, text);
  const { status } = runOp(
    ["paste", "--id", name, "--b64", Buffer.from(text, "utf8").toString("base64")],
    { allowFailure: true, socketPath },
  );
  return status === 0;
}

/** The Enter that submits a composed block. */
export function nativeSendEnter(name: string, socketPath?: string): boolean {
  const pending = pendingNativeInput.get(name);
  if (pending !== undefined) {
    recordInjectionBestEffort(`native:${name}`, pending);
    pendingNativeInput.delete(name);
  }
  const { status } = runOp(["enter", "--id", name], { allowFailure: true, socketPath });
  return status === 0;
}

/** Escape key twin: raw 0x1b, without recording a prompt injection. */
export function nativeSendEscape(name: string, socketPath?: string): boolean {
  const { status } = runOp(["write", "--id", name, "--b64", Buffer.from("\u001b", "utf8").toString("base64")], { allowFailure: true, socketPath });
  return status === 0;
}

/**
 * capturePane twin: returns the rendered current screen, including cursor
 * positioning and erasures, just like tmux capture-pane.
 */
export function nativeCapture(name: string, bytes = 16_384, socketPath?: string): string | undefined {
  const { status, payload } = runOp(
    ["capture", "--id", name, "--bytes", String(bytes)],
    { allowFailure: true, socketPath },
  );
  if (status !== 0) return undefined;
  const record = payload as { text?: string } | undefined;
  return typeof record?.text === "string" ? record.text : undefined;
}

/** kill-session twin: SIGTERM with SIGKILL escalation inside the op. */
export function killNativeSession(name: string, socketPath?: string): boolean {
  try {
    runOp(["kill", "--id", name], { socketPath });
    return true;
  } catch (error) {
    process.stderr.write(`[h2a] cannot stop native session ${name}: ${error instanceof Error ? error.message : String(error)}\n`);
    return false;
  }
}

/**
 * Stop exactly the native session incarnation observed during restart
 * preflight. The host performs both fence comparisons atomically before it
 * invalidates an attached controller or emits a signal.
 */
export function killNativeSessionIfIncarnation(
  name: string,
  generation: string,
  incarnation: string,
  socketPath?: string,
): boolean {
  const { status } = runOp(
    [
      "kill-if-incarnation",
      "--id",
      name,
      "--generation",
      generation,
      "--incarnation",
      incarnation,
    ],
    { allowFailure: true, socketPath },
  );
  return status === 0;
}

export async function stopNativePaneSession(
  client: Pick<NativeTerminalClient, "state" | "stopPaneIfCurrent" | "stopIfIncarnation">,
  fence: NativePaneStopFence,
  target: Omit<OwnerStopTarget, "kind" | "managedName" | "nativeStop">,
  opts: { path?: string; bindingConvId?: string; graceMs?: number } = {},
): Promise<{ state: "effect.succeeded" | "effect.unknown"; detail?: string }> {
  const { id, generation, incarnation } = fence;
  const sameTarget = (state: NativeTerminalSessionState): boolean =>
    state.id === id && state.generation === generation && state.incarnation === incarnation;
  const current = await client.state(id);
  if (!sameTarget(current) || current.status !== "running" ||
    current.controllerEpoch !== fence.controllerEpoch || current.foregroundRevision !== fence.foregroundRevision) {
    throw new Error("terminal session or controller changed before pane stop");
  }
  const registryOpts = opts.path === undefined ? {} : { path: opts.path };
  const identity = { ...target, kind: "local-native" as const, managedName: id };
  const { opId } = recordOwnerStopIntent({
    ...identity,
    nativeStop: {
      generation,
      incarnation,
      ...(opts.bindingConvId !== undefined ? { bindingConvId: opts.bindingConvId } : {}),
    },
  }, registryOpts);
  const waitForExit = async (ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const state = await client.state(id);
      if (!sameTarget(state)) {
        throw new Error("terminal session changed while stopping");
      }
      if (state.status === "exited" && state.exit !== null && state.processGroupEmpty === true) {
        return true;
      }
      if (Date.now() >= deadline) {
        return false;
      }
      await delay(100);
    }
  };
  let outcome: { state: "effect.succeeded" | "effect.unknown"; detail?: string };
  try {
    await client.stopPaneIfCurrent(fence);
    const grace = opts.graceMs ?? 4_000;
    let exited = await waitForExit(grace);
    if (!exited) {
      await client.stopIfIncarnation(id, generation, incarnation, "SIGKILL");
      exited = await waitForExit(grace);
    }
    outcome = exited
      ? { state: "effect.succeeded" }
      : { state: "effect.unknown", detail: "terminal process-group cleanup could not be verified" };
  } catch (error) {
    outcome = { state: "effect.unknown", detail: error instanceof Error ? error.message : String(error) };
  }
  if (finalizeOwnerStopIntent(identity, { opId, ...outcome }, registryOpts) === 0) {
    throw new Error("owner stop intent changed before its outcome could be recorded");
  }
  return outcome;
}

/**
 * Raised when `--soft` restart targets a native terminal host that predates
 * `respawn-if-incarnation` (does not advertise `softRespawn: true`). Callers
 * must refuse by default and fall back to a hard restart ONLY when the user
 * explicitly passed `--allow-hard`.
 */
export class NativeHostSoftRespawnUnsupportedError extends Error {
  readonly code = "host-soft-restart-unsupported" as const;
  readonly host: Readonly<{ generation: string; socketPath: string }>;

  constructor(host: Readonly<{ generation: string; socketPath: string }>) {
    super(
      `host-soft-restart-unsupported: native terminal host ${host.generation} on ${host.socketPath} is too old to support --soft respawn; pass --allow-hard to fall back to a hard restart`,
    );
    this.name = "NativeHostSoftRespawnUnsupportedError";
    this.host = host;
  }
}

export type NativeSoftRespawnResult = Readonly<{
  name: string;
  slug: string;
  /** The pty leader — the wrapper shell, NOT the agent (see `nativeAgentPid`). */
  pid: number;
  /** The proven agent pid, when the respawn reply could prove one. */
  agentPid?: number;
  generation: string;
  incarnation: string;
  latestSeq: number;
  socketPath?: string;
}>;

/**
 * In-place soft restart of a live native session's CLI child inside the SAME
 * terminal session/PTY (same host socket, same incarnation, same attached
 * controllers, scrollback kept). Fenced on `(generation, incarnation)`.
 *
 * Refuses with `NativeHostSoftRespawnUnsupportedError` if the owning host does
 * not support `respawn-if-incarnation`.
 */
export function softRespawnNativeSessionIfIncarnation(
  profile: string,
  command: string,
  cwd: string,
  args: ReadonlyArray<string>,
  label: string,
  fence: Readonly<{
    name: string;
    generation: string;
    incarnation: string;
    socketPath?: string;
  }>,
  metadata: NativeLaunchMetadata = {},
): NativeSoftRespawnResult {
  if (metadata.credentialInjection) {
    throw new Error(
      "credential injection is unsupported on soft respawn: respawn-if-incarnation carries no --redact-file scrubber; stop and relaunch instead",
    );
  }
  const slug = slugify(label);
  const name = fence.name;
  const isAgy = isAgyNativeLaunch(profile, command, args);
  const effectiveCwd = isAgy ? (safeRealpath(cwd) ?? cwd) : cwd;
  const agentCommand = buildLocalWrapperCommand({
    profile: coerceRegistryTool(profile) ?? profile,
    command,
    args,
    name: label ?? slug,
    ...(metadata.resumeId ? { resumeId: metadata.resumeId } : {}),
    ...(metadata.terminateOnAgentExit
      ? { terminateOnAgentExit: true }
      : {
          relaunch: localRelaunchCommand(
            profile,
            effectiveCwd,
            label,
            metadata.resumeId ? ["--resume", metadata.resumeId] : [],
          ),
        }),
  });
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata.seat?.childEnv ?? process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (!metadata.seat) ensureH2aBinOnPath(env);
  const observeProvider = providerLaunch(profile, command, args, effectiveCwd, name, metadata.sessionClass ?? "background", env);
  scrubCallerSessionEnv(env, profile);
  if (isAgy) env["PWD"] = effectiveCwd;
  env["TERM"] = "xterm-256color";
  env["H2A_NATIVE_TERMINAL"] = "1";
  env["H2A_NATIVE_PTY_SESSION"] = name;
  stampDirectRoutingScrub(env);
  if (metadata.sessionClass !== undefined) {
    env[SESSION_CLASS_ENV] = metadata.sessionClass;
  }
  Object.assign(env, scopedLaunchEnv(env, effectiveCwd, name));
  const envDir = scopedMkdtemp("env-", effectiveCwd, name);
  const envFile = join(envDir, "env.json");
  try {
    writeFileSync(envFile, JSON.stringify(env), { mode: 0o600, flag: "wx" });
    const { status, payload } = runOp(
      [
        "respawn-if-incarnation",
        "--id",
        name,
        "--generation",
        fence.generation,
        "--incarnation",
        fence.incarnation,
        "--cwd",
        effectiveCwd,
        ...interactiveDisplayArgs(metadata),
        "--env-file",
        envFile,
        "--",
        ...agentCommand,
      ],
      {
        allowFailure: true,
        socketPath: fence.socketPath,
        timeoutMs: 20_000,
      },
    );
    const record = payload as
      | (NativeSessionState & { code?: string; generation?: string; socketPath?: string })
      | undefined;
    if (record?.code === "host-soft-restart-unsupported") {
      throw new NativeHostSoftRespawnUnsupportedError({
        generation: typeof record.generation === "string" ? record.generation : fence.generation,
        socketPath: typeof record.socketPath === "string" ? record.socketPath : (fence.socketPath ?? ""),
      });
    }
    if (status !== 0 || !record || typeof record.pid !== "number") {
      throw new Error(`fenced soft respawn failed for ${slug}`);
    }
    const agentPid = nativeAgentPid({ ...applicationForeground(record), pid: record.pid });
    observeProvider(record.pid, providerForeground(record), record);
    return {
      name,
      slug,
      pid: record.pid,
      ...(agentPid !== undefined ? { agentPid } : {}),
      generation: record.generation,
      incarnation: record.incarnation,
      latestSeq: typeof record.latestSeq === "number" ? record.latestSeq : 0,
      ...(record.socketPath !== undefined
        ? { socketPath: record.socketPath }
        : fence.socketPath !== undefined
          ? { socketPath: fence.socketPath }
          : {}),
    };
  } finally {
    rmSync(envDir, { recursive: true, force: true });
  }
}

export type NativeOutputSinceProbe = Readonly<{
  text: string;
  gap?: boolean;
  latestSeq: number;
  status: "running" | "stopping" | "exited";
  pid: number;
  generation: string;
  incarnation: string;
}>;

/**
 * Read and render terminal output emitted strictly AFTER `afterSeq`, together
 * with the session's live state. Used by restart health checks so retained
 * pre-restart scrollback cannot satisfy post-restart prompt readiness.
 */
export function probeNativeOutputSince(
  name: string,
  afterSeq: number,
  socketPath?: string,
  format: "screen" | "last-line" = "screen",
): NativeOutputSinceProbe | undefined {
  const { status, payload } = runOp(
    ["capture-since", "--id", name, "--after-seq", String(afterSeq), ...(format === "last-line" ? ["--format", format] : [])],
    { allowFailure: true, socketPath },
  );
  if (status !== 0 || !payload || typeof payload !== "object") return undefined;
  const record = payload as Partial<NativeOutputSinceProbe>;
  if (
    typeof record.text !== "string" ||
    typeof record.latestSeq !== "number" ||
    typeof record.status !== "string" ||
    typeof record.pid !== "number" ||
    typeof record.generation !== "string" ||
    typeof record.incarnation !== "string"
  ) {
    return undefined;
  }
  return record as NativeOutputSinceProbe;
}

/**
 * Decide whether output rendered strictly AFTER a restart proves the restarted
 * CLI prompt is alive (not empty, not blocked on a host modal, and not still
 * compacting/loading).
 */
export function isRestartPromptAlive(
  renderedPostRestart: string,
  profile: string,
): boolean {
  if (renderedPostRestart.trim().length === 0) return false;
  if (paneHasBlockingActivity(renderedPostRestart)) return false;
  if (detectHostModal(renderedPostRestart) !== undefined) return false;
  if (paneIsReady(renderedPostRestart, profile)) return true;
  // Compact prompt glyph drawn by the restarted CLI (e.g. Claude `❯` / Codex `›`).
  return /(?:^|\n)\s*[❯›]\s*(?:\S|$)/m.test(renderedPostRestart);
}

/**
 * Wait until a restarted native session's child is back (`status === "running"`)
 * and its prompt is alive in output emitted after `afterSeq`. On `--soft`,
 * also verifies PTY identity (`generation` + `incarnation`) stayed unchanged.
 */
export async function waitForNativeRestartHealth(options: Readonly<{
  name: string;
  profile: string;
  afterSeq: number;
  expectedGeneration?: string;
  expectedIncarnation?: string;
  previousPid?: number;
  socketPath?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
}>): Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly modalCode?: NonNullable<HostModal["code"]> }
> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const probe = probeNativeOutputSince(
      options.name,
      options.afterSeq,
      options.socketPath,
    );
    if (!probe) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      continue;
    }
    if (probe.status === "exited") {
      return { ok: false, reason: `restarted child exited (pid=${probe.pid})` };
    }
    if (
      options.expectedGeneration !== undefined &&
      probe.generation !== options.expectedGeneration
    ) {
      return {
        ok: false,
        reason: "native host generation changed during soft restart",
      };
    }
    if (
      options.expectedIncarnation !== undefined &&
      probe.incarnation !== options.expectedIncarnation
    ) {
      return {
        ok: false,
        reason: "native session incarnation changed during soft restart",
      };
    }
    if (options.previousPid !== undefined && probe.pid === options.previousPid) {
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      continue;
    }
    const modal = detectHostModal(probe.text);
    if (modal !== undefined) {
      return {
        ok: false,
        reason: modal.reason,
        ...(modal.code ? { modalCode: modal.code } : {}),
      };
    }
    if (
      probe.status === "running" &&
      probe.latestSeq > options.afterSeq &&
      isRestartPromptAlive(probe.text, options.profile)
    ) {
      return { ok: true };
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  return {
    ok: false,
    reason: `restarted child did not show a live prompt within ${timeoutMs}ms`,
  };
}

export type NativeDriveInstructionOutcome =
  | "driven"
  | "deferred"
  | "unresolved"
  | "failed";

/**
 * Local PTY drive primitive used by `h2a drive --driver native` and by the
 * restart command's live-option injection. This is not the signed inter-agent
 * drive envelope: it reuses the native host's registry resolution plus its
 * controller/activity guard and returns only the measured submission outcome.
 */
export function driveNativeInstruction(
  target: string,
  instruction: string,
): NativeDriveInstructionOutcome {
  if (target) {
    recordInjectionBestEffort(`native:${target}`, instruction);
    const sep = target.indexOf(":");
    const rawSlug = sep > 0 && sep < target.length - 1 ? target.slice(sep + 1) : target;
    const canonicalName =
      rawSlug.startsWith("h2a-") || rawSlug.startsWith("remote-")
        ? rawSlug
        : localSessionName(rawSlug);
    if (canonicalName !== target) {
      recordInjectionBestEffort(`native:${canonicalName}`, instruction);
    }
  }
  const { status, payload } = runOp(
    [
      "drive",
      "--target",
      target,
      "--b64",
      Buffer.from(instruction, "utf8").toString("base64"),
    ],
    { allowFailure: true },
  );
  if (status !== 0) return "failed";
  const outcome = (payload as { outcome?: unknown } | undefined)?.outcome;
  return outcome === "driven" ||
    outcome === "deferred" ||
    outcome === "unresolved" ||
    outcome === "failed"
    ? outcome
    : "failed";
}

/**
 * Kill a session AND its h2a sidecar companion (the tmux twin gets this for
 * free because the sidecar is a window inside the killed session).
 */
export function killNativeSessionTree(name: string): boolean {
  const main = nativeSessionState(name, undefined, true);
  if (main.state === "unknown") {
    process.stderr.write(`[h2a] cannot stop native session ${name}: ${main.reason}\n`);
    return false;
  }
  if (main.state === "absent") {
    process.stderr.write(`[h2a] cannot stop native session ${name}: session is absent from the native hosts\n`);
    return false;
  }
  const sidecarName = nativeSidecarName(name);
  const sidecar = nativeSessionState(sidecarName, undefined, true);
  if (sidecar.state === "unknown") {
    process.stderr.write(`[h2a] cannot stop native session ${name}: ${sidecar.reason}\n`);
    return false;
  }
  const owner = nativeParentReceipt(main.session);
  const companion = sidecar.state === "found" ? nativeParentReceipt(sidecar.session) : undefined;
  if (!owner || (sidecar.state === "found" && !companion)) return false;
  const stop = (id: string, receipt: NativeParentReceipt) => {
    try {
      return killNativeSessionIfIncarnation(id, receipt.generation, receipt.incarnation, receipt.socketPath);
    } catch (error) {
      process.stderr.write(`[h2a] cannot stop native session ${id}: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
  };
  if (!stop(name, owner)) return false;
  if (companion && companion.generation === owner.generation && resolve(companion.socketPath) === resolve(owner.socketPath)) {
    stop(sidecarName, companion);
  }
  return true;
}

/**
 * startHeadlessSession twin: run-once agent under HEADLESS_WRAPPER, writing
 * result.json + output.log, session ends when the wrapper finishes. The
 * prompt rides a 0600 file consumed and unlinked by the wrapper — identical
 * contract to the tmux path.
 */
export function startNativeHeadlessSession(
  profile: string,
  command: string,
  cwd: string,
  args: ReadonlyArray<string>,
  resultJson: string,
  outputLog: string,
  label: string,
  promptInput?: string,
  refuseExisting = false,
  sessionClass?: SessionClass,
  onCreateAttempt?: () => void,
  beforeCreate?: (value: NativeLaunchOwnership) => void,
  outputFile?: string,
  seat?: MaterializedSeat,
  launchBudgetMs?: number,
  agyReview = false,
  agyCage = false,
): NativeStartResult & { promptFile?: string } {
  for (const path of [cwd, resultJson, outputLog, outputFile]) {
    if (path) assertWorkPath(path);
  }
  const slug = slugify(label);
  const name = localSessionName(slug);
  const existing = nativeSessionState(name);
  if (existing.state === "unknown" && !beforeCreate) {
    // Same fail-closed rule as startNativeSession: an unprovable host state
    // is never permission to create a possible twin.
    throw new Error(
      `native session ${slug}: host state is unknown (${existing.reason}); refusing to create over an unprovable session`,
    );
  }
  if (existing.state === "found" && existing.session.status !== "exited") {
    if (refuseExisting) {
      if (beforeCreate) throw new NativeLaunchAdmissionError({ code: "native-name-collision", id: name,
        ...(existing.session.socketPath ? { socketPath: existing.session.socketPath } : {}) });
      throw new Error(`native session ${slug} already exists; no agent was started`);
    }
    return { name, slug, pid: existing.session.pid };
  }
  const isAgy = isAgyNativeLaunch(profile, command, args);
  assertWorkPath(cwd);
  const effectiveCwd = isAgy ? (safeRealpath(cwd) ?? cwd) : cwd;
  const effectiveSessionClass = sessionClass ?? "background";
  const agentCommand = headlessCommand(profile, command, args, resultJson, outputLog,
    promptInput === undefined ? "" : `${resultJson}.prompt`, outputFile, agyReview, agyCage);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(seat?.childEnv ?? process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (!seat) ensureH2aBinOnPath(env);
  scrubCallerSessionEnv(env, profile);
  if (isAgy) env["PWD"] = effectiveCwd;
  env["TERM"] = "xterm-256color";
  // Same last-point scrub sentinel as the interactive native path.
  stampDirectRoutingScrub(env);
  if (sessionClass !== undefined) env[SESSION_CLASS_ENV] = sessionClass;
  const runHeadlessCreate = () => {
    const promptFile = promptInput === undefined ? "" : `${resultJson}.prompt`;
    if (promptInput !== undefined) {
      writeFileSync(promptFile, promptInput, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    }
    Object.assign(env, scopedLaunchEnv(env, effectiveCwd, name));
    const envDir = scopedMkdtemp("env-", effectiveCwd, name);
    const envFile = join(envDir, "env.json");
    try {
      writeFileSync(envFile, JSON.stringify(env), { mode: 0o600, flag: "wx" });
      const { payload } = runOp([
        "create",
        ...prepareNativeOwnership(name, beforeCreate, nativeSidecarName(name)).args,
        "--id",
        name,
        "--cwd",
        effectiveCwd,
        "--cols",
        String(HEADLESS_TERMINAL_SIZE.cols),
        "--rows",
        String(HEADLESS_TERMINAL_SIZE.rows),
        "--memory-policy",
        isAgy ? "agy" : "default",
        "--session-class",
        effectiveSessionClass,
        "--env-file",
        envFile,
        "--",
        ...agentCommand,
      ], { onCreateAttempt });
      const state = payload as NativeSessionState | undefined;
      if (!state || typeof state.pid !== "number") {
        throw new Error(`native host did not return a session state for ${slug}`);
      }
      return { result: { name, slug, pid: state.pid, ...(promptFile ? { promptFile } : {}) }, workerPid: state.pid };
    } catch (error) {
      if (promptFile) rmSync(promptFile, { force: true });
      throw error;
    } finally {
      rmSync(envDir, { recursive: true, force: true });
    }
  };
  return isAgy
    ? withAgyStartQueueSync(runHeadlessCreate, {
        ...(launchBudgetMs !== undefined ? { launchBudgetMs } : {}),
      })
    : runHeadlessCreate().result;
}

function prepareNativeExitRecord(env: Record<string, string>, cwd: string, slug: string, profile: string): void {
  try {
    const dir = assertWorkPath(interactiveExitRecordDir(cwd, slug));
    mkdirSync(dir, { recursive: true });
    rmSync(join(dir, "exit.tail"), { force: true });
    env["H2A_NATIVE_EXIT_TAIL_DIR"] = dir;
    if (profile === "muse") env["H2A_EXIT_RECORD_DIR"] = dir;
  } catch { /* Diagnostic I/O must not prevent launch. */ }
}

/**
 * startH2aWindow twin: the h2a MCP sidecar runs in a COMPANION native session
 * (`<name>.h2a`) instead of a tmux window. Lifecycle: killNativeSessionTree
 * stops it with its main session.
 */
export function startNativeH2aSidecar(
  name: string,
  cwd: string,
  h2aCommand: string,
  options: { parent?: Partial<NativeParentReceipt>; verified?: boolean; beforeCreate?: (value: NativeLaunchOwnership) => void; onCreateAttempt?: () => void; seat?: MaterializedSeat; onFailure?: (failure: StructuredReadinessFailure) => void; exitTailPath?: string } = {},
): boolean {
  const fail = (step: StructuredReadinessFailure["step"], detail: string): false => {
    options.onFailure?.({ step, detail });
    return false;
  };
  const sidecar = nativeSidecarName(name);
  const expected = options.parent && nativeParentReceipt(options.parent);
  if (options.parent && !expected) return fail("probe-failed", `missing launch receipt for parent session ${name}`);
  const parent = nativeSessionState(name, expected?.socketPath, true);
  const matches = (session: NativeSessionState, receipt: NativeParentReceipt) =>
    !!session.socketPath && resolve(session.socketPath) === resolve(receipt.socketPath) &&
    session.generation === receipt.generation && session.incarnation === receipt.incarnation;
  const receipt = parent.state === "found" ? nativeParentReceipt(parent.session) : undefined;
  if (parent.state !== "found" || !receipt || (expected && !matches(parent.session, expected))) {
    return fail("probe-failed", `could not verify the parent session ${name}`);
  }
  const { socketPath: ownerSocket } = receipt;
  const checkAgent = (current = nativeSessionState(name, ownerSocket, true)): StructuredReadinessFailure | undefined => {
    if (current.state === "absent" || (current.state === "found" && matches(current.session, receipt) && current.session.status === "exited")) {
      let detail = `the agent session ${name} exited during sidecar readiness`;
      let output: NativeOutputSinceProbe | undefined;
      if (options.verified && current.state === "found") {
        try {
          const replay = probeNativeOutputSince(name, 0, ownerSocket, "last-line");
          if (replay?.status === "exited" && replay.generation === receipt.generation && replay.incarnation === receipt.incarnation) output = replay;
        } catch { /* The confirmed exit still stands. */ }
      }
      const line = output?.text;
      const lastLine = line ? redactCrashText(line, line.length).trim().slice(0, 160) : "";
      if (lastLine) detail += `: ${lastLine}`;
      if (options.exitTailPath) {
        const reason = output?.gap ? "output truncated" : current.state === "absent" ? "session gone" : "empty output";
        if (writeNativeExitTail(options.exitTailPath, line?.trim() || reason, true)) detail += ` (exit output: ${options.exitTailPath})`;
      }
      return { step: "agent-exited", detail };
    }
    if (current.state !== "found" || current.session.status !== "running" || !matches(current.session, receipt)) {
      return { step: "probe-failed", detail: `could not verify the agent session ${name} during sidecar readiness` };
    }
  };
  const initialAgentFailure = checkAgent(parent);
  if (initialAgentFailure) return fail(initialAgentFailure.step, initialAgentFailure.detail);
  const existing = nativeSessionState(sidecar, ownerSocket);
  if (existing.state === "unknown") {
    // Unprovable sidecar state: report failure without creating a possible
    // twin (the caller treats false as "sidecar unavailable").
    return false;
  }
  if (existing.state === "found" && existing.session.status === "running") {
    if (options.beforeCreate) return false; // Never claim an existing sidecar.
    const agent = checkAgent();
    return agent ? fail(agent.step, agent.detail) : true;
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.seat?.mcpEnv ?? process.env)) {
    if (value !== undefined) env[key] = value;
  }
  if (!options.seat) ensureH2aBinOnPath(env);
  // The sidecar serves the NEW session: the caller identity never leaks in.
  scrubCallerSessionEnv(env);
  env["TERM"] = "xterm-256color";
  // Native twin of the tmux wrapper's TMUX_PANE override: the sidecar owns a
  // different PTY, so publish the main agent session as its wake target. The
  // core keeps the signed envelope addressed to the perennial agent identity
  // and uses this value only for the native host write.
  env[H2A_NATIVE_TARGET_SESSION_ENV] = name;
  // The MCP sidecar is a separate native session, so it cannot infer which
  // interactive terminal owns it. Publish the stable owner for presence/ticks.
  env["H2A_NATIVE_PTY_SESSION"] = name;
  Object.assign(env, scopedLaunchEnv(env, cwd, name));
  const envDir = scopedMkdtemp("env-", cwd, name);
  const envFile = join(envDir, "env.json");
  const challenge = options.verified ? createStructuredReadinessChallenge(cwd) : undefined;
  if (challenge) {
    env["H2A_MCP_READY_FILE"] = challenge.file;
    env["H2A_MCP_READY_NONCE"] = challenge.nonce;
  }
  try {
    const child = sanitizeEnvJson(env, []).env;
    writeFileSync(envFile, JSON.stringify(child), { mode: 0o600, flag: "wx" });
    const ownership = prepareNativeOwnership(sidecar, options.beforeCreate, undefined, ownerSocket);
    const agentBeforeCreate = checkAgent();
    if (agentBeforeCreate) return fail(agentBeforeCreate.step, agentBeforeCreate.detail);
    runOp([
      "create",
      ...ownership.args,
      "--id",
      sidecar,
      "--cwd",
      cwd,
      "--cols",
      "120",
      "--rows",
      "30",
      "--env-file",
      envFile,
      "--",
      "/bin/bash",
      "-lc",
      // Match the structured tmux wrapper: the MCP process must replace the
      // shell so its readiness ACK names the PID owned by this incarnation.
      challenge ? `exec ${h2aCommand}` : h2aCommand,
    ], { onCreateAttempt: options.onCreateAttempt });
    if (challenge) {
      // Readiness is the correlated post-identity ACK, not an arbitrary crash
      // observation window. Pin the component owner throughout the wait.
      const deadline = Date.now() + 20_000;
      const initial = nativeSessionState(sidecar, ownerSocket);
      if (initial.state !== "found" || initial.session.status !== "running") {
        const agent = checkAgent();
        return agent ? fail(agent.step, agent.detail) : fail("sidecar-exited", `the ${sidecar} sidecar is not running`);
      }
      const owned = initial.session;
      let nextOwnerCheck = Date.now() + 1_000;
      while (Date.now() < deadline) {
        // The MCP process runs below the native PTY guardian. Verify its group and ancestry.
        const ready = probeStructuredReadiness(challenge, owned.pid,
          (pid) => nativeReadinessPidMatches(pid, owned.pid));
        if (ready.state !== "missing" || Date.now() >= nextOwnerCheck) {
          const agent = checkAgent();
          if (agent) return fail(agent.step, agent.detail);
          if (ready.state === "invalid") return fail("ack-invalid", `the ${sidecar} readiness ACK is invalid`);
          const state = nativeSessionState(sidecar, ownerSocket);
          if (state.state !== "found" || state.session.status !== "running" ||
            state.session.generation !== owned.generation || state.session.incarnation !== owned.incarnation ||
            state.session.pid !== owned.pid) {
            return fail("sidecar-exited", `the ${sidecar} sidecar lost its running incarnation during readiness`);
          }
          if (ready.state === "ready") return true;
          nextOwnerCheck = Date.now() + 1_000;
        }
        sleepSync(50);
      }
      const agent = checkAgent();
      return agent ? fail(agent.step, agent.detail) : fail("ack-timeout", `the ${sidecar} sidecar did not acknowledge readiness in time`);
    }
    const state = nativeSessionState(sidecar, ownerSocket);
    const agent = checkAgent();
    return agent ? fail(agent.step, agent.detail) : state.state === "found" && state.session.status === "running";
  } catch (error) {
    if (error instanceof NativeHostCapabilityMismatchError) throw error;
    return fail("probe-failed",
      `the ${sidecar} readiness probe failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    rmSync(envDir, { recursive: true, force: true });
    if (challenge) cleanupStructuredReadinessChallenge(challenge);
  }
}

function nativeReadinessPidMatches(pid: number, ownerPid: number): boolean {
  if (pid === ownerPid) return true;
  if (process.platform !== "linux") return false;
  const seen = new Set<number>();
  try {
    while (pid > 1 && seen.size < 64 && !seen.has(pid)) {
      seen.add(pid);
      const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
      const parsed = parseProcStat(raw);
      if (!parsed || fields[0] === "Z" || fields[0] === "X" || Number(fields[2]) !== ownerPid) return false;
      if (parsed.ppid === ownerPid) return true;
      pid = parsed.ppid;
    }
  } catch { /* absent/unreadable process is not a readiness proof */ }
  return false;
}

/**
 * Foreground interactive attach on the CURRENT terminal (tmux attach twin).
 * Blocks until the session exits or the user detaches with Ctrl-\.
 */
export function attachNativeSession(name: string, socketPath?: string, options: { takeover?: boolean } = {}): number {
  const r = withAttachTerminalRecovery((env) =>
    spawnSync(process.execPath, [opEntryPath(), "attach", "--id", name, ...(socketPath ? ["--socket", socketPath] : []), ...(options.takeover ? ["--takeover"] : [])], {
      stdio: "inherit", env,
    }));
  return r.status ?? 1;
}

/** clearPaneComposer twin: C-u wipes the composer line (best-effort). */
export function nativeClearComposer(name: string): boolean {
  return nativeSendKeysLiteral(name, "");
}

/** paneTreeCpuMs twin, keyed by session name instead of tmux pane. */
export function nativeTreeCpuMs(name: string): number | undefined {
  const pid = nativeSessionPid(name);
  if (pid === undefined) return undefined;
  return readProcessTreeCpuMs(pid, procReaderDeps());
}

/** paneWorkerPid twin: the pid actually doing the work under the wrapper. */
export function nativeWorkerPid(name: string): number | undefined {
  const pid = nativeSessionPid(name);
  if (pid === undefined) return undefined;
  return readWorkerPid(pid, procReaderDeps());
}

/**
 * PromptDeliveryDeps for a native session — deliverInitialPrompt() runs the
 * SAME measured protocol as on tmux; only the transport differs. The "pane"
 * key given to deliverInitialPrompt must be the session NAME.
 */
export function nativePromptDeliveryDeps(sleep: (ms: number) => void): PromptDeliveryDeps {
  const owners = new Map<string, string>();
  const owner = (name: string): string => {
    const pinned = owners.get(name);
    if (pinned) return pinned;
    const probe = nativeSessionState(name);
    if (probe.state !== "found" || !probe.session.socketPath) throw new Error(`native prompt owner is unproven for ${name}`);
    owners.set(name, probe.session.socketPath);
    return probe.session.socketPath;
  };
  return {
    capturePane: (name) => nativeCapture(name, 16_384, owner(name)),
    clearComposer: (name) => nativeSendKeysLiteral(name, "\u0015", owner(name)),
    pasteBlock: (name, text) => nativePasteBlock(name, text, owner(name)),
    submit: (name) => nativeSendEnter(name, owner(name)),
    sendEscape: (name) => nativeSendEscape(name, owner(name)),
    cpuMs: (name) => {
      const probe = nativeSessionState(name, owner(name));
      return probe.state === "found" ? readProcessTreeCpuMs(probe.session.pid, procReaderDeps()) : undefined;
    },
    sleep,
    now: () => Date.now(),
    // A native session that stopped is an EXIT, not an unreadable pane. Only
    // "exited" says so: a session still "stopping" has not ended yet, and that
    // unknown permits waiting, never an exit report.
    sessionAlive: (name) => {
      const probe = nativeSessionState(name);
      if (probe.state !== "found") return undefined;
      if (probe.session.status === "running") return true;
      return probe.session.status === "exited" ? false : undefined;
    },
  };
}

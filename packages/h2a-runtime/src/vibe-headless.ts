import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertAgentLaunchModel, assertAgentLaunchPrompt } from "./agent-launch-args.js";
import { scrubCallerSessionEnv } from "./caller-session-env.js";
import { canDelegateAtDepth, childDepthEnvValue, DEPTH_ENV, inheritedDepthBudget } from "./delegate.js";
import { isTreeStopped, readProcessTreeCpuMs } from "./proc-cpu.js";
import { procReaderDeps } from "./tmux.js";
import { recordLane } from "./lane-journal.js";

const DEFAULT_IDLE_MS = 120_000;
/**
 * Common watchdog ceiling, shared with the MCP argument validator. It bounds
 * the idle watchdog only: the total budget below is a separate limit.
 */
const MAX_IDLE_MS = 899_999;
/** A delegated build is a real task, not a smoke test: it needs an hour by default. */
const DEFAULT_BUILD_DURATION_MS = 60 * 60_000;
/** Hard ceiling, independent of the caller: three hours bounds one run. */
const MAX_DURATION_MS = 180 * 60_000;
/**
 * After SIGTERM at the deadline the supervisor waits this long before SIGKILL.
 * The grace only bounds cleanup: it is never added to the budget, and a run
 * that needed it still reports a time-limit failure.
 */
const KILL_GRACE_MS = 2_000;
const FAILURE_CODE = "vibe-headless-refused";

export type VibeDelegationCheck = (lane: string, main: string) => void;

/**
 * Exclusive workspace claim, held from before the launch until the supervisor
 * publishes its receipt. `holder` and `token` bind the claim to one launcher:
 * the supervisor re-reads them to prove the reservation it inherited is its own
 * and was not forged by a direct invocation. `delegation` carries the proof the
 * launcher obtained from its authorize callback, so the supervisor re-checks the
 * authorization instead of trusting its argv.
 */
type VibeReservation = {
  readonly lane: string;
  readonly main: string;
  readonly holder: number;
  readonly token: string;
  readonly delegation: { readonly depth: number };
};

type VibeRun = {
  workspace: string;
  name: string;
  prompt: string;
  model?: string;
  effort?: string;
  idleTimeoutMs?: number;
  /** Total budget for the run; independent of the idle stall watchdog. */
  maxDurationMs?: number;
  detached: boolean;
  h2aSidecar: boolean;
  delegation?: { delegatorInstance: string };
  delegationEnv?: Readonly<NodeJS.ProcessEnv>;
  /** Live-session probe used by the exclusive reservation; defaults to no occupant. */
  liveSessions?: (lane: string) => readonly string[];
};

function vibeIdleTimeout(value: number = DEFAULT_IDLE_MS): number {
  if (!Number.isSafeInteger(value) || value < 1_000 || value > MAX_IDLE_MS) {
    throw new Error(`Vibe idle timeout must be an integer between 1000 and ${MAX_IDLE_MS} ms`);
  }
  return value;
}

/**
 * The total budget is what stops a run that keeps making progress; the idle
 * watchdog is what stops one that stopped. They answer different failures, so
 * neither is derived from the other: a build may legitimately idle up to its
 * watchdog delay many times inside a single hour.
 */
function vibeMaxDuration(value: number = DEFAULT_BUILD_DURATION_MS): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("Vibe max duration must be a positive integer number of milliseconds"
      + ` (default ${DEFAULT_BUILD_DURATION_MS}, ceiling ${MAX_DURATION_MS})`);
  }
  if (value > MAX_DURATION_MS) {
    throw new Error(`Vibe max duration ${value} ms exceeds the ${MAX_DURATION_MS} ms (180 minute) ceiling`);
  }
  return value;
}

function dedicatedWorktree(workspace: string): { lane: string; main: string } {
  const refusal = "Vibe headless requires the root of a dedicated linked Git worktree outside the home directory itself and system temporary directories";
  try {
    const lane = realpathSync(workspace);
    if (!lstatSync(join(lane, ".git")).isFile() || lane === realpathSync(homedir()) ||
        /^\/(?:private\/)?(?:tmp|var\/tmp)(?:\/|$)/.test(lane)) throw new Error(refusal);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const listing = execFileSync("git", ["-C", lane, "worktree", "list", "--porcelain", "-z"], {
      env, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"],
    });
    const worktrees = listing.split("\0\0").filter(Boolean).map(record => record.split("\0")[0]!.slice("worktree ".length));
    const main = realpathSync(worktrees[0]!);
    if (main === lane || !worktrees.slice(1).some(path => resolve(path) === lane)) throw new Error(refusal);
    return { lane, main };
  } catch {
    throw new Error(refusal);
  }
}

function localDirectory(parent: string, name: string): string {
  const path = join(parent, name);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
    throw new Error(`Vibe headless requires a local directory at ${path}`);
  }
  return path;
}

function buildEnvironment(lane: string, temp: string, depth: number): NodeJS.ProcessEnv {
  const env = { ...process.env };
  scrubCallerSessionEnv(env, "vibe");
  // Vibe's environment layer is case-insensitive. Replace inherited variants.
  for (const key of Object.keys(env)) {
    if (/^VIBE_(?:ENABLE_MCP|MCP_SERVERS)(?:$|__)/i.test(key)) delete env[key];
  }
  return { ...env, PWD: lane, TMPDIR: temp, TMP: temp, TEMP: temp,
    H2A_SESSION_CLASS: "background", [DEPTH_ENV]: childDepthEnvValue(depth), VIBE_ENABLE_MCP: "false", VIBE_MCP_SERVERS: "[]" };
}

const MCP_REFUSAL = "Vibe headless cannot auto-approve while a Vibe config layer still enables MCP servers";

/**
 * Vibe merges its layers user TOML < trusted project TOML < environment <
 * overrides < org-enforced managed config, so `VIBE_ENABLE_MCP=false` is only
 * the environment layer: a project `.vibe/config.toml` in the lane, the user
 * `~/.vibe/config.toml`, or an org-served config can re-enable an h2a server
 * above it. Auto-approval is granted only when no reachable file layer can
 * attach one. Regex inspection, like the repo's other TOML readers: a value we
 * cannot read counts as "may attach" and refuses.
 */
function tomlEnablesMcp(body: string): boolean {
  if (/^\s*enable_mcp\s*=\s*(?:true|1)\s*$/m.test(body)) return true;
  // A JSON-style `mcp_servers = [...]` array always attaches.
  if (/^\s*mcp_servers\s*=\s*\[/m.test(body)) return true;
  // Table form: one block per server. A block is inert only when it is
  // explicitly `disabled = true`; every other block may attach.
  const blocks = body.split(/^\s*\[\[?\s*mcp_servers\b[^\n]*$/m).slice(1);
  if (blocks.length === 0) return false;
  return blocks.some(block => !/^\s*disabled\s*=\s*true\s*$/m.test(block.split(/^\s*\[/m)[0]!));
}

function readOptional(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(MCP_REFUSAL);
  }
}

function vibeConfigLayers(lane: string, env: Readonly<NodeJS.ProcessEnv>): { toml: string[]; managedCache: string } {
  const home = env.VIBE_HOME && env.VIBE_HOME.trim() ? env.VIBE_HOME : join(homedir(), ".vibe");
  return { toml: [join(lane, ".vibe", "config.toml"), join(home, "config.toml")], managedCache: join(home, "managed_config_cache.json") };
}

export function assertNoEffectiveMcpConfig(lane: string, env: Readonly<NodeJS.ProcessEnv> = process.env): void {
  const layers = vibeConfigLayers(lane, env);
  for (const path of layers.toml) {
    const body = readOptional(path);
    if (body !== undefined && tomlEnablesMcp(body)) throw new Error(MCP_REFUSAL);
  }
  // The managed cache stores the org TOML, applied at the highest priority.
  const cached = readOptional(layers.managedCache);
  if (cached === undefined) return;
  let parsed: unknown;
  try { parsed = JSON.parse(cached); }
  catch { throw new Error(MCP_REFUSAL); }
  const managed = parsed as { state?: unknown; toml?: unknown } | null;
  if (managed?.state === "enabled" && typeof managed.toml === "string" && tomlEnablesMcp(managed.toml)) {
    throw new Error(MCP_REFUSAL);
  }
}

function randomToken(): string {
  return randomBytes(16).toString("hex");
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

function assertNoOccupant(lane: string, liveSessions: readonly string[]): void {
  if (liveSessions.length > 0) {
    throw new Error(`This worktree already hosts a live session (${liveSessions.join(", ")}); Vibe headless needs an exclusive worktree`);
  }
}

/**
 * Exclusive per-worktree claim. `mkdir` is the only atomic primitive available
 * without a lock daemon, and a previous supervisor that died without cleaning
 * up would otherwise wedge the worktree forever: a claim whose holder is gone
 * is reaped once, then re-created with `wx` semantics.
 */
function reserveWorktree(lane: string, main: string, temp: string, depth: number): VibeReservation {
  const active = join(temp, "vibe-active");
  const claim = join(active, "claim");
  const reservation: VibeReservation = { lane, main, holder: process.pid, token: randomToken(), delegation: { depth } };
  try { mkdirSync(active, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = readOptional(claim);
    let holder: number | undefined;
    try { holder = previous === undefined ? undefined : (JSON.parse(previous) as { holder?: number }).holder; }
    catch { throw new Error("This worktree holds an unreadable Vibe run reservation in .tmp/vibe-active"); }
    if (holder === undefined) throw new Error("This worktree already has a Vibe run reservation in .tmp/vibe-active");
    if (processAlive(holder)) throw new Error("This worktree already has a Vibe run reservation in .tmp/vibe-active");
    rmSync(active, { recursive: true, force: true });
    mkdirSync(active, { mode: 0o700 });
  }
  try { writeFileSync(claim, `${JSON.stringify({ ...reservation, claimedAt: Date.now() })}\n`, { mode: 0o600, flag: "wx" }); }
  catch (error) {
    rmSync(active, { recursive: true, force: true });
    throw error;
  }
  return reservation;
}

/**
 * Vibe's own `--time-limit` is expressed in whole seconds, so a budget that is
 * not a whole number of seconds can only be bounded from below: rounding it up
 * would let Vibe outlive the budget the caller was given.
 */
export function vibeTimeLimitSeconds(maxDurationMs: number): number {
  return Math.max(1, Math.floor(vibeMaxDuration(maxDurationMs) / 1_000));
}

export function buildVibeHeadlessArgs(promptFile: string, workspace: string, model?: string, effort?: string,
  maxDurationMs: number = DEFAULT_BUILD_DURATION_MS): string[] {
  if (model !== undefined) assertAgentLaunchModel(model);
  return ["--prompt-file", promptFile, ...(model ? ["--model", model] : []),
    ...(effort ? ["--thinking", effort] : []), "--workdir", workspace, "--auto-approve",
    "--output", "streaming", "--time-limit", String(vibeTimeLimitSeconds(maxDurationMs))];
}

export async function launchVibeHeadless(run: VibeRun, authorize?: VibeDelegationCheck, onSpawn?: (pid: number) => void) {
  let runDir: string | undefined;
  let reserved: string | undefined;
  try {
    if (process.platform !== "linux") throw new Error("Vibe headless currently requires the Linux process watchdog");
    if (!run.detached) throw new Error("Vibe headless requires --no-attach");
    if (run.h2aSidecar) throw new Error("Vibe headless requires the h2a MCP to be disabled (--no-h2a)");
    const depth = inheritedDepthBudget(undefined, run.delegationEnv);
    if (!authorize || !canDelegateAtDepth(depth)) throw new Error("Vibe headless requires an authorized conductor or swarm with delegation budget");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(run.name)) throw new Error("Vibe headless requires a valid --name");
    assertAgentLaunchPrompt(run.prompt);
    const idleMs = vibeIdleTimeout(run.idleTimeoutMs);
    const maxDurationMs = vibeMaxDuration(run.maxDurationMs);
    const { lane, main } = dedicatedWorktree(run.workspace);
    authorize(lane, main);
    // An occupied worktree and a re-enabled MCP layer are both refused before
    // anything is created, so a refusal leaves no partial run tree behind.
    assertNoOccupant(lane, run.liveSessions?.(lane) ?? []);
    // Auto-approval is only safe when no Vibe layer above our environment can
    // re-attach an MCP server.
    assertNoEffectiveMcpConfig(lane, run.delegationEnv ?? process.env);
    const temp = localDirectory(lane, ".tmp");
    const runs = localDirectory(localDirectory(lane, ".h2a"), "runs");
    const directory = join(runs, run.name);
    const promptFile = join(directory, "prompt");
    const args = buildVibeHeadlessArgs(promptFile, lane, run.model, run.effort, maxDurationMs);
    const reservation = reserveWorktree(lane, main, temp, depth);
    reserved = join(temp, "vibe-active");
    // Exclusive name reservation shared by MCP and CLI. A prior receipt is immutable.
    mkdirSync(directory, { mode: 0o700 });
    runDir = directory;
    writeFileSync(promptFile, run.prompt, { mode: 0o600, flag: "wx" });
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), directory, String(idleMs),
      String(maxDurationMs), JSON.stringify(reservation), ...args], {
      cwd: lane, detached: true, stdio: "ignore",
      env: { ...buildEnvironment(lane, temp, depth), H2A_LANE_CONDUCTOR: run.delegation?.delegatorInstance ?? process.env.H2A_LANE_CONDUCTOR },
    });
    const pid = await new Promise<number>((resolvePid, reject) => {
      child.once("error", reject);
      child.once("spawn", () => resolvePid(child.pid!));
    });
    child.unref();
    runDir = undefined; // The supervisor exclusively owns the output and prompt from here.
    reserved = undefined;
    try { onSpawn?.(pid); } catch { /* A started supervisor still owns its durable receipt. */ }
    return { kind: "h2a.run.result", version: 1, apiVersion: "h2a.run/v1", ok: true, state: "started",
      session: { id: run.name, host: "process", profile: "vibe", workspace: lane, mode: "headless",
        background: true, gateway: "direct", h2aSidecar: false, pid,
        ...(run.model ? { model: run.model, modelSource: "launch-argument", effectiveModel: "unknown" } : {}) },
      attach: null, logs: { path: join(directory, "output.log"), stderr: join(directory, "stderr.log") },
      result: { path: join(directory, "result.json") },
      limits: { maxDurationMs, effectiveMaxDurationMs: maxDurationMs, idleTimeoutMs: idleMs } } as const;
  } catch (error) {
    if (reserved) rmSync(reserved, { recursive: true, force: true });
    if (runDir) rmSync(runDir, { recursive: true, force: true });
    const message = (error as NodeJS.ErrnoException).code === "EEXIST"
      ? "Vibe headless name already exists in this worktree; choose a new name" : (error as Error).message;
    return { kind: "h2a.run.failure", version: 1, state: "not-started", code: FAILURE_CODE,
      launchId: run.name, error: message, retrySafe: false } as const;
  }
}

export function createVibeIdleWatchdog(idleMs: number) {
  let lastProgress: number | undefined;
  let previousCpu: number | undefined;
  let previousBytes = 0;
  return (now: number, cpu: number | undefined, bytes: number): boolean => {
    // A missing CPU observation is unknown, and cannot certify inactivity.
    if (lastProgress === undefined || cpu === undefined || cpu !== previousCpu || bytes !== previousBytes) {
      lastProgress = now;
    }
    previousCpu = cpu;
    previousBytes = bytes;
    return now - lastProgress >= idleMs;
  };
}

/**
 * Suspend / resume of one run, driven by the CLI and by the MCP surface.
 *
 * The supervisor owns the child, so the pause is a file protocol rather than a
 * signal from the caller: whoever pauses cannot know whether the supervisor is
 * between its checks, and a SIGSTOP sent to a tree the supervisor keeps
 * timing would be killed as a stall a few minutes later. The supervisor polls
 * `pause` beside its own receipt, stops the whole child process group, freezes
 * both the idle watchdog and the wall budget, and records the paused interval
 * in `result.json`. Writing the file twice is idempotent; `resume` clears it.
 */
const PAUSE_POLL_MS = 500;

export type VibeSuspendState = Readonly<{
  paused: boolean;
  pausedMs: number;
  intervals: ReadonlyArray<{ readonly from: string; readonly to: string | null }>;
}>;

function pauseControlPath(directory: string): string {
  return join(directory, "pause.json");
}

/**
 * A paused run must be resumable after a supervisor restart too, so the
 * request carries the requester and the instant it was asked for instead of
 * relying on a live in-memory flag.
 */
export function readVibeSuspend(directory: string): VibeSuspendState {
  let parsed: { paused?: unknown; pausedAt?: unknown; pausedMs?: unknown;
    intervals?: unknown } | undefined;
  try { parsed = JSON.parse(readFileSync(pauseControlPath(directory), "utf8")) as typeof parsed; }
  catch { return { paused: false, pausedMs: 0, intervals: [] }; }
  const intervals = Array.isArray(parsed?.intervals)
    ? (parsed!.intervals as Array<{ from?: unknown; to?: unknown }>)
      .filter(entry => typeof entry?.from === "string")
      .map(entry => ({ from: entry.from as string, to: typeof entry.to === "string" ? entry.to : null }))
    : [];
  return { paused: parsed?.paused === true, intervals,
    pausedMs: typeof parsed?.pausedMs === "number" && Number.isFinite(parsed.pausedMs) ? parsed.pausedMs : 0 };
}

/** Freeze the schedule: the interval opens now and is closed by a resume. */
export function writeVibePause(directory: string, reason?: string): VibeSuspendState {
  const previous = readVibeSuspend(directory);
  if (previous.paused) return previous;
  const intervals = [...previous.intervals.filter(interval => interval.to !== null),
    { from: new Date().toISOString(), to: null }];
  const value = { version: 1, paused: true, pausedMs: previous.pausedMs, intervals,
    ...(reason ? { reason } : {}) };
  const path = pauseControlPath(directory);
  const temporary = `${path}.pending`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return { paused: true, pausedMs: previous.pausedMs, intervals };
}

/** Reopen the schedule; `pausedMs` is the total frozen time so far. */
export function clearVibePause(directory: string): VibeSuspendState {
  const previous = readVibeSuspend(directory);
  if (!previous.paused) return previous;
  const now = new Date();
  const open = previous.intervals.findIndex(interval => interval.to === null);
  const intervals = previous.intervals.map((interval, index) => index === open
    ? { from: interval.from, to: now.toISOString() } : interval);
  const lastPaused = open >= 0 ? Date.parse(intervals[open]!.from) : Number.NaN;
  const pausedMs = previous.pausedMs + (Number.isFinite(lastPaused) ? Math.max(0, now.getTime() - lastPaused) : 0);
  const value = { version: 1, paused: false, pausedMs, intervals };
  const path = pauseControlPath(directory);
  const temporary = `${path}.pending`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return { paused: false, pausedMs, intervals };
}

/**
 * The supervisor is a separate executable entry point, so it re-proves what the
 * launcher proved instead of trusting inherited argv: a direct invocation gets
 * the same workspace guard, the same claim identity and a run directory that
 * belongs to the lane it claims to supervise.
 */
function proveReservation(directory: string, serialized: string): { lane: string; main: string; active: string } {
  const refusal = "Vibe headless supervisor requires a valid worktree reservation";
  let reservation: VibeReservation;
  try { reservation = JSON.parse(serialized) as VibeReservation; }
  catch { throw new Error(refusal); }
  const lane = realpathSync(process.cwd());
  if (reservation.lane !== lane || !/^[0-9a-f]{32}$/.test(reservation.token ?? "") ||
      !Number.isSafeInteger(reservation.holder) || reservation.holder <= 1) throw new Error(refusal);
  const { lane: provenLane, main } = dedicatedWorktree(lane);
  if (provenLane !== lane || main !== reservation.main) throw new Error(refusal);
  const active = join(lane, ".tmp", "vibe-active");
  let claim: VibeReservation & { claimedAt?: number };
  try { claim = JSON.parse(readFileSync(join(active, "claim"), "utf8")); }
  catch { throw new Error(refusal); }
  if (claim.token !== reservation.token || claim.holder !== reservation.holder || claim.lane !== lane || claim.main !== main) {
    throw new Error(refusal);
  }
  // Re-check the delegation proof the launcher recorded: a direct invocation can
  // copy a claim file but cannot make an exhausted budget allow a launch.
  const delegation = claim.delegation;
  if (!delegation || !Number.isSafeInteger(delegation.depth) || !canDelegateAtDepth(delegation.depth)) {
    throw new Error("Vibe headless supervisor requires an authorized conductor or swarm with delegation budget");
  }
  const runs = join(lane, ".h2a", "runs");
  if (dirname(directory) !== runs) throw new Error(refusal);
  return { lane, main, active };
}

async function supervise(directory: string, idleMs: number, maxDurationMs: number, serialized: string, args: string[]): Promise<void> {
  const stdout = join(directory, "output.log");
  const stderr = join(directory, "stderr.log");
  let state: "done" | "failed" | "stalled" = "failed";
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let error: string | undefined;
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  let active: string | undefined;
  try {
    const proven = proveReservation(directory, serialized);
    active = proven.active;
    recordLane({ id: basename(directory), cwd: proven.lane, scope: proven.main });
    const temp = join(proven.lane, ".tmp");
    if (realpathSync(temp) !== temp || [process.env.TMPDIR, process.env.TMP, process.env.TEMP].some(path => path !== temp) ||
        process.env.VIBE_ENABLE_MCP !== "false" || process.env.VIBE_MCP_SERVERS !== "[]") {
      throw new Error("Vibe headless requires worktree-local temporary storage and MCP disabled");
    }
    assertNoEffectiveMcpConfig(proven.lane, process.env);
    // The supervisor is the only writer of this run's private files.
    stdoutFd = openSync(stdout, "wx", 0o600);
    stderrFd = openSync(stderr, "wx", 0o600);
    const child = spawn("vibe", args, { detached: true, stdio: ["ignore", stdoutFd, stderrFd] });
    const killGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, sig); }
      catch (killError) { if ((killError as NodeJS.ErrnoException).code !== "ESRCH") throw killError; }
    };
    let stopReason: "stalled" | "time-limit" | "interrupted" | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (reason: NonNullable<typeof stopReason>) => {
      if (stopReason) return;
      stopReason = reason;
      killGroup("SIGTERM");
      // A suspended tree cannot act on SIGTERM: wake it so the grace delay is
      // an actual delay and not an invisible pause before the SIGKILL.
      killGroup("SIGCONT");
      escalation = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
    };
    const onSignal = () => stop("interrupted");
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    const isStalled = createVibeIdleWatchdog(idleMs);
    // Both limits are measured on RUN time, never wall time: a paused run owes
    // its budget and its watchdog nothing while it is suspended.
    let startedAt = performance.now();
    let frozenMs = 0;
    let frozenAt: number | undefined;
    let suspended = false;
    // A SIGSTOP aimed at the supervisor itself is invisible while it lasts: the
    // poll that would have noticed simply did not run. The gap between two
    // consecutive ticks is therefore the only evidence of it, and a gap far
    // longer than the tick interval is time the run must not be charged.
    let lastTickAt = startedAt;
    let tickMs = 0;
    /** When the tree was last seen stopped by someone else, if it still is. */
    let externallySuspendedAt: number | undefined;
    const runNow = () => (frozenAt === undefined ? performance.now() : frozenAt) - startedAt - frozenMs;
    const suspend = (reason: string) => {
      if (suspended || stopReason) return;
      suspended = true;
      frozenAt = performance.now();
      killGroup("SIGSTOP");
      writeVibePause(directory, reason);
    };
    const resume = () => {
      if (!suspended) return;
      suspended = false;
      const reopened = clearVibePause(directory);
      frozenMs = reopened.pausedMs;
      frozenAt = undefined;
      // The watchdog must not count the suspension as idleness.
      isStalled(performance.now(), undefined, 0);
      killGroup("SIGCONT");
    };
    // Credit a gap the supervisor could not observe as frozen time.
    const accountUnobservedGap = (now: number) => {
      if (tickMs <= 0) return;
      const gap = now - lastTickAt;
      if (gap > tickMs * 4) frozenMs += gap - tickMs;
      lastTickAt = now;
    };
    const onPauseSignal = () => suspend("signal");
    process.once("SIGUSR1", onPauseSignal);
    tickMs = Math.max(50, Math.min(PAUSE_POLL_MS, Math.floor(idleMs / 4)));
    const poll = setInterval(() => {
      if (!child.pid || stopReason) return;
      const at = performance.now();
      accountUnobservedGap(at);
      const snapshot = readVibeSuspend(directory);
      if (snapshot.paused) { suspend("control-file"); return; }
      if (suspended) resume();
      const bytes = fstatSync(stdoutFd!).size + fstatSync(stderrFd!).size;
      const deps = procReaderDeps(child.pid);
      // A tree stopped from outside (a bare SIGSTOP on the lane) is suspended,
      // not slow: the watchdog must not read kernel silence as a stall, and the
      // run must not be charged for the time it spends frozen. `runNow()`
      // already subtracts `frozenMs`, so the interval is credited exactly once.
      if (isTreeStopped(child.pid, deps) === true) {
        externallySuspendedAt ??= at;
        isStalled(runNow(), undefined, 0);
        return;
      }
      if (externallySuspendedAt !== undefined) {
        frozenMs += at - externallySuspendedAt;
        externallySuspendedAt = undefined;
        // Resuming is progress, not idleness: the watchdog restarts from here.
        isStalled(runNow(), undefined, 0);
      }
      const cpu = readProcessTreeCpuMs(child.pid, deps);
      if (isStalled(runNow(), cpu, bytes)) stop("stalled");
    }, tickMs);
    // Measured on run time: a resumed run gets exactly the budget it was given.
    const wallTimer = setInterval(() => {
      if (!suspended && runNow() >= maxDurationMs) stop("time-limit");
    }, Math.max(50, Math.min(1_000, Math.floor(maxDurationMs / 4))));
    try {
      [exitCode, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolveExit, reject) => {
        child.once("error", reject);
        child.once("close", (code, sig) => resolveExit([code, sig]));
      });
    } finally {
      clearInterval(poll);
      clearInterval(wallTimer);
      clearTimeout(escalation);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGUSR1", onPauseSignal);
      // Reap any remaining command descendants in the Vibe process group.
      killGroup("SIGKILL");
    }
    // A budget that is up is a failure even when the process exits cleanly
    // while it is being stopped: only the deadline itself decides success.
    if (stopReason === "time-limit") {
      state = "failed";
      error = `Vibe stopped: time-limit (maxDurationMs=${maxDurationMs})`;
    } else if (stopReason === "stalled") {
      state = "stalled";
      error = `Vibe stalled for ${idleMs} ms with no CPU or output progress`;
    } else if (stopReason) error = `Vibe stopped: ${stopReason}`;
    else if (exitCode !== 0) error = `Vibe exited with ${signal ?? `code ${exitCode}`}`;
    else if (fstatSync(stdoutFd).size === 0) error = "Vibe exited successfully without output";
    else state = "done";
  } catch (cause) {
    error = (cause as Error).message;
  } finally {
    if (stdoutFd !== undefined) closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
    rmSync(join(directory, "prompt"), { force: true });
  }
  const final = join(directory, "result.json");
  const temporary = `${final}.pending`;
  // A run stopped while suspended still reports the time it actually spent
  // running, and the intervals it spent frozen.
  const suspend = clearVibePause(directory);
  writeFileSync(temporary, `${JSON.stringify({ kind: state === "done" ? "h2a.run.completion" : "h2a.run.failure",
    version: 1, state, exitCode, signal, maxDurationMs, idleTimeoutMs: idleMs,
    ...(suspend.intervals.length > 0 ? { pausedMs: suspend.pausedMs, pausedIntervals: suspend.intervals } : {}),
    ...(error ? { error, code: state === "stalled" ? "vibe-stalled" : "vibe-process-failed", retrySafe: false } : {}) })}\n`,
  { mode: 0o600, flag: "wx" });
  renameSync(temporary, final);
  if (active) recordLane({ id: basename(directory), cwd: process.cwd(), close_reason: state });
  if (active) rmSync(active, { recursive: true, force: true });
}

/**
 * Where one run keeps its state inside a workspace. `name` has already been
 * validated at launch, so a caller pausing a run uses the same directory the
 * supervisor publishes to.
 */
function runDirectory(workspace: string, name: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error("Vibe headless requires a valid run name");
  return join(realpathSync(workspace), ".h2a", "runs", name);
}

/**
 * Pause or resume one headless Vibe run by name.
 *
 * The call is deliberately a request, not a signal: it writes the control file
 * the supervisor already polls, so pausing a finished run is a no-op it can
 * report honestly instead of a signal aimed at a recycled pid.
 */
export function setVibeHeadlessSuspend(
  workspace: string, name: string, paused: boolean,
): { readonly name: string; readonly directory: string } & VibeSuspendState & { readonly state: string } {
  const directory = runDirectory(workspace, name);
  let state = "running";
  try { state = (JSON.parse(readFileSync(join(directory, "result.json"), "utf8")) as { state?: string }).state ?? state; }
  catch { /* No receipt yet: the run is still going. */ }
  if (state !== "running" && state !== "done" && state !== "failed" && state !== "stalled") state = "running";
  if (state === "done" || state === "failed" || state === "stalled") {
    return { name, directory, state, ...readVibeSuspend(directory) };
  }
  const suspend = paused ? writeVibePause(directory, "cli") : clearVibePause(directory);
  return { name, directory, state: suspend.paused ? "paused" : "running", ...suspend };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , directory, idleMs, maxDurationMs, serialized, ...args] = process.argv;
  if (directory && idleMs && maxDurationMs && serialized) {
    await supervise(directory, Number(idleMs), vibeMaxDuration(Number(maxDurationMs)), serialized, args);
  }
}

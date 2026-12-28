import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { assertAgentLaunchModel, assertAgentLaunchPrompt } from "./agent-launch-args.js";
import { scrubCallerSessionEnv } from "./caller-session-env.js";
import { canDelegateAtDepth, childDepthEnvValue, DEPTH_ENV, inheritedDepthBudget } from "./delegate.js";
import { readProcessTreeCpuMs } from "./proc-cpu.js";
import { procReaderDeps } from "./tmux.js";
import { recordLane } from "./lane-journal.js";
import {
  readyVibeGate, resolveVibeGate, vibeGateCommand, VIBE_GATE_ENV, VIBE_GATE_TIMEOUT_CODE, VIBE_GATE_TIMEOUT_EXIT,
} from "./vibe-gate.js";
import {
  assertVibeKeyringSupervised, loadVibeKeyringHome, VIBE_ENV_FILE_ENV,
  verifyVibeKeyringHome, vibeKeyringBus, vibeKeyringConfigured, vibeKeyringDiagnostic, VibeKeyringError,
} from "./vibe-keyring.js";

export { VIBE_ENV_FILE_ENV } from "./vibe-keyring.js";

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
const VIBE_KEY_VAR = "MISTRAL_API_KEY";
const MAX_STDERR_TAIL_BYTES = 16_384;
const GATE_VIBE_READY = "ready";
const GATE_DOTENV_REFUSED = "dotenv";
const GATE_STATUS_WRITE_ERROR = "The Vibe gate shim could not write its private status file";
/** Bound on proving a SIGKILLed Vibe process group is gone before teardown. */
const GROUP_REAP_MS = 5_000;
export const DEFAULT_VIBE_COMPLETION_MARKER = "DONE";
export const DEFAULT_VIBE_MAX_RESUMES = 4;
export const MAX_VIBE_RESUMES = 10;
const MAX_COMPLETION_MARKER_LEN = 128;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type VibeDelegationCheck = (lane: string, main: string) => void;

type VibeCompletionGuard = {
  readonly sessionId: string;
  readonly completionMarker: string;
  readonly maxResumes: number;
};

type VibeAttemptRecord = {
  readonly attempt: number;
  readonly mode: "initial" | "resume";
  readonly sessionId: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly markerFound: boolean;
};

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
  readonly keyringHome?: string;
  /** Completion contract + fixed session identity for bounded intent-stop resume. */
  readonly guard?: VibeCompletionGuard;
  /** Supervisor pid, stamped by the supervisor itself once it proves the claim; reap liveness prefers it over `holder`. */
  supervisor?: number;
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
  /** Expected end marker on the final line of a completed attempt (default "DONE"). */
  completionMarker?: string;
  /** Bounded automatic --resume attempts on exit 0 without completion marker (default 4). */
  maxResumes?: number;
  detached: boolean;
  h2aSidecar: boolean;
  delegation?: { delegatorInstance: string };
  delegationEnv?: Readonly<NodeJS.ProcessEnv>;
  /** Workstation .env that supplies MISTRAL_API_KEY (only that variable) when the launch env has none. */
  envFile?: string;
  /** Live-session probe used by the exclusive reservation; defaults to no occupant. */
  liveSessions?: (lane: string) => readonly string[];
};

function vibeCompletionMarker(value: string = DEFAULT_VIBE_COMPLETION_MARKER): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_COMPLETION_MARKER_LEN ||
      /[\0\r\n]/.test(value) || value.trim() !== value) {
    throw new Error(`Vibe completion marker must be a trimmed non-empty string of at most ${MAX_COMPLETION_MARKER_LEN} characters without newlines`);
  }
  return value;
}

function initialPromptWithMarker(prompt: string, marker: string): string {
  return `${prompt}${prompt.endsWith("\n") ? "" : "\n"}\n`
    + `Finish your final response with ${marker} on its own line once the task is complete.\n`;
}

function vibeMaxResumes(value: number = DEFAULT_VIBE_MAX_RESUMES): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_VIBE_RESUMES) {
    throw new Error(`Vibe max resumes must be an integer between 0 and ${MAX_VIBE_RESUMES}`);
  }
  return value;
}

/**
 * True only when the attempt's last non-empty output line matches `marker`
 * (either directly in plain text or in the last non-metadata assistant JSONL
 * event). Trailing user/system/tool events or mid-line mentions never count.
 */
export function vibeOutputHasCompletionMarker(output: string, marker: string = DEFAULT_VIBE_COMPLETION_MARKER): boolean {
  const lines = output.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (line === marker) return true;
    if (line.startsWith("{")) {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { return false; }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const role = typeof record.role === "string" ? record.role : undefined;
        if (role === "user" || role === "system" || role === "tool") return false;
        const text = typeof record.content === "string" ? record.content
          : typeof record.result === "string" ? record.result
            : typeof record.text === "string" ? record.text
              : typeof (record.message as { content?: unknown } | undefined)?.content === "string"
                ? (record.message as { content: string }).content
                : undefined;
        if (text !== undefined) {
          const textLines = text.split(/\r?\n/).map(entry => entry.trim()).filter(Boolean);
          return textLines.length > 0 && textLines[textLines.length - 1] === marker;
        }
        continue;
      }
    }
    return false;
  }
  return false;
}

function readOutputSlice(fd: number, start: number, end: number): string {
  const length = end - start;
  if (length <= 0) return "";
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, start + offset);
    if (read === 0) break;
    offset += read;
  }
  return buffer.subarray(0, offset).toString("utf8");
}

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

/**
 * The lane/main pair a headless Vibe run is confined to. Exported so a caller
 * can compute the delegation verdict (which is per lane) BEFORE reserving
 * anything: the launcher and the supervisor both re-derive it, never trust it.
 */
function keepVibeEnvironmentName(key: string, keyring: boolean): boolean {
  const upper = key.toUpperCase();
  return upper !== VIBE_KEY_VAR && (!keyring ||
    (upper !== VIBE_ENV_FILE_ENV &&
      (!upper.startsWith("VIBE_") || key === VIBE_GATE_ENV)));
}

function inheritedVibeEnvironment(keyring: boolean): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.keys(process.env).filter(key => keepVibeEnvironmentName(key, keyring))
    .map(key => [key, process.env[key]]));
}

export function dedicatedRunWorktree(workspace: string, keyring = false): { lane: string; main: string } {
  const refusal = "Vibe headless requires the root of a dedicated linked Git worktree outside the home directory itself and system temporary directories";
  try {
    const lane = realpathSync(workspace);
    if (!lstatSync(join(lane, ".git")).isFile() || lane === realpathSync(homedir()) ||
        /^\/(?:private\/)?(?:tmp|var\/tmp)(?:\/|$)/.test(lane)) throw new Error(refusal);
    const env = inheritedVibeEnvironment(keyring);
    for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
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

function buildEnvironment(lane: string, temp: string, depth: number, keyringHome?: string): NodeJS.ProcessEnv {
  const env = inheritedVibeEnvironment(keyringHome !== undefined);
  scrubCallerSessionEnv(env, "vibe");
  if (keyringHome !== undefined) Object.assign(env, vibeKeyringBus(env, keyringHome), {
    VIBE_HOME: keyringHome, VIBE_TOKEN_STORE: "keyring", VIBE_EXPERIMENTAL_SHARED_APP_SERVER: "0",
  });
  return { ...env, PWD: lane, TMPDIR: temp, TMP: temp, TEMP: temp,
    H2A_SESSION_CLASS: "background", [DEPTH_ENV]: childDepthEnvValue(depth) };
}

/** Remove every occurrence of a secret from text that may reach a log or an error. */
export function scrubSecret(text: string, secret: string | undefined): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}

/** Refuse malformed credentials by name only, before spawn can echo a NUL-containing value. */
function validApiKey(value: string): string {
  const key = value.trim();
  if (!key || /[\0\r\n]/.test(key)) throw new Error(`${VIBE_KEY_VAR} is malformed`);
  return key;
}

/**
 * Accepted shapes for the value of one `.env` assignment. `parseEnv` follows
 * dotenv and silently accepts a quote that is never closed, taking the rest of
 * the file as the value: a truncated or hand-edited `.env` then yields a
 * plausible-looking secret instead of a refusal. Every shape is anchored, so a
 * closed value may only be followed by an inline comment.
 */
const ENV_VALUE_SHAPES = [
  /^\s*(?:#.*)?$/, // An empty value is a missing key, not a malformed one.
  /^\s*[^'"`#\s][^'"`#]*(?:\s+#.*)?\s*$/,
  /^\s*'[^']*'\s*(?:#.*)?$/,
  /^\s*"(?:[^"\\]|\\.)*"\s*(?:#.*)?$/,
  /^\s*`(?:[^`\\]|\\.)*`\s*(?:#.*)?$/,
];

const KEY_ASSIGNMENT = new RegExp(`^(?:\\s*export\\s+)?${VIBE_KEY_VAR}\\s*=(.*)$`);

/**
 * Refuse a `.env` whose assignment of the key is syntactically broken. Reported
 * by name only: a credential that cannot be used is never echoed either. A key
 * lives on one line, so a value that opens a quote without closing it on the
 * same line can only be a broken file, whatever dotenv makes of the rest.
 */
function assertApiKeySyntax(text: string): void {
  for (const line of text.split("\n")) {
    const value = KEY_ASSIGNMENT.exec(line.replace(/\r$/, ""))?.[1];
    if (value !== undefined && !ENV_VALUE_SHAPES.some(shape => shape.test(value))) {
      throw new Error(`${VIBE_KEY_VAR} is malformed`);
    }
  }
}

/**
 * Vibe routes DeepSeek through the mistral provider and exits silently when
 * MISTRAL_API_KEY is empty and no keyring is reachable. Resolve that one
 * variable, by name, from the configured workstation .env; refuse the launch
 * when none is found. The value is never logged, put in argv or in an error.
 * `parseEnv` gives full dotenv semantics (quotes, inline comments,
 * multi-line values) without modifying `process.env`.
 */
export function resolveVibeApiKey(launchEnv: Readonly<NodeJS.ProcessEnv>, configEnv: Readonly<NodeJS.ProcessEnv>,
  envFile?: string): string {
  const present = launchEnv[VIBE_KEY_VAR]?.trim();
  if (present) return validApiKey(present);
  const path = envFile ?? configEnv[VIBE_ENV_FILE_ENV];
  if (!path || !path.trim()) {
    throw new Error(`${VIBE_KEY_VAR} is missing and no workstation .env is configured (set ${VIBE_ENV_FILE_ENV})`);
  }
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    // An absent file and an unreadable one need different remedies, so only a
    // real absence is reported as a missing credential.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`${VIBE_KEY_VAR} is unreadable from the configured workstation .env`);
    }
    throw new Error(`${VIBE_KEY_VAR} is missing: the configured workstation .env does not exist`);
  }
  assertApiKeySyntax(text);
  const value = parseEnv(text)[VIBE_KEY_VAR];
  if (!value || !value.trim()) {
    throw new Error(`${VIBE_KEY_VAR} is missing from the configured workstation .env`);
  }
  return validApiKey(value);
}

/** The launcher hands the key to the supervisor through this private file, never its environment or argv. */
function readKeyFile(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${VIBE_KEY_VAR} is unreadable from the private handoff file`);
  }
}

/**
 * Forwards a child stream to `fd`, expurging the key before anything reaches
 * disk, including a key split across chunks (held back until decided).
 */
function scrubbedWriter(fd: number, secret: string | undefined) {
  const decoder = new StringDecoder("utf8");
  let held = "";
  let flushed = false;
  const emit = (text: string) => { if (text) writeSync(fd, scrubSecret(text, secret)); };
  return {
    write(chunk: Buffer): void {
      if (!secret) { writeSync(fd, chunk); return; }
      const pending = held + decoder.write(chunk);
      let hold = 0;
      for (let n = Math.min(secret.length - 1, pending.length); n > 0; n--) if (secret.startsWith(pending.slice(-n))) { hold = n; break; }
      held = hold > 0 ? pending.slice(-hold) : "";
      emit(pending.slice(0, pending.length - hold));
    },
    flush(): void {
      if (flushed) return;
      flushed = true;
      if (secret) emit(held + decoder.end());
      held = "";
    },
  };
}

function executableOnPath(name: string, pathValue: string | undefined): string | undefined {
  for (const dir of (pathValue ?? "/usr/bin:/bin").split(delimiter)) {
    const candidate = resolve(dir, name);
    // Vibe installed by uv is commonly a symlink. Keep its invocation path.
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate; } } catch { /* Keep looking. */ }
  }
  return undefined;
}

const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

function keyringGateShim(home: string, executable: string, path: string, statusPath: string): string {
  const keyringModule = new URL("./vibe-keyring.js", import.meta.url).href;
  const preflight = `
    import { writeFileSync } from "node:fs";
    import { assertVibeDotenvAbsent } from ${JSON.stringify(keyringModule)};
    let status = ${JSON.stringify(GATE_VIBE_READY)};
    try { assertVibeDotenvAbsent(${JSON.stringify(home)}); }
    catch { status = ${JSON.stringify(GATE_DOTENV_REFUSED)}; process.exitCode = 1; }
    try { writeFileSync(${JSON.stringify(statusPath)}, status, { mode: 0o600, flag: "wx" }); }
    catch { console.error(${JSON.stringify(GATE_STATUS_WRITE_ERROR)}); process.exitCode = 1; }
  `;
  return `#!/bin/sh\n${shellQuote(process.execPath)} --input-type=module -e ${shellQuote(preflight)} || exit $?\n`
    + `export PATH=${shellQuote(path)}\nexec ${shellQuote(executable)} "$@"\n`;
}

function readOptional(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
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
function reserveWorktree(lane: string, main: string, temp: string, depth: number, guard: VibeCompletionGuard,
  keyringHome: string | undefined): VibeReservation {
  const active = join(temp, "vibe-active");
  const claim = join(active, "claim");
  const reservation: VibeReservation = { lane, main, holder: process.pid, token: randomToken(), delegation: { depth },
    guard, ...(keyringHome === undefined ? {} : { keyringHome }) };
  try { mkdirSync(active, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const previous = readOptional(claim);
    let holder: number | undefined;
    let supervisor: number | undefined;
    try {
      const parsed = previous === undefined ? undefined : JSON.parse(previous) as { holder?: number; supervisor?: number };
      holder = parsed?.holder;
      supervisor = parsed?.supervisor;
    }
    catch { throw new Error("This worktree holds an unreadable Vibe run reservation in .tmp/vibe-active"); }
    if (holder === undefined) throw new Error("This worktree already has a Vibe run reservation in .tmp/vibe-active");
    // The supervisor outlives the launcher by design, so its pid is the
    // liveness that matters when the launcher stamped it: a dead supervisor
    // is reaped even while its launcher lives on, a live one blocks even
    // after its launcher exits.
    const livePid = Number.isSafeInteger(supervisor) && supervisor! > 1 ? supervisor! : holder;
    if (processAlive(livePid)) throw new Error("This worktree already has a Vibe run reservation in .tmp/vibe-active");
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

/** The token a supervisor was handed, when its serialized claim still parses. */
function reservationToken(serialized: string): string | undefined {
  const token = parseReservation(serialized)?.token;
  return typeof token === "string" && /^[0-9a-f]{32}$/.test(token) ? token : undefined;
}

function parseReservation(serialized: string): VibeReservation | undefined {
  try { return JSON.parse(serialized) ?? undefined; }
  catch { return undefined; }
}

/**
 * Release a reservation only while the claim on disk is still ours: a
 * successor that reaped a dead holder must never lose its claim to a late
 * cleanup from the run it replaced.
 */
function releaseReservation(active: string, token: string): void {
  let current: unknown;
  try { current = JSON.parse(readFileSync(join(active, "claim"), "utf8")); }
  catch { return; }
  if ((current as { token?: unknown })?.token !== token) return;
  rmSync(active, { recursive: true, force: true });
}

/** Record this supervisor's pid in the claim it proved: the supervisor is the
 * single writer to `.tmp/vibe-active`, so a launcher can no longer race its
 * release of a fast-exiting run (ENOTEMPTY, then a missing receipt, #767). */
function stampSupervisor(active: string, token: string): void {
  const claim = join(active, "claim");
  try {
    const current = JSON.parse(readFileSync(claim, "utf8")) as VibeReservation;
    if (current.token !== token) return;
    const staged = `${claim}.supervisor`;
    writeFileSync(staged, `${JSON.stringify({ ...current, supervisor: process.pid })}\n`, { mode: 0o600, flag: "wx" });
    renameSync(staged, claim);
  } catch { /* The holder pid remains the liveness fallback. */ }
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
  maxDurationMs: number = DEFAULT_BUILD_DURATION_MS, sessionId?: string): string[] {
  if (model !== undefined) assertAgentLaunchModel(model);
  if (sessionId !== undefined && !UUID_RE.test(sessionId)) throw new Error("Vibe headless sessionId must be a UUID");
  return ["--prompt-file", promptFile, ...(model ? ["--model", model] : []),
    ...(effort ? ["--thinking", effort] : []), "--workdir", workspace, "--auto-approve",
    "--output", "streaming", "--time-limit", String(vibeTimeLimitSeconds(maxDurationMs)),
    ...(sessionId ? ["--session-id", sessionId] : [])];
}

export function buildVibeHeadlessResumeArgs(promptFile: string, workspace: string, sessionId: string,
  maxDurationMs: number = DEFAULT_BUILD_DURATION_MS): string[] {
  if (!UUID_RE.test(sessionId)) throw new Error("Vibe headless sessionId must be a UUID");
  return ["--prompt-file", promptFile, "--resume", sessionId, "--workdir", workspace, "--auto-approve",
    "--output", "streaming", "--time-limit", String(vibeTimeLimitSeconds(maxDurationMs))];
}

export async function launchVibeHeadless(run: VibeRun, authorize?: VibeDelegationCheck, onSpawn?: (pid: number) => void,
  internal?: { configDirectory: string; supervisorEntrypoint: string }) {
  let apiKey: string | undefined;
  let runDir: string | undefined;
  let reserved: string | undefined;
  let reservedToken: string | undefined;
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
    const completionMarker = vibeCompletionMarker(run.completionMarker);
    const maxResumes = vibeMaxResumes(run.maxResumes);
    const keyringConfigured = vibeKeyringConfigured(internal?.configDirectory);
    const { lane, main } = dedicatedRunWorktree(run.workspace, keyringConfigured);
    authorize(lane, main);
    const keyringHome = loadVibeKeyringHome([process.env[VIBE_ENV_FILE_ENV], run.delegationEnv?.[VIBE_ENV_FILE_ENV], run.envFile]
      .some(pointer => Boolean(pointer?.trim())), internal?.configDirectory);
    // An occupied worktree is refused before anything is created, so a refusal
    // leaves no partial run tree behind.
    assertNoOccupant(lane, run.liveSessions?.(lane) ?? []);
    // A gate configured but not executable refuses here, before anything exists.
    // Only the validated absolute path travels: the supervisor resolves its own
    // env against the lane's cwd, not the launcher's.
    const configured = resolveVibeGate(keyringHome === undefined ? run.delegationEnv ?? process.env : {
      ...inheritedVibeEnvironment(true), [VIBE_GATE_ENV]: run.delegationEnv?.[VIBE_GATE_ENV] ?? process.env[VIBE_GATE_ENV],
    });
    const gate = configured === undefined ? undefined : readyVibeGate(configured);
    if (gate?.reason) throw new Error(gate.reason);
    const gatePath = gate?.path;
    if (keyringHome === undefined) apiKey = resolveVibeApiKey(process.env, run.delegationEnv ?? process.env, run.envFile);
    const env = buildEnvironment(lane, join(lane, ".tmp"), depth, keyringHome);
    const temp = localDirectory(lane, ".tmp");
    const runs = localDirectory(localDirectory(lane, ".h2a"), "runs");
    const directory = join(runs, run.name);
    const promptFile = join(directory, "prompt");
    const sessionId = randomUUID();
    const guard: VibeCompletionGuard = { sessionId, completionMarker, maxResumes: keyringHome === undefined ? maxResumes : 0 };
    const args = buildVibeHeadlessArgs(promptFile, lane, run.model, run.effort, maxDurationMs, sessionId);
    const reservation = reserveWorktree(lane, main, temp, depth, guard, keyringHome);
    reserved = join(temp, "vibe-active");
    reservedToken = reservation.token;
    // Exclusive name reservation shared by MCP and CLI. A prior receipt is immutable.
    mkdirSync(directory, { mode: 0o700 });
    runDir = directory;
    writeFileSync(promptFile, initialPromptWithMarker(run.prompt, completionMarker), { mode: 0o600, flag: "wx" });
    // The key reaches the supervisor through this private file only.
    if (apiKey !== undefined) writeFileSync(join(directory, "api-key"), apiKey, { mode: 0o600, flag: "wx" });
    const child = spawn(process.execPath, [internal?.supervisorEntrypoint ?? fileURLToPath(import.meta.url), directory, String(idleMs),
      String(maxDurationMs), JSON.stringify(reservation), ...args], {
      cwd: lane, detached: true, stdio: "ignore",
      env: { ...env, H2A_LANE_CONDUCTOR: run.delegation?.delegatorInstance ?? process.env.H2A_LANE_CONDUCTOR,
        ...(gatePath === undefined ? {} : { [VIBE_GATE_ENV]: gatePath }) },
    });
    const pid = await new Promise<number>((resolvePid, reject) => {
      child.once("error", reject);
      child.once("spawn", () => resolvePid(child.pid!));
    });
    child.unref();
    runDir = undefined; // The supervisor exclusively owns the output and prompt from here.
    reserved = undefined;
    reservedToken = undefined;
    try { onSpawn?.(pid); } catch { /* A started supervisor still owns its durable receipt. */ }
    return { kind: "h2a.run.result", version: 1, apiVersion: "h2a.run/v1", ok: true, state: "started",
      session: { id: run.name, host: "process", profile: "vibe", workspace: lane, mode: "headless",
        background: true, gateway: "direct", h2aSidecar: false, pid,
        ...(run.model ? { model: run.model, modelSource: "launch-argument", effectiveModel: "unknown" } : {}) },
      attach: null, logs: { path: join(directory, "output.log"), stderr: join(directory, "stderr.log") },
      result: { path: join(directory, "result.json") },
      limits: { maxDurationMs, effectiveMaxDurationMs: maxDurationMs, idleTimeoutMs: idleMs } } as const;
  } catch (error) {
    // Same token-checked release as every other path: never remove another launch's claim.
    if (reserved && reservedToken) releaseReservation(reserved, reservedToken);
    if (runDir) rmSync(runDir, { recursive: true, force: true });
    const keyringError = error instanceof VibeKeyringError ? error : undefined;
    const raw = (error as NodeJS.ErrnoException).code === "EEXIST"
      ? "Vibe headless name already exists in this worktree; choose a new name" : (error as Error).message;
    // A spawn failure can echo the rejected value; the key never rides along.
    const message = keyringError?.message ?? scrubSecret(raw, apiKey);
    return { kind: "h2a.run.failure", version: 1, state: "not-started", code: keyringError?.code ?? FAILURE_CODE,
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

/** Wait, bounded on the monotonic clock, until a SIGKILLed Vibe process group is
 * gone: only ESRCH proves it, so a deadline, a persistent EPERM or an
 * unexpected error all report failure, never a success over a live child. */
export async function reapVibeGroup(group: number | undefined, deps: {
  now?: () => number; probe?: (group: number) => void; sleep?: (ms: number) => Promise<void>;
} = {}): Promise<boolean> {
  if (!group) return true;
  const now = deps.now ?? (() => performance.now());
  const probe = deps.probe ?? ((target: number) => process.kill(-target, 0));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const deadline = now() + GROUP_REAP_MS;
  while (now() < deadline) {
    try { probe(group); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return true;
      if (code !== "EPERM") return false;
    }
    await sleep(10);
  }
  return false;
}

/**
 * The supervisor is a separate executable entry point, so it re-proves what the
 * launcher proved instead of trusting inherited argv: a direct invocation gets
 * the same workspace guard, the same claim identity and a run directory that
 * belongs to the lane it claims to supervise.
 */
function proveReservation(directory: string, reservation: VibeReservation | undefined, keyringConfigured: boolean): {
  lane: string; main: string; active: string; token: string; depth: number; guard?: VibeCompletionGuard; keyringHome?: string;
} {
  const refusal = "Vibe headless supervisor requires a valid worktree reservation";
  const lane = realpathSync(process.cwd());
  if (!reservation || reservation.lane !== lane || !/^[0-9a-f]{32}$/.test(reservation.token ?? "") ||
      !Number.isSafeInteger(reservation.holder) || reservation.holder <= 1) throw new Error(refusal);
  const { lane: provenLane, main } = dedicatedRunWorktree(lane, reservation.keyringHome !== undefined || keyringConfigured);
  if (provenLane !== lane || main !== reservation.main) throw new Error(refusal);
  const active = join(lane, ".tmp", "vibe-active");
  let claim: VibeReservation & { claimedAt?: number };
  try { claim = JSON.parse(readFileSync(join(active, "claim"), "utf8")); }
  catch { throw new Error(refusal); }
  if (claim.token !== reservation.token || claim.holder !== reservation.holder || claim.lane !== lane || claim.main !== main ||
      claim.keyringHome !== reservation.keyringHome ||
      (claim.keyringHome !== undefined && typeof claim.keyringHome !== "string")) {
    throw new Error(refusal);
  }
  // Re-check the delegation proof the launcher recorded: a direct invocation can
  // copy a claim file but cannot make an exhausted budget allow a launch.
  const delegation = claim.delegation;
  if (!delegation || !Number.isSafeInteger(delegation.depth) || !canDelegateAtDepth(delegation.depth)) {
    throw new Error("Vibe headless supervisor requires an authorized conductor or swarm with delegation budget");
  }
  let guard: VibeCompletionGuard | undefined;
  if (claim.guard !== undefined) {
    if (!claim.guard || typeof claim.guard.sessionId !== "string" || !UUID_RE.test(claim.guard.sessionId)) throw new Error(refusal);
    guard = { sessionId: claim.guard.sessionId,
      completionMarker: vibeCompletionMarker(claim.guard.completionMarker),
      maxResumes: vibeMaxResumes(claim.guard.maxResumes) };
  }
  const runs = join(lane, ".h2a", "runs");
  if (dirname(directory) !== runs) throw new Error(refusal);
  return { lane, main, active, token: reservation.token, depth: delegation.depth, ...(guard ? { guard } : {}),
    ...(claim.keyringHome === undefined ? {} : { keyringHome: claim.keyringHome }) };
}

type GuardedRunOutcome = {
  state: "done" | "incomplete" | "failed" | "stalled";
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error: string | undefined;
  code?: VibeKeyringError["code"];
  gateRebuffed: boolean;
  attempts: VibeAttemptRecord[];
};

async function runGuardedVibeAttempts(opts: {
  stdoutFd: number;
  stderrFd: number;
  resumePromptFile: string;
  workdir: string;
  command: string;
  initialArgs: readonly string[];
  idleMs: number;
  maxDurationMs: number;
  gate: string | undefined;
  gateStatusPath?: string | undefined;
  guard: VibeCompletionGuard | undefined;
  apiKey: string | undefined;
  keyringHome?: string;
  configDirectory?: string | undefined;
  childEnv: NodeJS.ProcessEnv;
  getInterrupted: () => boolean;
  setInterrupt: (fn: (() => void) | undefined) => void;
}): Promise<GuardedRunOutcome> {
  const { stdoutFd, stderrFd, resumePromptFile, workdir, command, initialArgs,
    idleMs, maxDurationMs, gate, gateStatusPath, guard, apiKey, keyringHome, configDirectory, childEnv,
    getInterrupted, setInterrupt } = opts;
  let state: GuardedRunOutcome["state"] = "failed";
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let error: string | undefined;
  let keyringFailure: VibeKeyringError | undefined;
  let gateRebuffed = false;
  let groupGone = true;
  const attempts: VibeAttemptRecord[] = [];
  const wrapped = vibeGateCommand(gate, command, [...initialArgs]);
  let stopReason: "stalled" | "time-limit" | "interrupted" | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  let activeInterrupt: (() => void) | undefined;
  // One wall budget bounds the initial attempt and every resume combined.
  const deadline = performance.now() + maxDurationMs;
  const wallTimer = setTimeout(() => {
    stopReason ??= "time-limit";
    activeInterrupt?.();
  }, maxDurationMs);
  const maxAttempts = guard && keyringHome === undefined ? guard.maxResumes + 1 : 1;
  try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (stopReason || getInterrupted()) {
        stopReason ??= "interrupted";
        state = "failed";
        error = `Vibe stopped: ${stopReason}${stopReason === "time-limit" ? ` (maxDurationMs=${maxDurationMs})` : ""}`;
        break;
      }
      const mode: "initial" | "resume" = attempt === 0 ? "initial" : "resume";
      const attemptStart = fstatSync(stdoutFd).size;
      let attemptWrapped = wrapped;
      if (mode === "resume" && guard) {
        const remainingMs = Math.max(1, Math.floor(deadline - performance.now()));
        writeFileSync(resumePromptFile,
          `Continue the previous task from where you stopped without restating intentions. ` +
          `Perform the required tool calls and finish your final response with ${guard.completionMarker} on its own line.\n`,
          { mode: 0o600 });
        attemptWrapped = vibeGateCommand(gate, command,
          buildVibeHeadlessResumeArgs(resumePromptFile, workdir, guard.sessionId, remainingMs));
      }
      const outWriter = scrubbedWriter(stdoutFd, apiKey);
      const errWriter = keyringHome === undefined ? scrubbedWriter(stderrFd, apiKey) : undefined;
      let stderrTail = Buffer.alloc(0);
      let stderrBytes = 0;
      if (keyringHome !== undefined) {
        verifyVibeKeyringHome(keyringHome, configDirectory);
        vibeKeyringBus(childEnv, keyringHome);
      }
      if (gateStatusPath !== undefined) rmSync(gateStatusPath, { force: true });
      const child = spawn(attemptWrapped.command, [...attemptWrapped.args],
        { detached: true, stdio: ["ignore", "pipe", "pipe"], env: childEnv });
      child.stdout!.on("data", (chunk: Buffer) => outWriter.write(chunk));
      child.stderr!.on("data", (chunk: Buffer) => {
        if (errWriter) errWriter.write(chunk);
        else {
          stderrBytes += chunk.length;
          const recent = chunk.subarray(Math.max(0, chunk.length - MAX_STDERR_TAIL_BYTES));
          const retained = stderrTail.subarray(Math.max(0, stderrTail.length + recent.length - MAX_STDERR_TAIL_BYTES));
          stderrTail = Buffer.concat([retained, recent]);
        }
      });
      const killGroup = (sig: NodeJS.Signals) => {
        if (!child.pid) return;
        try { process.kill(-child.pid, sig); }
        catch (killError) { if ((killError as NodeJS.ErrnoException).code !== "ESRCH") throw killError; }
      };
      let stopping = false;
      const stop = (reason: NonNullable<typeof stopReason>) => {
        if (stopping) return;
        stopping = true;
        stopReason ??= reason;
        killGroup("SIGTERM");
        escalation = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
      };
      activeInterrupt = () => stop(stopReason === "time-limit" ? "time-limit" : "interrupted");
      setInterrupt(activeInterrupt);
      if (stopReason || getInterrupted()) {
        stop(stopReason ?? "interrupted");
      }
      const isStalled = createVibeIdleWatchdog(idleMs);
      const watchdog = setInterval(() => {
        if (!child.pid || stopReason) return;
        const bytes = fstatSync(stdoutFd).size + fstatSync(stderrFd).size + stderrBytes;
        const cpu = readProcessTreeCpuMs(child.pid, procReaderDeps(child.pid));
        if (isStalled(performance.now(), cpu, bytes)) stop("stalled");
      }, Math.min(1_000, Math.floor(idleMs / 4)));
      try {
        [exitCode, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolveExit, reject) => {
          child.once("error", reject);
          child.once("close", (code, sig) => resolveExit([code, sig]));
        });
      } finally {
        outWriter.flush();
        errWriter?.flush();
        clearInterval(watchdog);
        clearTimeout(escalation);
        escalation = undefined;
        activeInterrupt = undefined;
        setInterrupt(undefined);
        killGroup("SIGKILL");
        groupGone = await reapVibeGroup(child.pid);
      }
      const attemptOutput = guard ? readOutputSlice(stdoutFd, attemptStart, fstatSync(stdoutFd).size) : "";
      const markerFound = guard ? vibeOutputHasCompletionMarker(attemptOutput, guard.completionMarker) : false;
      if (guard) {
        attempts.push({ attempt: attempt + 1, mode, sessionId: guard.sessionId, exitCode, signal, markerFound });
      }
      if (stopReason === "time-limit") {
        state = "failed";
        error = `Vibe stopped: time-limit (maxDurationMs=${maxDurationMs})`;
        break;
      }
      if (stopReason === "stalled") {
        state = "stalled";
        error = `Vibe stalled for ${idleMs} ms with no CPU or output progress`;
        break;
      }
      if (stopReason) { error = `Vibe stopped: ${stopReason}`; break; }
      let gateStatus: string | undefined;
      if (gateStatusPath !== undefined) {
        if (exitCode === 1 && stderrTail.toString("utf8").includes(GATE_STATUS_WRITE_ERROR)) {
          error = GATE_STATUS_WRITE_ERROR;
          break;
        }
        try { gateStatus = readOptional(gateStatusPath); }
        catch { error = "The Vibe gate shim's private status file could not be read"; break; }
      }
      if (gate !== undefined && gateStatus !== GATE_VIBE_READY && exitCode === VIBE_GATE_TIMEOUT_EXIT) {
        gateRebuffed = true;
        error = `the Vibe fleet gate waited past its timeout (exit ${exitCode}); Vibe was not started, wait for a lane to finish and launch again`;
        break;
      }
      if (keyringHome === undefined && exitCode !== 0) { error = `Vibe exited with ${signal ?? `code ${exitCode}`}`; break; }
      if (!groupGone) { error = `Vibe child process group did not exit within ${GROUP_REAP_MS} ms after SIGKILL`; break; }
      if (keyringHome !== undefined) {
        if (gateStatus === GATE_DOTENV_REFUSED) {
          keyringFailure = new VibeKeyringError("vibe-unverified-failure", keyringHome,
            "Verify that .env is absent before launching with the system keyring.");
          break;
        }
        if (gateStatusPath === undefined || gateStatus === GATE_VIBE_READY) {
          if (exitCode === 0 && (guard ? markerFound : fstatSync(stdoutFd).size > 0)) state = "done";
          else keyringFailure = vibeKeyringDiagnostic(stderrTail.toString("utf8"), keyringHome) ??
            new VibeKeyringError("vibe-unverified-failure", keyringHome);
          break;
        }
        error = `The Vibe gate shim did not report a valid private status (exited with ${signal ?? `code ${exitCode}`})`;
        break;
      }
      if (!guard) {
        if (fstatSync(stdoutFd).size === 0) error = "Vibe exited successfully without output";
        else state = "done";
        break;
      }
      if (markerFound) { state = "done"; break; }
      if (attempt + 1 < maxAttempts && performance.now() < deadline) {
        writeSync(stderrFd, scrubSecret(`[h2a] vibe-headless: attempt ${attempt + 1}/${maxAttempts} (session ${guard.sessionId}) `
          + `exited 0 without completion marker "${guard.completionMarker}"; resuming session `
          + `(retry ${attempt + 1}/${guard.maxResumes})\n`, apiKey));
        continue;
      }
      state = "incomplete";
      error = `Vibe exited 0 without completion marker "${guard.completionMarker}" after ${attempts.length} attempt(s) `
        + `(${Math.max(0, attempts.length - 1)} resume(s))`;
      break;
    }
  } finally {
    clearTimeout(wallTimer);
    clearTimeout(escalation);
  }
  return {
    state, exitCode, signal, error: keyringFailure?.message ?? error, gateRebuffed, attempts,
    ...(keyringFailure ? { code: keyringFailure.code } : {}),
  };
}

function writeVibeReceipt(finalPath: string, outcome: GuardedRunOutcome, idleMs: number, maxDurationMs: number,
  guard: VibeCompletionGuard | undefined, beforeRename?: () => void): void {
  const temporary = `${finalPath}.pending`;
  writeFileSync(temporary, `${JSON.stringify({ kind: outcome.state === "done" ? "h2a.run.completion" : "h2a.run.failure",
    version: 1, state: outcome.state, exitCode: outcome.exitCode, signal: outcome.signal,
    maxDurationMs, idleTimeoutMs: idleMs,
    ...(guard ? { sessionId: guard.sessionId, completionMarker: guard.completionMarker,
      maxResumes: guard.maxResumes, resumes: Math.max(0, outcome.attempts.length - 1), attempts: outcome.attempts } : {}),
    ...(outcome.error ? { error: outcome.error,
      code: outcome.code ?? (outcome.gateRebuffed ? VIBE_GATE_TIMEOUT_CODE : outcome.state === "stalled" ? "vibe-stalled"
        : outcome.state === "incomplete" ? "vibe-incomplete" : "vibe-process-failed"),
      retrySafe: false } : {}) })}\n`,
  { mode: 0o600, flag: "wx" });
  beforeRename?.();
  renameSync(temporary, finalPath);
}

function extractDelegatePrompt(promptFile: string, args: readonly string[]): { prompt: string; extraArgs: string[] } {
  const extraArgs: string[] = [];
  let argPrompt: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === "-p" || token === "--prompt") {
      if (!promptFile && i + 1 < args.length) argPrompt = args[++i]!;
      else if (promptFile && i + 1 < args.length) i++;
      continue;
    }
    extraArgs.push(token);
  }
  const prompt = promptFile ? readFileSync(promptFile, "utf8") : (argPrompt ?? "");
  return { prompt, extraArgs };
}

async function superviseDelegate(resultPath: string, stdoutPath: string, promptFile: string,
  command: string, args: string[], configDirectory?: string): Promise<void> {
  const directory = dirname(resultPath);
  const stderrPath = join(directory, "stderr.log");
  const resumePromptFile = join(directory, "resume-prompt");
  const initialPromptFile = `${resultPath}.initial-prompt`;
  const idleMs = DEFAULT_IDLE_MS;
  const maxDurationMs = DEFAULT_BUILD_DURATION_MS;
  const guard: VibeCompletionGuard = {
    sessionId: randomUUID(),
    completionMarker: DEFAULT_VIBE_COMPLETION_MARKER,
    maxResumes: DEFAULT_VIBE_MAX_RESUMES,
  };
  let apiKey: string | undefined;
  let outcome: GuardedRunOutcome = { state: "failed", exitCode: null, signal: null,
    error: undefined, gateRebuffed: false, attempts: [] };
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  let interrupt: (() => void) | undefined;
  let interrupted = false;
  const onSignal = () => { if (interrupt) interrupt(); else interrupted = true; };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  try {
    assertVibeKeyringSupervised(configDirectory);
    apiKey = process.env[VIBE_KEY_VAR]?.trim() || undefined;
    const { prompt, extraArgs } = extractDelegatePrompt(promptFile, args);
    assertAgentLaunchPrompt(prompt);
    writeFileSync(initialPromptFile, initialPromptWithMarker(prompt, guard.completionMarker), { mode: 0o600 });
    stdoutFd = openSync(stdoutPath, "w+", 0o600);
    stderrFd = openSync(stderrPath, "w", 0o600);
    const initialArgs = [...buildVibeHeadlessArgs(initialPromptFile, process.cwd(), undefined, undefined, maxDurationMs, guard.sessionId), ...extraArgs];
    outcome = await runGuardedVibeAttempts({
      stdoutFd, stderrFd, resumePromptFile, workdir: process.cwd(), command, initialArgs,
      idleMs, maxDurationMs, gate: undefined, guard, apiKey, childEnv: { ...process.env },
      getInterrupted: () => interrupted, setInterrupt: fn => { interrupt = fn; },
    });
  } catch (cause) {
    outcome.error = scrubSecret((cause as Error).message, apiKey);
    if (cause instanceof VibeKeyringError) outcome.code = cause.code;
  } finally {
    if (stdoutFd !== undefined) closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
    rmSync(initialPromptFile, { force: true });
    rmSync(resumePromptFile, { force: true });
    if (promptFile) rmSync(promptFile, { force: true });
    try { writeVibeReceipt(resultPath, outcome, idleMs, maxDurationMs, guard); }
    finally {
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
    }
  }
  if (outcome.state !== "done") {
    process.exitCode = outcome.exitCode && outcome.exitCode !== 0 ? outcome.exitCode : 1;
  }
}

async function supervise(directory: string, idleMs: number, maxDurationMs: number, serialized: string, args: string[],
  configDirectory?: string): Promise<void> {
  const stdout = join(directory, "output.log");
  const stderr = join(directory, "stderr.log");
  const resumePromptFile = join(directory, "resume-prompt");
  let outcome: GuardedRunOutcome = { state: "failed", exitCode: null, signal: null,
    error: undefined, gateRebuffed: false, attempts: [] };
  let guard: VibeCompletionGuard | undefined;
  const keyFile = join(directory, "api-key");
  let apiKey: string | undefined;
  let shimDir: string | undefined;
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  let active: string | undefined;
  let token: string | undefined;
  // Release exactly once, on every exit path: a cleanup throw, a failed publish
  // and a signal at any point all free the worktree (#767), token-checked so a
  // successor that reaped a dead holder never loses its own claim.
  let released = false;
  const release = () => {
    if (released) return;
    let target = active;
    if (target === undefined) {
      // The proof refused the run: re-derive the claim path, but only via a local `.tmp`.
      try {
        const temporary = join(realpathSync(process.cwd()), ".tmp");
        if (lstatSync(temporary).isDirectory() && realpathSync(temporary) === temporary) target = join(temporary, "vibe-active");
      } catch { target = undefined; }
    }
    const claimToken = token ?? reservationToken(serialized);
    if (target && claimToken) releaseReservation(target, claimToken);
    released = true;
  };
  // A signal is honoured for the whole run — proof, reap, journal close — and a
  // repeat must not kill this supervisor with the default disposition mid-teardown.
  let interrupt: (() => void) | undefined;
  let interrupted = false;
  const onSignal = () => { if (interrupt) interrupt(); else interrupted = true; };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  try {
    const keyringConfigured = vibeKeyringConfigured(configDirectory);
    const reservation = parseReservation(serialized);
    const proven = proveReservation(directory, reservation, keyringConfigured);
    active = proven.active;
    token = proven.token;
    guard = proven.guard;
    const keyringHome = verifyVibeKeyringHome(proven.keyringHome, configDirectory);
    // The supervisor owns `.tmp/vibe-active` now: it publishes the liveness the next launch reaps on.
    stampSupervisor(proven.active, proven.token);
    if (keyringHome === undefined) {
      const fromEnvironment = Object.keys(process.env).filter(key => key.toUpperCase() === VIBE_KEY_VAR)
        .map(key => { const value = process.env[key]; delete process.env[key]; return value; }).find(value => value !== undefined);
      const key = readKeyFile(keyFile) ?? fromEnvironment;
      if (key === undefined) throw new Error(`${VIBE_KEY_VAR} is missing from the private handoff file`);
      apiKey = validApiKey(key);
      // The gate shim reads the private handoff, including for supervisors started with a legacy environment key.
      try { writeFileSync(keyFile, apiKey, { mode: 0o600, flag: "wx" }); }
      catch (writeError) { if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError; }
    } else {
      for (const key of Object.keys(process.env)) if (!keepVibeEnvironmentName(key, true)) delete process.env[key];
    }
    recordLane({ id: basename(directory), cwd: proven.lane, scope: proven.main });
    const temp = join(proven.lane, ".tmp");
    if (realpathSync(temp) !== temp || [process.env.TMPDIR, process.env.TMP, process.env.TEMP].some(path => path !== temp)) {
      throw new Error("Vibe headless requires worktree-local temporary storage");
    }
    // The gate keeps the Vibe argv. Its shim checks .env after admission in
    // keyring mode, or injects the private handoff in legacy mode.
    const gate = resolveVibeGate(process.env);
    let gateStatusPath: string | undefined;
    let childEnv = keyringHome === undefined
      ? { ...process.env, [VIBE_KEY_VAR]: apiKey }
      : buildEnvironment(proven.lane, temp, proven.depth, keyringHome);
    if (gate !== undefined) {
      const realVibe = executableOnPath("vibe", process.env.PATH);
      if (realVibe === undefined) throw new Error("Vibe executable was not found on PATH for the fleet gate");
      shimDir = join(directory, "vibe-shim");
      mkdirSync(shimDir, { mode: 0o700 });
      const path = process.env.PATH ?? "/usr/bin:/bin";
      if (keyringHome !== undefined) gateStatusPath = join(shimDir, "status");
      writeFileSync(join(shimDir, "vibe"), keyringHome !== undefined && gateStatusPath !== undefined
        ? keyringGateShim(keyringHome, realVibe, path, gateStatusPath) :
        `#!/bin/sh\n${VIBE_KEY_VAR}="$(/bin/cat ${shellQuote(keyFile)} 2>/dev/null)" || { printf '%s\\n' '${VIBE_KEY_VAR} private handoff file cannot be read' >&2; exit 1; }\nexport ${VIBE_KEY_VAR}\nexec ${shellQuote(realVibe)} "$@"\n`,
        { mode: 0o700 });
      childEnv = { ...(keyringHome === undefined ? process.env : childEnv), PATH: `${shimDir}:${path}` };
    }
    // The supervisor is the only writer of this run's private files, and the
    // only reader of the child's streams: both are expurged before writing.
    stdoutFd = openSync(stdout, "wx+", 0o600);
    stderrFd = openSync(stderr, "wx", 0o600);
    if (gate === undefined && keyringHome === undefined) rmSync(keyFile, { force: true });
    outcome = await runGuardedVibeAttempts({
      stdoutFd, stderrFd, resumePromptFile, workdir: proven.lane, command: "vibe", initialArgs: args,
      idleMs, maxDurationMs, gate, gateStatusPath, guard, apiKey, childEnv, configDirectory,
      ...(keyringHome === undefined ? {} : { keyringHome }),
      getInterrupted: () => interrupted, setInterrupt: fn => { interrupt = fn; },
    });
  } catch (cause) {
    outcome.error = scrubSecret((cause as Error).message, apiKey);
    if (cause instanceof VibeKeyringError) outcome.code = cause.code;
  }
  const final = join(directory, "result.json");
  // One exit path from cleanup to publish: a throw anywhere here still frees the worktree.
  try {
    if (stdoutFd !== undefined) closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
    rmSync(join(directory, "prompt"), { force: true });
    rmSync(resumePromptFile, { force: true });
    try { rmSync(keyFile, { force: true }); }
    catch { outcome.error ??= `${VIBE_KEY_VAR} private handoff file could not be removed`; outcome.state = "failed"; }
    if (shimDir !== undefined) rmSync(shimDir, { recursive: true, force: true });
    if (active) recordLane({ id: basename(directory), cwd: process.cwd(), close_reason: outcome.state });
    // The receipt is the next caller's licence: publish it only once the reservation is gone.
    writeVibeReceipt(final, outcome, idleMs, maxDurationMs, guard, release);
  } finally {
    try { release(); } finally {
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
    }
  }
}

export async function runVibeSupervisor(args: string[], configDirectory?: string): Promise<void> {
  if (args[0] === "--delegate") {
    const [, resultPath, stdoutPath, promptFile, command, ...rest] = args;
    if (resultPath && stdoutPath !== undefined && promptFile !== undefined && command) {
      await superviseDelegate(resultPath, stdoutPath, promptFile, command, rest, configDirectory);
    }
  } else {
    const [directory, idleMs, maxDurationMs, serialized, ...rest] = args;
    if (directory && idleMs && maxDurationMs && serialized) {
      await supervise(directory, Number(idleMs), vibeMaxDuration(Number(maxDurationMs)), serialized, rest, configDirectory);
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await runVibeSupervisor(process.argv.slice(2));
}

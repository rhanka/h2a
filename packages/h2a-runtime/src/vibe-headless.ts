import { execFileSync, spawn } from "node:child_process";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertAgentLaunchModel, assertAgentLaunchPrompt } from "./agent-launch-args.js";
import { scrubCallerSessionEnv } from "./caller-session-env.js";
import { canDelegateAtDepth, childDepthEnvValue, DEPTH_ENV, inheritedDepthBudget } from "./delegate.js";
import { readProcessTreeCpuMs } from "./proc-cpu.js";
import { procReaderDeps } from "./tmux.js";

const DEFAULT_IDLE_MS = 120_000;
const WALL_SECONDS = 900;
const KILL_GRACE_MS = 2_000;
const FAILURE_CODE = "vibe-headless-refused";

export type VibeDelegationCheck = (lane: string, main: string) => void;

type VibeRun = {
  workspace: string;
  name: string;
  prompt: string;
  model?: string;
  effort?: string;
  idleTimeoutMs?: number;
  detached: boolean;
  h2aSidecar: boolean;
  delegationEnv?: Readonly<NodeJS.ProcessEnv>;
};

function vibeIdleTimeout(value: number = DEFAULT_IDLE_MS): number {
  if (!Number.isSafeInteger(value) || value < 1_000 || value >= WALL_SECONDS * 1_000) {
    throw new Error("Vibe idle timeout must be an integer between 1000 and 899999 ms");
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

export function buildVibeHeadlessArgs(promptFile: string, workspace: string, model?: string, effort?: string): string[] {
  if (model !== undefined) assertAgentLaunchModel(model);
  return ["--prompt-file", promptFile, ...(model ? ["--model", model] : []),
    ...(effort ? ["--thinking", effort] : []), "--workdir", workspace, "--auto-approve",
    "--output", "streaming", "--time-limit", String(WALL_SECONDS)];
}

export async function launchVibeHeadless(run: VibeRun, authorize?: VibeDelegationCheck, onSpawn?: (pid: number) => void) {
  let runDir: string | undefined;
  let active: string | undefined;
  try {
    if (process.platform !== "linux") throw new Error("Vibe headless currently requires the Linux process watchdog");
    if (!run.detached) throw new Error("Vibe headless requires --no-attach");
    if (run.h2aSidecar) throw new Error("Vibe headless requires the h2a MCP to be disabled (--no-h2a)");
    const depth = inheritedDepthBudget(undefined, run.delegationEnv);
    if (!authorize || !canDelegateAtDepth(depth)) throw new Error("Vibe headless requires an authorized conductor or swarm with delegation budget");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(run.name)) throw new Error("Vibe headless requires a valid --name");
    assertAgentLaunchPrompt(run.prompt);
    const idleMs = vibeIdleTimeout(run.idleTimeoutMs);
    const { lane, main } = dedicatedWorktree(run.workspace);
    authorize(lane, main);
    const temp = localDirectory(lane, ".tmp");
    const runs = localDirectory(localDirectory(lane, ".h2a"), "runs");
    const directory = join(runs, run.name);
    const promptFile = join(directory, "prompt");
    const args = buildVibeHeadlessArgs(promptFile, lane, run.model, run.effort);
    try { mkdirSync(join(temp, "vibe-active"), { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("This worktree already has a Vibe run reservation in .tmp/vibe-active");
      throw error;
    }
    active = join(temp, "vibe-active");
    // Exclusive name reservation shared by MCP and CLI. A prior receipt is immutable.
    mkdirSync(directory, { mode: 0o700 });
    runDir = directory;
    writeFileSync(promptFile, run.prompt, { mode: 0o600, flag: "wx" });
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), directory, String(idleMs), ...args], {
      cwd: lane, detached: true, env: buildEnvironment(lane, temp, depth), stdio: "ignore",
    });
    const pid = await new Promise<number>((resolvePid, reject) => {
      child.once("error", reject);
      child.once("spawn", () => resolvePid(child.pid!));
    });
    child.unref();
    runDir = undefined; // The supervisor exclusively owns the output and prompt from here.
    active = undefined;
    try { onSpawn?.(pid); } catch { /* A started supervisor still owns its durable receipt. */ }
    return { kind: "h2a.run.result", version: 1, apiVersion: "h2a.run/v1", ok: true, state: "started",
      session: { id: run.name, host: "process", profile: "vibe", workspace: lane, mode: "headless",
        background: true, gateway: "direct", h2aSidecar: false, pid,
        ...(run.model ? { model: run.model, modelSource: "launch-argument", effectiveModel: "unknown" } : {}) },
      attach: null, logs: { path: join(directory, "output.log"), stderr: join(directory, "stderr.log") },
      result: { path: join(directory, "result.json") } } as const;
  } catch (error) {
    if (active) rmSync(active, { recursive: true, force: true });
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

async function supervise(directory: string, idleMs: number, args: string[]): Promise<void> {
  const stdout = join(directory, "output.log");
  const stderr = join(directory, "stderr.log");
  let state: "done" | "failed" | "stalled" = "failed";
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let error: string | undefined;
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  try {
    const lane = realpathSync(process.cwd());
    const temp = join(lane, ".tmp");
    if (realpathSync(temp) !== temp || [process.env.TMPDIR, process.env.TMP, process.env.TEMP].some(path => path !== temp) ||
        process.env.VIBE_ENABLE_MCP !== "false" || process.env.VIBE_MCP_SERVERS !== "[]") {
      throw new Error("Vibe headless requires worktree-local temporary storage and MCP disabled");
    }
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
      escalation = setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
    };
    const onSignal = () => stop("interrupted");
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
    const isStalled = createVibeIdleWatchdog(idleMs);
    const watchdog = setInterval(() => {
      if (!child.pid || stopReason) return;
      const bytes = fstatSync(stdoutFd!).size + fstatSync(stderrFd!).size;
      const cpu = readProcessTreeCpuMs(child.pid, procReaderDeps(child.pid));
      if (isStalled(performance.now(), cpu, bytes)) stop("stalled");
    }, Math.min(1_000, Math.floor(idleMs / 4)));
    const wallTimer = setTimeout(() => stop("time-limit"), WALL_SECONDS * 1_000 + KILL_GRACE_MS);
    try {
      [exitCode, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolveExit, reject) => {
        child.once("error", reject);
        child.once("close", (code, sig) => resolveExit([code, sig]));
      });
    } finally {
      clearInterval(watchdog);
      clearTimeout(wallTimer);
      clearTimeout(escalation);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
      // Reap any remaining command descendants in the Vibe process group.
      killGroup("SIGKILL");
    }
    if (stopReason === "stalled") {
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
  writeFileSync(temporary, `${JSON.stringify({ kind: state === "done" ? "h2a.run.completion" : "h2a.run.failure",
    version: 1, state, exitCode, signal,
    ...(error ? { error, code: state === "stalled" ? "vibe-stalled" : "vibe-process-failed", retrySafe: false } : {}) })}\n`,
  { mode: 0o600, flag: "wx" });
  renameSync(temporary, final);
  rmSync(join(process.cwd(), ".tmp", "vibe-active"), { recursive: true, force: true });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , directory, idleMs, ...args] = process.argv;
  if (directory && idleMs) await supervise(directory, Number(idleMs), args);
}

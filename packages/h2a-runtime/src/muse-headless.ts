import { assertWorkPath, scopedLaunchEnv } from "./scoped-temp.mjs";
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, renameSync, unlinkSync, writeFileSync, openSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MUSE_OUTER_CONTROL, MUSE_OUTER_FAILURE, MUSE_SANDBOX_VIOLATION,
  assertMuseExecArgv, museIsolationOverride, prepareMuseOuter, probeMuseSandbox, readMuseModifiedFiles,
  type MuseIsolation,
} from "./muse-outer.js";

/**
 * Sanctioned Muse headless supervisor (Track 01M8NF9RM39GEKM4VRD7YK1Z).
 *
 * Contract:
 * - prompt rides a private 0600 file in the run state dir
 *   (`<runDir>/result.json.prompt`), never /tmp, never argv content;
 * - argv is exactly `exec --model <m> [--reasoning-effort <e>] --prompt-file
 *   <PATH> --json --approval-mode never`: every option follows the `exec`
 *   subcommand (Muse rejects them at top level); the supervisor chooses
 *   between the Muse sandbox and h2a's verified outer confinement, which alone
 *   appends `--disable-sandbox`;
 * - stdout is muse JSONL events → durable journal (`output.log`, 0600);
 * - `result.json` (0600, atomic tmp+rename) carries status, exit code,
 *   duration, last message, and `git status --porcelain` modified files;
 * - the prompt file is deleted at the end (best-effort, even on failure).
 */

export type MuseHeadlessOptions = {
  command: string;
  args: string[];
  model: string;
  resultPath: string;
  logPath: string;
  promptFile?: string | undefined;
  cwd?: string | undefined;
};

function extractText(event: unknown): string | undefined {
  if (!event || typeof event !== "object") return undefined;
  const e = event as Record<string, unknown>;
  const candidates: unknown[] = [
    e.result,
    e.message,
    e.text,
    e.content,
    e.output,
    (e.data as Record<string, unknown> | undefined)?.text,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c;
    if (Array.isArray(c)) {
      const parts: string[] = [];
      for (const item of c) {
        if (typeof item === "string" && item.trim()) parts.push(item);
        else if (item && typeof item === "object") {
          const t = extractText(item);
          if (t) parts.push(t);
        }
      }
      if (parts.length > 0) return parts.join("\n");
    } else if (c && typeof c === "object") {
      const nested = extractText(c);
      if (nested) return nested;
    }
  }
  // Common muse JSONL shapes: {type:"...": {text:"..."}} — one level deeper.
  for (const value of Object.values(e)) {
    if (value && typeof value === "object") {
      const nested = extractText(value);
      if (nested && nested.length <= 8000) return nested;
    }
  }
  return undefined;
}

/**
 * Final Muse argv: the prompt file rides just before `--json`, inside the
 * `exec` options. Throws when an option would precede `exec`.
 */
export function museExecArgv(args: readonly string[], promptFile?: string): string[] {
  const finalArgs = [...args];
  if (promptFile && !finalArgs.includes("--prompt-file")) {
    const json = finalArgs.indexOf("--json");
    finalArgs.splice(json < 0 ? finalArgs.length : json, 0, "--prompt-file", promptFile);
  }
  assertMuseExecArgv(finalArgs);
  return finalArgs;
}

/** Private run-once supervisor, shared by native and tmux launch paths. */
export async function runMuseHeadless(
  options: MuseHeadlessOptions, probe: () => string | undefined = probeMuseSandbox,
): Promise<Record<string, unknown>> {
  for (const path of [options.resultPath, options.logPath, options.promptFile]) {
    if (path) assertWorkPath(path);
  }
  const startedAt = Date.now();
  const temporaryLog = `${options.logPath}.${randomUUID()}.tmp`;
  const fd = openSync(temporaryLog, "wx", 0o600);
  renameSync(temporaryLog, options.logPath);
  const log = createWriteStream(options.logPath, { fd });
  let stdoutTail = "";
  let lastMessage = "";
  let observedModel: string | undefined;
  let modelMismatch = false;
  let promptMissing = false;

  const observeLine = (line: string) => {
    if (!line.trim()) return;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (typeof event.model === "string") {
        observedModel = event.model;
        if (options.model && observedModel !== options.model) modelMismatch = true;
      }
      const text = extractText(event);
      if (text && text.trim()) lastMessage = text.trim().slice(-4000);
    } catch {
      // Provider text is retained in the journal; unparsable lines carry no message.
      if (line.trim().length > 0) lastMessage = line.trim().slice(-4000);
    }
  };

  const forbidden = museIsolationOverride(options.args);
  const promptFile = options.promptFile || undefined;
  if (!promptFile || !existsSync(promptFile)) promptMissing = true;

  let finalArgs: string[] = [];
  let argvError: string | undefined;
  try {
    finalArgs = museExecArgv(options.args, promptFile);
  } catch (error) {
    argvError = (error as Error).message;
  }

  let exitCode = 1;
  let spawnError: string | undefined;
  let failure: { code: string; error: string } | undefined;
  let trace: MuseIsolation | undefined;
  let modifiedFiles: string[] = [];
  if (!forbidden && !promptMissing && !argvError) {
    const reason = probe();
    let outer: ReturnType<typeof prepareMuseOuter> | undefined;
    if (reason !== undefined) {
      trace = {
        isolation: "h2a-outer", isolationReason: reason, isolationBinds: [],
        isolationNetwork: "host-shared", isolationVerified: false,
      };
      try {
        if (!options.cwd) throw new Error("Muse workspace is missing");
        outer = prepareMuseOuter(options.command, finalArgs, options.cwd, dirname(options.resultPath), reason);
        trace = outer.trace;
      } catch (error) {
        failure = { code: MUSE_OUTER_FAILURE, error: (error as Error).message };
      }
    } else {
      trace = { isolation: "muse", isolationReason: "Muse sandbox available", isolationBinds: [] };
    }
    log.write(`${JSON.stringify({ type: "h2a.muse.isolation", ...trace })}\n`);
    if (failure) log.write(`${JSON.stringify({ type: "h2a.muse.failure", ...failure })}\n`);
    else {
      const completion = await new Promise<{ exitCode: number; spawnError?: string }>((done) => {
        const child = spawn(outer?.command ?? options.command, outer?.args ?? finalArgs, {
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          env: outer?.env ?? { ...process.env, ...scopedLaunchEnv(process.env, options.cwd ?? process.cwd(), process.env.H2A_TEMP_SCOPE ?? "muse") },
          ...(options.cwd ? { cwd: options.cwd } : {}),
        });
        const preflightDeadline = outer ? setTimeout(() => child.kill("SIGKILL"), 8_000) : undefined;
        const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
        const forward = (signal: NodeJS.Signals) => {
          child.kill(signal);
        };
        for (const signal of signals) process.on(signal, forward);
        let pending = "";
        const record = (line: string) => {
          if (outer && trace && line.startsWith(`${MUSE_OUTER_CONTROL} `)) {
            try {
              const event = JSON.parse(line.slice(MUSE_OUTER_CONTROL.length + 1));
              if (!trace.isolationVerified && event.state === "verified" && typeof event.version === "string") {
                clearTimeout(preflightDeadline);
                trace.isolationVerified = true;
                trace.museVersion = event.version.slice(0, 200);
                log.write(`${JSON.stringify({ type: "h2a.muse.isolation-verified", museVersion: trace.museVersion })}\n`);
              }
              if (trace.isolationVerified && Array.isArray(event.modifiedFiles)) modifiedFiles = event.modifiedFiles;
              return;
            } catch { /* Preserve malformed provider output as usual. */ }
          }
          log.write(`${line}\n`);
          stdoutTail = (stdoutTail + line + "\n").slice(-65_536);
          observeLine(line);
        };
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (text: string) => {
          const lines = (pending + text).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) record(line);
        });
        child.stderr.on("data", (chunk: Buffer) => {
          log.write(chunk);
          const text = chunk.toString("utf8");
          stdoutTail = (stdoutTail + text).slice(-65_536);
        });
        let error: string | undefined;
        child.on("error", (err) => {
          error = err.message;
        });
        child.on("close", (code, signal) => {
          clearTimeout(preflightDeadline);
          if (pending.trim()) record(pending);
          for (const signal of signals) process.removeListener(signal, forward);
          done({ exitCode: code ?? 1, ...(error || signal ? { spawnError: error ?? `muse terminated by ${signal}` } : {}) });
        });
      });
      exitCode = completion.exitCode;
      spawnError = completion.spawnError;
      if (outer) {
        if (!trace.isolationVerified) {
          exitCode = 1;
          failure = { code: MUSE_OUTER_FAILURE, error: spawnError ?? "Muse outer isolation preflight did not verify" };
        }
        try { outer.dispose(); } catch { /* The run directory retains any scratch that could not be removed. */ }
      } else {
        modifiedFiles = readMuseModifiedFiles(options.cwd);
      }
    }
  }

  await new Promise<void>((done) => log.end(done));

  // The prompt file is deleted at the end, even on failure. Best-effort:
  // absence after the run is already success.
  if (promptFile) {
    try {
      unlinkSync(promptFile);
    } catch {
      // Already consumed or removed.
    }
  }

  const durationMs = Date.now() - startedAt;
  if (forbidden) {
    failure = { code: MUSE_SANDBOX_VIOLATION, error: "Muse isolation settings are owned by the h2a supervisor" };
  } else if (promptMissing) {
    failure = { code: "muse-prompt-missing", error: "muse headless prompt file is missing" };
  } else if (argvError) {
    failure = { code: "muse-argv-invalid", error: argvError };
  } else if (!failure && modelMismatch) {
    failure = { code: "muse-model-mismatch", error: "muse reported a different model; no fallback permitted" };
  } else if (!failure && exitCode !== 0) {
    failure = { code: "muse-process-failed", error: spawnError ?? `muse exited with code ${exitCode}` };
  }

  const result: Record<string, unknown> = {
    kind: failure ? "h2a.run.failure" : "h2a.run.completion",
    version: 1,
    state: failure ? "failed" : "done",
    exitCode,
    durationMs,
    lastMessage,
    modifiedFiles,
    ...trace,
    ...(spawnError ? { spawnError } : {}),
    ...(options.model ? { model: options.model, modelSource: "launch-argument" } : {}),
    effectiveModel: observedModel ?? "unknown",
    stdoutTail: stdoutTail.slice(-8000),
    ...(failure ? { ...failure, retrySafe: false, retryable: false } : {}),
  };
  const temporary = `${options.resultPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(result)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, options.resultPath);
  } finally {
    rmSync(temporary, { force: true });
  }
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [resultPath, logPath, promptFile, model, cwd, command, ...args] = process.argv.slice(2);
  if (!resultPath || !logPath || model === undefined || !command) throw new Error("invalid private muse supervisor arguments");
  const result = await runMuseHeadless({
    command,
    args,
    model,
    resultPath,
    logPath,
    promptFile: promptFile || undefined,
    cwd: cwd || undefined,
  });
  process.exitCode = result.state === "done" ? 0 : 1;
}

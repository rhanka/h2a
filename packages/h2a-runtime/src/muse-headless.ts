import { spawn, spawnSync } from "node:child_process";
import { createWriteStream, existsSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Sanctioned Muse headless supervisor (Track 01M8NF9RM39GEKM4VRD7YK1Z).
 *
 * Contract:
 * - prompt rides a private 0600 file in the run state dir
 *   (`<runDir>/result.json.prompt`), never /tmp, never argv content;
 * - argv carries only `--prompt-file <PATH> --json --approval-mode never`
 *   (+ model/effort); sandbox stays ON (no --disable-sandbox,
 *   no --disable-approval, no --yolo);
 * - stdout is muse JSONL events → durable journal (`output.log`, 0600);
 * - `result.json` (0600, atomic tmp+rename) carries status, exit code,
 *   duration, last message, and `git status --porcelain` modified files;
 * - the prompt file is deleted at the end (best-effort, even on failure).
 */

const FORBIDDEN_FLAGS = new Set(["--disable-sandbox", "--disable-approval", "--yolo"]);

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

function readModifiedFiles(cwd: string | undefined): string[] {
  if (!cwd) return [];
  try {
    const r = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=normal", "--no-renames"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    });
    if (r.status !== 0 || typeof r.stdout !== "string") return [];
    const out: string[] = [];
    for (const line of r.stdout.split("\n")) {
      if (!line || line.length < 4) continue;
      const path = line.slice(3).trim();
      if (path) out.push(path);
      if (out.length >= 200) break;
    }
    return out;
  } catch {
    return [];
  }
}

/** Private run-once supervisor, shared by native and tmux launch paths. */
export async function runMuseHeadless(options: MuseHeadlessOptions): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  const log = createWriteStream(options.logPath, { mode: 0o600 });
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

  const forbidden = options.args.find((a) => FORBIDDEN_FLAGS.has(a));
  const promptFile = options.promptFile || undefined;
  if (!promptFile || !existsSync(promptFile)) promptMissing = true;

  const finalArgs = [...options.args];
  if (promptFile && !finalArgs.includes("--prompt-file")) {
    finalArgs.push("--prompt-file", promptFile);
  }

  let exitCode = 1;
  let spawnError: string | undefined;
  if (!forbidden && !promptMissing) {
    const completion = await new Promise<{ exitCode: number; spawnError?: string }>((done) => {
      const child = spawn(options.command, finalArgs, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        ...(options.cwd ? { cwd: options.cwd } : {}),
      });
      const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
      const forward = (signal: NodeJS.Signals) => {
        child.kill(signal);
      };
      for (const signal of signals) process.on(signal, forward);
      let pending = "";
      child.stdout.on("data", (chunk: Buffer) => {
        log.write(chunk);
        const text = chunk.toString("utf8");
        stdoutTail = (stdoutTail + text).slice(-65_536);
        const lines = (pending + text).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) observeLine(line);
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
        if (pending.trim()) observeLine(pending);
        for (const signal of signals) process.removeListener(signal, forward);
        done({ exitCode: code ?? 1, ...(error || signal ? { spawnError: error ?? `muse terminated by ${signal}` } : {}) });
      });
    });
    exitCode = completion.exitCode;
    spawnError = completion.spawnError;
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
  const modifiedFiles = readModifiedFiles(options.cwd);
  let failure: { code: string; error: string } | undefined;
  if (forbidden) {
    failure = { code: "muse-sandbox-violation", error: `refused headless flag ${forbidden}: the Muse sandbox stays ON` };
  } else if (promptMissing) {
    failure = { code: "muse-prompt-missing", error: "muse headless prompt file is missing" };
  } else if (modelMismatch) {
    failure = { code: "muse-model-mismatch", error: "muse reported a different model; no fallback permitted" };
  } else if (exitCode !== 0) {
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
    ...(spawnError ? { spawnError } : {}),
    ...(options.model ? { model: options.model, modelSource: "launch-argument" } : {}),
    effectiveModel: observedModel ?? "unknown",
    stdoutTail: stdoutTail.slice(-8000),
    ...(failure ? { ...failure, retrySafe: false, retryable: false } : {}),
  };
  const temporary = `${options.resultPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(result)}\n`, { mode: 0o600 });
  renameSync(temporary, options.resultPath);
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

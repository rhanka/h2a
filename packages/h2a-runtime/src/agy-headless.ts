import { assertWorkPath, scopedLaunchEnv } from "./scoped-temp.mjs";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agyClaudeQuotaError, detectAgyClaudeQuotaExhaustion, isAgyClaudeModel, readAgyClaudeQuotaStatus, writeAgyClaudeQuotaStatus } from "./agy-claude.js";
import { AGY_AUTH_DIAGNOSTIC, AGY_AUTH_REQUIRED } from "./agy-auth.js";
import { AGY_CAGE_BACKEND, cageRequestFromSupervisorArgs, launchAgyCage, prepareAgyCageStdin, type AgyCageExecutionRequest, type AgyCageLaunchDeps } from "./agy-cage-launch.js";
import { AgyReviewParser } from "./agy-review-parser.js";

/** Private run-once supervisor, shared by native and tmux launch paths. */
export async function runAgyHeadless(options: {
  command: string; args: string[]; model: string; resultPath: string; logPath: string;
  promptFile?: string | undefined; outputFile?: string | undefined;
  review?: boolean; cage?: AgyCageExecutionRequest | undefined; cageDeps?: AgyCageLaunchDeps | undefined;
}): Promise<Record<string, unknown>> {
  for (const path of [options.resultPath, options.logPath, options.promptFile, options.outputFile]) {
    if (path) assertWorkPath(path);
  }
  const priorOutput = options.outputFile && existsSync(options.outputFile) ? statSync(options.outputFile) : undefined;
  const input = options.promptFile ? readFileSync(options.promptFile) : undefined;
  if (options.promptFile) unlinkSync(options.promptFile);
  const log = createWriteStream(options.logPath, { mode: 0o600 });
  const diagnostic = { stdout: "", stderr: "" };
  const claude = isAgyClaudeModel(options.model);
  const review = options.review ? new AgyReviewParser() : undefined;
  let authRequired = false;
  let observedModel: string | undefined;
  let modelMismatch = false;
  let pendingLine = "";
  let quotaError: ReturnType<typeof agyClaudeQuotaError> | undefined;
  const observeModel = (line: string) => {
    try {
      const event = JSON.parse(line);
      if (typeof event.model === "string") {
        observedModel = event.model;
        modelMismatch ||= observedModel !== options.model;
      }
    } catch { /* Provider text is retained in the log. */ }
  };
  const collect = (stream: "stdout" | "stderr", chunk: Buffer) => {
    log.write(chunk);
    if (stream === "stdout") review?.push(chunk);
    if (!claude && stream === "stdout") return;
    // Preserve a quota observation even if later output fills the bounded tail.
    // Keep the streams separate: stderr JSON can span chunks interleaved with stdout.
    const collected = diagnostic[stream] + chunk.toString("utf8");
    diagnostic[stream] = collected.slice(-65_536);
    if (!claude) return;
    const verdict = detectAgyClaudeQuotaExhaustion(collected);
    if (verdict.exhausted && (!quotaError || (!quotaError.resetsAt && verdict.resetsAt))) {
      quotaError = agyClaudeQuotaError(verdict.signature!, collected);
    }
    if (stream !== "stdout") return;
    const lines = (pendingLine + chunk.toString("utf8")).split("\n");
    // Consume complete events before bounding the unfinished line. A large
    // following event must not erase a preceding model declaration.
    pendingLine = lines.pop()!.slice(-65_536);
    for (const line of lines) observeModel(line);
  };
  const writeResult = (res: Record<string, unknown>) => { const tmp = `${options.resultPath}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify(res) + "\n", { mode: 0o600 }); renameSync(tmp, options.resultPath); return res; };
  const cageInput = options.cage ? prepareAgyCageStdin(options.cage, input) : undefined;
  const cageLaunch = cageInput ? await launchAgyCage(cageInput.req, options.cageDeps) : undefined;
  if (cageLaunch && !cageLaunch.ok) {
    log.write(`${cageLaunch.error}\n`); await new Promise<void>(done => log.end(done));
    return writeResult({ kind: "h2a.run.failure", version: 1, state: cageLaunch.code === "agy-cage-launch-failed" ? "failed" : "not-started", exitCode: cageLaunch.exitCode, ...(options.model ? { model: options.model, modelSource: "launch-argument" } : {}), effectiveModel: "unknown", backend: AGY_CAGE_BACKEND, code: cageLaunch.code, error: cageLaunch.error, retrySafe: false, retryable: false });
  }
  let rawCode: number | null = null, exitSignal: NodeJS.Signals | null = null;
  const completion = await new Promise<{ exitCode: number; spawnError?: string }>((done) => {
    const child = (cageLaunch?.ok ? cageLaunch.child : spawn(options.command, options.args, { env: { ...process.env, ...scopedLaunchEnv(process.env, process.cwd(), process.env.H2A_TEMP_SCOPE ?? "agy") }, shell: false, stdio: ["pipe", "pipe", "pipe"] })) as ChildProcessWithoutNullStreams;
    const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
    const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
    for (const signal of signals) process.on(signal, forward);
    let killTimer: NodeJS.Timeout | undefined;
    child.stdout.on("data", chunk => {
      if (!authRequired) collect("stdout", chunk);
    });
    child.stderr.on("data", chunk => {
      if (authRequired) return;
      if (AGY_AUTH_DIAGNOSTIC.test(diagnostic.stderr + chunk.toString("utf8"))) {
        // A run-once job cannot answer OAuth. Keep the challenge URL out of
        // the log and terminate only this supervisor's provider process.
        authRequired = true;
        log.write(`\n${AGY_AUTH_REQUIRED.reason}. ${AGY_AUTH_REQUIRED.hint}.\n`);
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
        return;
      }
      collect("stderr", chunk);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(cageInput ? cageInput.stdin : input);
    let spawnError: string | undefined;
    child.on("error", error => { spawnError = error.message; });
    child.on("close", (code, signal) => {
      rawCode = code; exitSignal = signal;
      clearTimeout(killTimer);
      for (const signal of signals) process.removeListener(signal, forward);
      done({ exitCode: code ?? 1,
        ...(spawnError || signal ? { spawnError: spawnError ?? `agy terminated by ${signal}` } : {}) });
    });
  });
  const finalized = cageLaunch?.ok ? await cageLaunch.finalize({ exitCode: rawCode, signal: exitSignal, ...(completion.spawnError ? { error: completion.spawnError } : {}) }).catch((e) => ({ state: "failed" as const, finalizeError: String(e) })) : undefined;
  observeModel(pendingLine);
  await new Promise<void>(done => log.end(done));
  let quota = claude ? readAgyClaudeQuotaStatus() : undefined;
  if (quotaError) {
    quota = quotaError.quota;
    try { writeAgyClaudeQuotaStatus(quota); } catch { /* Final result still carries the observation. */ }
  }
  const output = options.outputFile ? (() => {
    if (!existsSync(options.outputFile!)) return { path: options.outputFile, state: "missing" };
    const current = statSync(options.outputFile!);
    return { path: options.outputFile, state: !priorOutput || current.mtimeMs !== priorOutput.mtimeMs || current.ctimeMs !== priorOutput.ctimeMs ? "written" : "unchanged" };
  })() : { state: "not-requested" };
  let failure: { code: string; error: string; resetsAt?: string } | undefined;
  if (authRequired) {
    failure = { code: AGY_AUTH_REQUIRED.code, error: `${AGY_AUTH_REQUIRED.reason}. ${AGY_AUTH_REQUIRED.hint}.` };
  } else if (quotaError) {
    failure = { code: quotaError.code, error: quotaError.message, ...(quotaError.resetsAt ? { resetsAt: quotaError.resetsAt } : {}) };
  } else if (modelMismatch) {
    failure = { code: "agy-model-mismatch", error: "AGY reported a different model; no fallback permitted" };
  } else if (output.state === "missing" || output.state === "unchanged") {
    failure = { code: "agy-output-missing", error: "AGY exited without writing the expected output file" };
  } else if (completion.exitCode !== 0) {
    failure = { code: "agy-process-failed", error: completion.spawnError ?? `AGY exited with code ${completion.exitCode}` };
  } else if (finalized && finalized.state !== "done") {
    failure = { code: finalized.state === "cancelled" ? "agy-cage-cancelled" : "agy-cage-teardown-incomplete", error: "finalizeError" in finalized ? finalized.finalizeError : `AGY cage run ended in state ${finalized.state}` };
  }
  const answer = failure ? undefined : review?.finish();
  if (answer && "code" in answer) failure = answer;
  return writeResult({
    kind: failure ? "h2a.run.failure" : "h2a.run.completion", version: 1,
    state: failure ? "failed" : "done",
    ...completion, ...(options.model ? { model: options.model, modelSource: "launch-argument" } : {}),
    effectiveModel: observedModel ?? "unknown", ...(claude ? { quota, output } : {}),
    ...(cageLaunch?.ok ? { backend: AGY_CAGE_BACKEND, scopeUnit: cageLaunch.unit } : {}),
    ...(answer && "finalAnswer" in answer ? answer : {}),
    ...(failure ? { ...failure, retrySafe: false, retryable: false } : {}),
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Consume the private flag before the legacy positional arguments, never in provider argv.
  const review = process.argv[2] === "--review", cage = process.argv[2] === "--cage";
  const [resultPath, logPath, promptFile, model, outputFile, command, ...args] = process.argv.slice(review || cage ? 3 : 2);
  if (!resultPath || !logPath || model === undefined || !command) throw new Error("invalid private AGY supervisor arguments");
  const result = await runAgyHeadless({ command, args, model, review, resultPath, logPath, promptFile: promptFile || undefined, outputFile: outputFile || undefined, ...(cage ? { cage: cageRequestFromSupervisorArgs(resultPath, model, args) } : {}) });
  process.exitCode = result.state === "done" ? 0 : (cage && typeof result.exitCode === "number" && result.exitCode > 0 ? result.exitCode : 1);
}

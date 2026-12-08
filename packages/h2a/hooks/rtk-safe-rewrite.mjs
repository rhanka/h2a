#!/usr/bin/env node
/**
 * Claude Code PreToolUse adapter for `rtk hook claude`, without permission bypass.
 *
 * The native `rtk hook claude` also answers `permissionDecision: "allow"` for
 * every command it rewrites, which short-circuits the host permission flow
 * (rules, auto-mode classifier, owner prompt). This adapter keeps only the
 * rewritten command and never emits any permission field.
 *
 * It does NOT restore the original evaluation: the host evaluates the REWRITTEN
 * command (`rtk git push`), so prefix rules written against the original
 * (`Bash(git push*)`) stop matching. See docs/workspace-scope-guard.md.
 *
 * Trust boundary: rtk's stdout is untrusted. The adapter never copies a field
 * from it other than the rewritten command, and accepts that command only when
 * it is exactly `rtk ` followed by the original command, so a rewrite cannot
 * widen what the owner approved. Only `Bash` payloads are handled.
 *
 * Fail-open: if rtk is absent, times out, or answers invalid JSON, print
 * nothing (exit 0) and let the original command run through the normal flow.
 */
import { spawn } from "node:child_process";
import process from "node:process";

const RTK_BIN = process.env.H2A_RTK_SAFE_REWRITE_BIN || "rtk";
const RTK_ARGS = ["hook", "claude"];
const DEFAULT_TIMEOUT_MS = 2000;
const MAX_TIMEOUT_MS = 10000;
const MAX_STDOUT_BYTES = 1024 * 1024;
const REQUIRED_REWRITE_PREFIX = "rtk ";

/** Bound the configured timeout to 1..10000 ms so a bad env cannot disable it. */
function resolveTimeoutMs(raw) {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.trunc(parsed), 1), MAX_TIMEOUT_MS);
}

const RTK_TIMEOUT_MS = resolveTimeoutMs(process.env.H2A_RTK_SAFE_REWRITE_TIMEOUT_MS);

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (data += chunk));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

/** Run rtk without a shell, feeding the hook payload on stdin. */
function runRtk(payload) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      // argv form, shell disabled: the command never reaches an interpreter.
      child = spawn(RTK_BIN, RTK_ARGS, { shell: false, stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return done(null);
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      done(null);
    }, RTK_TIMEOUT_MS);

    const chunks = [];
    let size = 0;
    child.stdout.on("data", (chunk) => {
      // Count real bytes, not UTF-16 code units, before decoding.
      size += chunk.length;
      if (size > MAX_STDOUT_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        return done(null);
      }
      chunks.push(chunk);
    });
    child.on("error", () => done(null));
    child.on("close", (code) => done(code === 0 ? Buffer.concat(chunks).toString("utf8") : null));
    child.stdin.on("error", () => {});
    child.stdin.end(payload);
  });
}

/**
 * Extract rtk's proposed command from untrusted stdout, keeping nothing else.
 * Returns null for anything that is not an object carrying a string command.
 */
function readProposedCommand(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const hookOutput = parsed.hookSpecificOutput;
  if (!hookOutput || typeof hookOutput !== "object" || Array.isArray(hookOutput)) return null;
  const updated = hookOutput.updatedInput;
  if (!updated || typeof updated !== "object" || Array.isArray(updated)) return null;
  const command = updated.command ?? updated.bash;
  return typeof command === "string" ? command : null;
}

/**
 * Accept a rewrite only if it is exactly `rtk ` + the original command: any
 * other shape is discarded as attempted widening.
 */
function isNarrowerRewrite(proposed, original) {
  return proposed.length > REQUIRED_REWRITE_PREFIX.length
    && proposed.startsWith(REQUIRED_REWRITE_PREFIX)
    && proposed.slice(REQUIRED_REWRITE_PREFIX.length) === original;
}

async function main() {
  const raw = await readStdin();
  let input;
  try {
    input = raw ? JSON.parse(raw) : null;
  } catch {
    process.exit(0);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) process.exit(0);
  // The adapter is only meaningful for shell commands.
  if (input.tool_name !== "Bash") process.exit(0);

  const toolInput = input.tool_input;
  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) process.exit(0);
  const originalCommand = toolInput.command;
  if (typeof originalCommand !== "string" || originalCommand.trim() === "") process.exit(0);

  const rtkStdout = await runRtk(raw);
  if (rtkStdout === null) process.exit(0);

  const proposed = readProposedCommand(rtkStdout);
  if (proposed === null || !isNarrowerRewrite(proposed, originalCommand)) process.exit(0);

  // Rebuild from the host payload: only `command` changes, no rtk key survives.
  const updatedInput = { ...toolInput, command: proposed };
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput },
  }));
  process.exit(0);
}

await main();

#!/usr/bin/env node
/**
 * Claude Code PreToolUse adapter for `rtk hook claude`, without permission bypass.
 *
 * The native `rtk hook claude` also answers `permissionDecision: "allow"` for
 * every command it rewrites, which short-circuits the host permission flow
 * (rules, auto-mode classifier, owner prompt). This adapter keeps only the
 * rewritten command and never emits any permission field, so the host decides
 * permission exactly as it would for the original command.
 *
 * Fail-open: if rtk is absent, times out, or answers invalid JSON, print
 * nothing (exit 0) and let the original command run through the normal flow.
 */
import { spawn } from "node:child_process";
import process from "node:process";

const RTK_BIN = process.env.H2A_RTK_SAFE_REWRITE_BIN || "rtk";
const RTK_ARGS = ["hook", "claude"];
const RTK_TIMEOUT_MS = Number(process.env.H2A_RTK_SAFE_REWRITE_TIMEOUT_MS) || 2000;
const MAX_STDOUT_BYTES = 1024 * 1024;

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

    let out = "";
    let size = 0;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_STDOUT_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        return done(null);
      }
      out += chunk;
    });
    child.on("error", () => done(null));
    child.on("close", (code) => done(code === 0 ? out : null));
    child.stdin.on("error", () => {});
    child.stdin.end(payload);
  });
}

/** Keep the rewritten command only; drop every permission-related field. */
function projectRewrites(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const hookOutput = parsed.hookSpecificOutput;
  if (!hookOutput || typeof hookOutput !== "object") return null;

  const updates = [];
  const updated = hookOutput.updatedInput;
  if (updated && typeof updated === "object" && !Array.isArray(updated)) {
    const command = updated.command ?? updated.bash;
    if (typeof command === "string" && command.trim() !== "") {
      updates.push({ ...updated, command });
    }
  }
  // Newer hosts may answer with a bare updatedInput and no hookSpecificOutput.
  const topUpdated = parsed.updatedInput;
  if (updates.length === 0 && topUpdated && typeof topUpdated === "object" && !Array.isArray(topUpdated)) {
    const command = topUpdated.command ?? topUpdated.bash;
    if (typeof command === "string" && command.trim() !== "") {
      updates.push({ ...topUpdated, command });
    }
  }
  if (updates.length === 0) return null;

  // A single payload cannot express several rewrites; keep the first.
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: updates[0],
    },
  };
}

async function main() {
  const raw = await readStdin();
  let input;
  try {
    input = raw ? JSON.parse(raw) : null;
  } catch {
    process.exit(0);
  }
  if (!input || typeof input !== "object") process.exit(0);

  const rtkStdout = await runRtk(raw);
  if (rtkStdout === null) process.exit(0);

  const projected = projectRewrites(rtkStdout);
  if (!projected) process.exit(0);

  const originalCommand = input?.tool_input?.command;
  if (typeof originalCommand === "string" && projected.hookSpecificOutput.updatedInput.command === originalCommand) {
    process.exit(0);
  }

  process.stdout.write(JSON.stringify(projected));
  process.exit(0);
}

await main();

/** Independent launch owner: launcher death closes stdin, even during sync waits. */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

import { killNativeSessionIfIncarnation, nativeSessionState, probeNativeOutputSince } from "./native-host.js";
import type { NativeLaunchOwnership } from "./native-host.js";
import { sleepSync } from "./prompt-delivery.js";
import { killLocalSession, localSessionPanePid } from "./tmux.js";

export type LaunchOwnership =
  | { host: "native"; sessions: Array<NativeLaunchOwnership> }
  | { host: "tmux"; sessions: Array<{ name: string; pane: string; pid: number }> };

type CleanupDeps = {
  stopNative: (name: string, generation: string, incarnation: string, socketPath: string) => boolean;
  stopTmux: (name: string, pane: string, pid: number) => boolean;
};

function writeStatus(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, path); // The MCP reader must never observe partial JSON.
}

export function cleanupLaunch(ownership: LaunchOwnership, deps: CleanupDeps): boolean {
  let stopped = true;
  for (const session of [...ownership.sessions].reverse()) {
    try {
      const ok = ownership.host === "native"
        ? deps.stopNative(session.name, (session as { generation: string }).generation,
            (session as { incarnation: string }).incarnation, (session as NativeLaunchOwnership).socketPath)
        : deps.stopTmux(session.name, (session as { pane: string }).pane,
            (session as { pid: number }).pid);
      if (!ok) stopped = false;
    } catch {
      stopped = false; // Still stop the other owned sessions.
    }
  }
  return stopped;
}

export type LaunchGuard = {
  own: (ownership: LaunchOwnership) => void;
  complete: () => void;
  stop: (reason?: LaunchStopReason) => boolean;
};

export type LaunchStopReason = { process: string; code: string; detail?: string; output?: string };
type NativeExit = { process: string; exitCode?: number; signal?: number; output?: string };

export function launchOutputTail(output: string): string {
  return output.slice(-4096).trimEnd().split("\n").slice(-20).join("\n");
}

function stopOwnedNative(name: string, generation: string, incarnation: string, socketPath: string, exits: NativeExit[]): boolean {
  if (!socketPath) return false; // No owner reference means cleanup is unproven.
  // A create op already in flight may outlive its launcher. Its deadline is
  // 15s; allow it to settle before certifying that a reserved session is absent.
  const deadline = Date.now() + 16_000;
  for (;;) {
    const probe = nativeSessionState(name, socketPath);
    if (probe.state === "found") {
      if (probe.session.generation !== generation || probe.session.incarnation !== incarnation) return false;
      if (probe.session.status !== "exited") return killNativeSessionIfIncarnation(name, generation, incarnation, socketPath);
      let output = "";
      try {
        const capture = probeNativeOutputSince(name, 0, socketPath, 1_000);
        if (capture?.generation === generation && capture.incarnation === incarnation) output = launchOutputTail(capture.text);
      } catch { /* Exit status is still proven. */ }
      exits.push({ process: name, ...probe.session.exit, ...(output ? { output } : {}) });
      return true;
    }
    if (probe.state === "unknown") return false;
    if (Date.now() >= deadline) return true;
    sleepSync(100);
  }
}

function stopReceipt(ownership: LaunchOwnership, reason: LaunchStopReason) {
  const nativeExits: NativeExit[] = [];
  const stopped = cleanupLaunch(ownership, {
    stopNative: (...args) => stopOwnedNative(...args, nativeExits),
    stopTmux: (name, pane, pid) => localSessionPanePid(pane) === pid && killLocalSession(name),
  });
  return { state: stopped ? "stopped" : "cleanup-failed", retrySafe: false, reason,
    ...(nativeExits.length ? { nativeExits } : {}) };
}

/** Only call for a freshly created session, never an existing-name attach. */
export function startLaunchGuard(runDir: string, ownership: LaunchOwnership, spawnGuard: typeof spawn = spawn): LaunchGuard {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const statusPath = join(runDir, "launch.json");
  let completed = false;
  const child: ChildProcess = spawnGuard(process.execPath,
    [fileURLToPath(new URL("./launch-guard.js", import.meta.url)), statusPath],
    { stdio: ["pipe", "ignore", "ignore"] });
  child.unref();
  (child.stdin as NodeJS.WritableStream & { unref?: () => void }).unref?.();
  child.on("error", error => {
    if (completed) return;
    writeStatus(statusPath, { ...stopReceipt(ownership, { process: "launch-guard", code: "guard-spawn-failed", detail: error.message }),
      token: process.env.H2A_RUN_LAUNCH_TOKEN, ownership });
  });
  // The guard may exit immediately after completing. An EPIPE must never
  // crash a successfully launched worker; its file remains the cleanup proof.
  child.stdin!.on("error", () => {});
  const own = (value: LaunchOwnership) => {
    ownership = value;
    writeStatus(statusPath, { state: "launching",
      token: process.env.H2A_RUN_LAUNCH_TOKEN, ownership: value });
    child.stdin!.write(`${JSON.stringify({ ownership: value })}\n`);
  };
  own(ownership);
  const finish = (receipt: { state: string }) => {
    writeStatus(statusPath, { ...receipt, token: process.env.H2A_RUN_LAUNCH_TOKEN, ownership });
    completed = true;
    child.stdin!.end('{"completed":true}\n');
  };
  return {
    own,
    complete: () => finish({ state: "started" }),
    stop: (reason = { process: "launcher", code: "launch-rolled-back" }) => {
      const receipt = stopReceipt(ownership, reason);
      finish(receipt);
      return receipt.state === "stopped";
    },
  };
}

async function guard(statusPath: string): Promise<void> {
  let ownership: LaunchOwnership | undefined;
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line) as { ownership?: LaunchOwnership; completed?: boolean };
    if (message.ownership) ownership = message.ownership;
    if (message.completed) return;
  }
  // The atomic receipt also covers death before the pipe write was flushed.
  try {
    const receipt = JSON.parse(readFileSync(statusPath, "utf8"));
    if (receipt.token === process.env.H2A_RUN_LAUNCH_TOKEN) {
      if (["started", "stopped", "cleanup-failed"].includes(receipt.state)) return;
      ownership = receipt.ownership;
    }
  } catch { /* Pipe ownership remains usable. */ }
  if (!ownership) return;
  writeStatus(statusPath, {
    ...stopReceipt(ownership, { process: "launcher", code: "launcher-disconnected" }),
    token: process.env.H2A_RUN_LAUNCH_TOKEN,
    ownership,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const statusPath = process.argv[2];
  if (!statusPath) throw new Error("launch guard requires a status path");
  await guard(statusPath);
}

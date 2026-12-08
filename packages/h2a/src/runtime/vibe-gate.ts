import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Vibe fleet gate.
 *
 * The workstation admits at most a fixed number of parallel Vibe lanes; a
 * janitor script arbitrates them (FIFO, exit 75 when the wait times out). h2a
 * launches Vibe DIRECTLY, so every Vibe command must be handed to that gate
 * instead of being spawned as is — the gate stays the only admission point.
 *
 * Contract, mirroring the AGY gate wiring:
 * - the gate path is configurable (`VIBE_GATE` env, `h2a.vibeGate` config key;
 *   the environment wins) and absent by default: no gate configured keeps the
 *   current behaviour byte-for-byte;
 * - the gate is invoked as `<gate> <full vibe command> [vibe args…]`, with the
 *   prompt kept in its own file: its PATH rides argv, its CONTENT never does;
 * - exit 75 is the gate's wait timeout. It becomes a typed `vibe-gate-timeout`
 *   refusal reported to the CLI and MCP, and the Vibe command is never retried
 *   (a retry would queue the same lane again and double-spend the fleet).
 */

export const VIBE_GATE_ENV = "VIBE_GATE";
export const VIBE_GATE_TIMEOUT_EXIT = 75;
export const VIBE_GATE_TIMEOUT_CODE = "vibe-gate-timeout";

export type VibeGateReadiness =
  | { readonly path: string; readonly status: "fifo" }
  | { readonly path: string; readonly status: "refused"; readonly reason: string };

/** A gate is ready when it is an absolute path to an executable regular file. */
export function readyVibeGate(path: string): VibeGateReadiness {
  try {
    const absolute = resolve(path);
    const stats = lstatSync(absolute);
    if (!stats.isFile() || (stats.mode & 0o111) === 0) {
      return { path: absolute, status: "refused", reason: "the Vibe gate is not an executable regular file" };
    }
    return { path: absolute, status: "fifo" };
  } catch {
    return { path, status: "refused", reason: "the configured Vibe gate does not exist" };
  }
}

function configGate(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { h2a?: { vibeGate?: unknown } } | null;
    const gate = parsed?.h2a?.vibeGate;
    return typeof gate === "string" && gate.trim().length > 0 ? gate.trim() : undefined;
  } catch {
    // An unreadable config is "no gate": a launch is never blocked by it.
    return undefined;
  }
}

/**
 * Configured gate for this process: `VIBE_GATE` wins over `h2a.vibeGate`.
 * `configPath` is the h2a config file; the caller passes the one its config
 * layer resolved, so this module never restates the config-home rules.
 */
export function resolveVibeGate(
  env: Readonly<Record<string, string | undefined>> = process.env,
  configPath?: string,
): string | undefined {
  const fromEnv = env[VIBE_GATE_ENV];
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv.trim();
  return configPath === undefined ? undefined : configGate(configPath);
}

export type VibeCommand = { readonly command: string; readonly args: readonly string[] };

/**
 * The exact command to spawn. Without a gate this is the Vibe command itself;
 * with one, the gate wraps `[command, ...args]` unchanged, so the prompt file
 * path travels and its content stays in the file.
 */
export function vibeGateCommand(
  gate: string | undefined,
  command: string,
  args: readonly string[],
): VibeCommand {
  return gate === undefined
    ? { command, args: [...args] }
    : { command: gate, args: [command, ...args] };
}

export function readVibeGateTimeout(exitCode: number | null | undefined): boolean {
  return exitCode === VIBE_GATE_TIMEOUT_EXIT;
}

/** Typed refusal surfaced to the CLI/MCP before anything is created. */
export function vibeGateRefusal(launchId: string, gate?: string): {
  readonly kind: "h2a.run.failure";
  readonly version: 1;
  readonly state: "not-started";
  readonly code: typeof VIBE_GATE_TIMEOUT_CODE;
  readonly launchId: string;
  readonly error: string;
  readonly retrySafe: false;
  readonly hint: string;
} {
  return {
    kind: "h2a.run.failure",
    version: 1,
    state: "not-started",
    code: VIBE_GATE_TIMEOUT_CODE,
    launchId,
    error: `the Vibe fleet gate${gate === undefined ? "" : ` (${gate})`} waited past its timeout and never admitted this lane (exit ${VIBE_GATE_TIMEOUT_EXIT}); the Vibe command was not started and must not be retried automatically`,
    retrySafe: false,
    hint: "wait for a running Vibe lane to finish, then launch again; do not retry the same launch",
  };
}


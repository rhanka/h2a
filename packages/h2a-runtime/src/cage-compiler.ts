/**
 * Compiler from a cage policy to cage arguments (#829 A3). A launcher asks this
 * module what to apply and hands the answer to its cage script: the launcher
 * carries no policy content (r3 1.1). Only the `engineSockets` control is
 * compiled here, and the floor leaves it a single value, so no document can
 * make this compiler expose an engine.
 */
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { CAGE_CONTROL_VALUES, CagePolicyError, type CagePolicyDocument } from "./cage-policy.js";

/** Sockets through which a container engine hands out root on this machine (r1 F1, F2). */
export const CAGE_ENGINE_SOCKETS: readonly string[] = Object.freeze([
  "/run/docker.sock", "/var/run/docker.sock", "/run/kiri/docker.sock", "/run/kiri/docker.container.sock",
]);
/** Engine state: masked whole, so a socket that appears after start stays hidden (r1 1.1). */
export const CAGE_ENGINE_DIRS: readonly string[] = Object.freeze(["/run/kiri", "/run/docker", "/run/containerd"]);
export const CAGE_ENGINE_COMMANDS: readonly string[] = Object.freeze(["docker", "docker-compose", "kiri", "podman", "nerdctl"]);
export const CAGE_ENGINE_SHIM_MESSAGE = "lanes have no container engine; submit a job with h2a-lane-test";
export const CAGE_NO_ENGINE_HOST = "unix:///nonexistent/lane-has-no-engine";

export interface CageEngineShim {
  readonly path: string;
  readonly content: string;
}
export interface CageEngineSocketPlan {
  readonly engineSockets: "masked";
  /** Directories replaced by an empty tmpfs and remounted read-only. */
  readonly dirs: readonly string[];
  /** Files bound over /dev/null: the socket itself. */
  readonly masks: readonly string[];
  readonly setEnv: Readonly<Record<string, string>>;
  readonly unsetEnv: readonly string[];
  readonly shims: readonly CageEngineShim[];
}

const exists = (path: string, directory: boolean): boolean => {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return directory ? stat?.isDirectory() === true : stat !== undefined && !stat.isDirectory();
};

/** Existing paths only, canonicalized so /var/run collapses onto /run, deduped and sorted. */
function resolveAll(paths: readonly string[], directory: boolean): string[] {
  const found = paths.filter(path => exists(path, directory)).flatMap(path => {
    try {
      return [realpathSync(path)];
    } catch {
      return [];
    }
  });
  return [...new Set(found)].sort();
}

/**
 * `engineSockets: masked` as cage arguments: the engine directories emptied, the
 * engine sockets bound over /dev/null, the engine environment replaced by an
 * address that cannot resolve, and a shim per engine command.
 */
export function compileCageEngineSockets(
  policy: CagePolicyDocument,
  options: { sockets?: readonly string[]; dirs?: readonly string[]; shimDir: string },
): CageEngineSocketPlan {
  const floor = CAGE_CONTROL_VALUES.engineSockets[0];
  const { engineSockets } = policy.controls;
  if (engineSockets !== floor) {
    throw new CagePolicyError([`engineSockets violates the floor: this compiler only applies ${floor}, not ${String(engineSockets)}`]);
  }
  const dirs = resolveAll(options.dirs ?? CAGE_ENGINE_DIRS, true);
  // A socket inside an emptied directory is already unreachable: masking it a
  // second time would only collide with the tmpfs that hides it.
  const masks = resolveAll(options.sockets ?? CAGE_ENGINE_SOCKETS, false)
    .filter(path => !dirs.some(dir => path.startsWith(`${dir}/`)));
  const shims = CAGE_ENGINE_COMMANDS.map(command => ({
    path: join(options.shimDir, command),
    content: `#!/bin/sh\necho "${CAGE_ENGINE_SHIM_MESSAGE}" >&2\nexit 126\n`,
  }));
  return {
    engineSockets: "masked", dirs, masks,
    setEnv: { DOCKER_HOST: CAGE_NO_ENGINE_HOST }, unsetEnv: ["DOCKER_CONTEXT"], shims,
  };
}

/** Write the shims the plan names: one message, exit 126, no engine to reach. */
export function writeCageEngineShims(plan: CageEngineSocketPlan): void {
  for (const shim of plan.shims) {
    mkdirSync(dirname(shim.path), { recursive: true, mode: 0o700 });
    writeFileSync(shim.path, shim.content, { mode: 0o755 });
  }
}

/** Cage arguments for the compiled environment, placed with the other --setenv. */
export function cageEngineEnvArgs(plan: CageEngineSocketPlan, inheritedPath: string): string[] {
  const shimDir = plan.shims.length > 0 ? dirname(plan.shims[0]!.path) : undefined;
  return [
    ...(shimDir === undefined ? [] : ["--setenv", "PATH", `${shimDir}:${inheritedPath}`]),
    ...Object.entries(plan.setEnv).flatMap(([key, value]) => ["--setenv", key, value]),
    ...plan.unsetEnv.flatMap(key => ["--unsetenv", key]),
  ];
}

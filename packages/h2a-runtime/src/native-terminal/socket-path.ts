import { assertWorkPath, scopedTempPath, socketRuntimePath } from "../scoped-temp.mjs";
import { lstatSync, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { resolveRegistryPath } from "../registry.js";

export type NativeTerminalSocketIdentity = Readonly<{
  dev: number;
  ino: number;
}>;

// Kernel AF_UNIX sun_path budget: 108 bytes on Linux, 104 on Darwin, both
// including the terminating NUL. Binding or connecting past this limit does
// NOT fail loudly — libuv silently truncates the path, so the socket appears
// at a *different* name and every follow-up (chmod, lstat, connect) reports a
// baffling ENOENT. Fail closed with a clear message instead.
export const NATIVE_TERMINAL_SOCKET_MAX_PATH_BYTES = process.platform === "darwin" ? 103 : 107;

export function assertNativeTerminalSocketPathWithinLimit(
  socketPath: string,
  label = "terminal host socket path",
): void {
  const bytes = Buffer.byteLength(socketPath, "utf8");
  if (bytes > NATIVE_TERMINAL_SOCKET_MAX_PATH_BYTES) {
    throw new Error(
      `${label} exceeds the unix socket path limit ` +
        `(${bytes} > ${NATIVE_TERMINAL_SOCKET_MAX_PATH_BYTES} bytes): ${socketPath}`,
    );
  }
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/**
 * Canonical short socket path for the native terminal host. Nothing else in
 * the tree computes one; deriving a socket path from a workspace directory is
 * unsafe because deep workspace paths overflow the sun_path budget above.
 * The parent directory is created (0700) by the host server on startup.
 */
export function defaultNativeTerminalSocketPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const runtimeDir = socketRuntimePath(env);
  const base = runtimeDir ? join(runtimeDir, "h2a-nt") : scopedTempPath(process.cwd(), "nt");
  const socketPath = assertWorkPath(join(base, "native-terminal.sock"));
  assertNativeTerminalSocketPathWithinLimit(socketPath);
  return socketPath;
}

/** Stable capability contract; the name never substitutes for a handshake. */
export function compatibleNativeTerminalSocketPath(historical = defaultNativeTerminalSocketPath()): string {
  const path = join(dirname(historical), "native-terminal.lf1.sock");
  assertNativeTerminalSocketPathWithinLimit(path);
  return path;
}

export function knownNativeTerminalSocketPaths(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
  const explicit = env["H2A_NATIVE_SOCKET"];
  if (explicit) {
    assertWorkPath(explicit);
    // A canonical endpoint override constrains launch selection, not the
    // ownership inventory of the two generations in that private directory.
    if (isCanonicalNativeTerminalSocket(explicit)) {
      const historical = join(dirname(explicit), "native-terminal.sock");
      return [historical, compatibleNativeTerminalSocketPath(historical)];
    }
    return [explicit];
  }
  const historical = defaultNativeTerminalSocketPath(env);
  return [historical, compatibleNativeTerminalSocketPath(historical)];
}

const RESERVE_SOCKET = "native-terminal.lf2.sock";

export function isCanonicalNativeTerminalSocket(path: string): boolean {
  return ["native-terminal.sock", "native-terminal.lf1.sock"].includes(basename(path));
}

export function assertNativeTerminalDowngradeSafe(socketPath: string, registryPath = resolveRegistryPath()): void {
  const reserve = join(dirname(socketPath), RESERVE_SOCKET);
  for (const path of [join(dirname(registryPath), ".h2a-native-terminal-locks", "activation.json"), reserve, `${reserve}.owner`]) {
    try { lstatSync(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    throw new Error(`native terminal downgrade refused: ${path} exists`);
  }
}

export function assertNativeTerminalLaunchSocket(socketPath: string): void {
  if (basename(socketPath) === RESERVE_SOCKET) {
    throw new Error(`native terminal launches are disabled on ${socketPath}`);
  }
}

export function launchNativeTerminalSocketPaths(
  env: Readonly<Record<string, string | undefined>> = process.env,
): readonly [string, string?] {
  const explicit = env["H2A_NATIVE_SOCKET"];
  if (explicit) {
    assertWorkPath(explicit);
    assertNativeTerminalLaunchSocket(explicit);
    return [explicit];
  }
  const historical = defaultNativeTerminalSocketPath(env);
  return [historical, compatibleNativeTerminalSocketPath(historical)];
}

/**
 * Shared ownership check for user-private runtime resources. Callers still own
 * their resource-specific type and mode checks.
 */
export function assertOwnedByCurrentUser(info: Stats, label: string): void {
  const uid = currentUid();
  if (uid !== undefined && info.uid !== uid) {
    throw new Error(`${label} must be owned by uid ${uid}`);
  }
}

export async function assertPrivateNativeTerminalSocketDirectory(
  socketPath: string,
): Promise<void> {
  if (!isAbsolute(socketPath)) {
    throw new Error("terminal host socket path must be absolute");
  }
  assertNativeTerminalSocketPathWithinLimit(socketPath);
  const directory = dirname(socketPath);
  const info = await lstat(directory);
  if (!info.isDirectory()) {
    throw new Error(`terminal host socket parent is not a directory: ${directory}`);
  }
  assertOwnedByCurrentUser(info, "terminal host socket parent");
  if ((info.mode & 0o777) !== 0o700) {
    throw new Error(
      `terminal host socket parent must have mode 0700: ${directory}`,
    );
  }
}

export async function inspectPrivateNativeTerminalSocket(
  socketPath: string,
): Promise<NativeTerminalSocketIdentity> {
  await assertPrivateNativeTerminalSocketDirectory(socketPath);
  const info = await lstat(socketPath);
  if (!info.isSocket()) {
    throw new Error(`terminal host path exists and is not a socket: ${socketPath}`);
  }
  assertOwnedByCurrentUser(info, "terminal host socket");
  if ((info.mode & 0o777) !== 0o600) {
    throw new Error(`terminal host socket must have mode 0600: ${socketPath}`);
  }
  return Object.freeze({ dev: info.dev, ino: info.ino });
}

export function sameNativeTerminalSocket(
  left: NativeTerminalSocketIdentity,
  right: NativeTerminalSocketIdentity,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

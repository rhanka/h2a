import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, statSync } from "node:fs";
import os from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { resolveConfigDir } from "./config.js";

const MAX_POLICY_BYTES = 4096;
export const VIBE_ENV_FILE_ENV = "H2A_VIBE_ENV_FILE";
export const VIBE_SHARED_LOGIN_HELP = "The last sign-in made in Vibe is used by all Vibe folders because the keyring holds one login per type.";

const guidance = {
  "vibe-keyring-unavailable": "The system keyring is unavailable. Restore the service user bus or unlock the keyring.",
  "vibe-login-required": "Sign in again in Vibe.",
  "vibe-quota-exhausted": "Quota exhausted. The lane stopped. Wait for quota to reset.",
  "vibe-unverified-failure": "The run failed and the cause could not be verified. Exhausted quota is one possible cause.",
};

export class VibeKeyringError extends Error {
  constructor(readonly code: keyof typeof guidance, home?: string, detail = guidance[code]) {
    super(`${home === undefined ? "Vibe" : `Vibe folder ${basename(home)}`}. ${detail}`);
  }
}

function refused(detail: string, home?: string): VibeKeyringError {
  return new VibeKeyringError("vibe-unverified-failure", home, detail);
}

function lstatIfPresent(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function hasGitMarker(path: string): boolean {
  const marker = resolve(path, ".git");
  const info = lstatIfPresent(marker);
  return Boolean(info && (!info.isDirectory() || lstatIfPresent(resolve(marker, "HEAD"))));
}

function settingsPath(directory = resolveConfigDir({ HOME: os.userInfo().homedir })): string | undefined {
  const path = resolve(directory, "vibe-keyring.json");
  try {
    lstatSync(path);
    if (!isAbsolute(directory)) throw new Error();
    return path;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw refused("Cannot inspect vibe-keyring.json.");
  }
}

export function vibeKeyringConfigured(configDirectory?: string): boolean {
  return settingsPath(configDirectory) !== undefined;
}

export function assertVibeKeyringSupervised(configDirectory?: string): void {
  if (vibeKeyringConfigured(configDirectory)) throw refused("vibe-keyring.json requires a supervised headless launch.");
}

export function verifyVibeKeyringHome(expected: string | undefined, configDirectory?: string): string | undefined {
  const current = loadVibeKeyringHome(Boolean(process.env[VIBE_ENV_FILE_ENV]?.trim()), configDirectory);
  if (current !== expected) throw refused("vibe-keyring.json changed after the launch was reserved.");
  return current;
}

function trustedParents(path: string, uid: number, outsideCheckout = false): boolean {
  const rootUid = lstatSync("/").uid;
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = lstatSync(parent);
    if (!info.isDirectory() || (info.uid !== uid && info.uid !== 0 && info.uid !== rootUid) ||
        ((info.mode & 0o022) !== 0 && (info.mode & 0o1000) === 0) ||
        (outsideCheckout && hasGitMarker(parent))) return false;
    if (dirname(parent) === parent) return true;
  }
}

export function loadVibeKeyringHome(legacyPointer = false, configDirectory?: string): string | undefined {
  const path = settingsPath(configDirectory);
  if (path === undefined) return undefined;
  if (legacyPointer) throw refused("vibe-keyring.json conflicts with H2A_VIBE_ENV_FILE.");
  const uid = process.geteuid?.();
  let home: string;
  try {
    if (uid === undefined || !trustedParents(path, uid) || !lstatSync(path).isFile()) throw new Error();
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.uid !== uid || (info.mode & 0o7777) !== 0o600 ||
          info.size > MAX_POLICY_BYTES) throw new Error();
      const buffer = Buffer.alloc(MAX_POLICY_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const bytes = readSync(fd, buffer, size, buffer.length - size, null);
        if (bytes === 0) break;
        size += bytes;
      }
      if (size > MAX_POLICY_BYTES) throw new Error();
      const settings = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)));
      if (!settings || Object.keys(settings).length !== 1 || typeof settings.home !== "string") throw new Error();
      home = settings.home;
    } finally { closeSync(fd); }
  } catch { throw refused("Invalid vibe-keyring.json. Use an owner-only 0600 file with a single home field."); }

  try {
    if (uid === undefined || !isAbsolute(home) || resolve(home) !== home || /\p{C}/u.test(home) ||
        !/^\.?[a-z][a-z0-9_-]{0,63}$/i.test(basename(home)) || !trustedParents(home, uid, true)) throw new Error();
    const info = lstatSync(home);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7777) !== 0o700 || hasGitMarker(home)) throw new Error();
  } catch { throw refused("Invalid Vibe folder. Use a canonical, owner-only 0700 folder outside Git checkouts."); }
  assertVibeDotenvAbsent(home);
  return home;
}

export function assertVibeDotenvAbsent(home: string): void {
  try {
    if (!lstatIfPresent(resolve(home, ".env"))) return;
  } catch { throw refused("Cannot verify that .env is absent.", home); }
  throw refused("Remove .env before launching with the system keyring.", home);
}

export function vibeKeyringBus(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const address = env.DBUS_SESSION_BUS_ADDRESS?.trim();
  if (address) {
    const socket = /^unix:path=([^,;%]+)(?:,guid=[a-f0-9]+)?$/i.exec(address)?.[1];
    try {
      if (socket === undefined || statSync(socket).isSocket()) return {};
    } catch { /* The configured socket is unavailable. */ }
    throw new VibeKeyringError("vibe-keyring-unavailable", home);
  }
  const uid = process.geteuid?.();
  const runtime = `/run/user/${uid}`;
  const bus = `${runtime}/bus`;
  try {
    if (uid !== undefined && trustedParents(runtime, uid)) {
      const dir = lstatSync(runtime);
      const socket = lstatSync(bus);
      if (dir.isDirectory() && dir.uid === uid && (dir.mode & 0o7777) === 0o700 &&
          socket.isSocket() && socket.uid === uid) {
        return { XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR || runtime, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` };
      }
    }
  } catch { /* The service user bus must be reachable for keyring mode. */ }
  throw new VibeKeyringError("vibe-keyring-unavailable", home);
}

export function vibeKeyringDiagnostic(stderr: string, home: string): VibeKeyringError | undefined {
  if (/"(?:code|reason)"\s*:\s*"(?:usage_limit|model_billing_denied|completion_billing_denied)"|"(?:status|status_code|http_status)"\s*:\s*402\b|^\s*(?:Error:\s*)?(?:HTTP(?: status)?\s+402\b|402 Payment Required\b)/im.test(stderr)) {
    return new VibeKeyringError("vibe-quota-exhausted", home);
  }
  if (/"(?:code|reason)"\s*:\s*"(?:keyring_unavailable|credential_unavailable)"|\b(?:system keyring is (?:unavailable|locked)|No usable keyring backend|Cannot autolaunch D-Bus without X11 \$DISPLAY)\b/i.test(stderr)) {
    return new VibeKeyringError("vibe-keyring-unavailable", home);
  }
  if (/"(?:code|reason)"\s*:\s*"(?:sign_in_expired|login_required)"|\bMissing MISTRAL_API_KEY environment variable for mistral provider\b|\b(?:Mistral|Vibe) sign-in (?:has )?expired\b/i.test(stderr)) {
    return new VibeKeyringError("vibe-login-required", home);
  }
  return undefined;
}

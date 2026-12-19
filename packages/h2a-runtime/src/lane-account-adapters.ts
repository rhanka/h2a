/** Per-profile credential injection for an explicit lane account (#1140): private one-shot handoff files, fail-closed. */
import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, unlinkSync,
  writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolvePrivateRuntimeRoot } from "./claude-code-cli-isolation.js";
import { canonicalWorkPath } from "./scoped-temp.mjs";
import { ensurePrivateSeatDirectory, writePrivateSeatFile } from "./cli-seat-codecs.js";
import { LaneAccountSourceError, PROVIDER_ACCOUNT_SPECS, validCredentialValue, type LaneAccountSourceFailureReason,
  type LaneCredentialMaterial } from "./lane-account-source.js";

export type LaneAccountProfile = keyof typeof PROVIDER_ACCOUNT_SPECS;

/** Public, secret-free description of a prepared handoff. The secret lives only in the 0600 `secret` and `redact` files. */
export interface LaneCredentialInjection {
  profile: LaneAccountProfile; laneAuthDir: string; secretFile: string; redactFile: string; envPairsFile?: string;
  credentialVar: string; unsetVars: readonly string[];
  /** Non-secret H2A_CRED_* metadata for the interactive wrapper env (paths and variable names only). */
  env: Readonly<Record<string, string>>;
  /** Non-secret child env pairs, also written to `envPairsFile` (e.g. VIBE_HOME). */
  pairs: Readonly<Record<string, string>>;
  /** Remove the lane auth dir; idempotent. Throws LaneCredentialCleanupError (credential files unlinked) if the dir stays. */
  cleanup(): void;
}

export interface ProviderAccountAdapter {
  credentialVar: string; unsetVars: readonly string[];
  /** Materialize non-secret isolated config under the lane auth dir; returns the child env pairs it needs. */
  materialize?(laneAuthDir: string, configEnv: Readonly<NodeJS.ProcessEnv>): Record<string, string>;
}

export interface PrepareLaneCredentialOptions {
  laneId: string; configEnv: Readonly<NodeJS.ProcessEnv>; gateway?: string;
  /** Programmatic test seam only: never parsed from argv, process.env or MCP input. */
  verifiedProfiles?: ReadonlySet<string>;
}

const VIBE_HOME_FILES = ["config.toml", "trusted_folders.toml", "hooks.toml", "managed_config_cache.json"] as const;
const MAX_COPY_BYTES = 1 << 20;

function fail(reason: LaneAccountSourceFailureReason, message: string): never { throw new LaneAccountSourceError(reason, message); }

/** Incomplete removal of a lane handoff: the lane dir is the recovery handle (path only, never the secret). */
export class LaneCredentialCleanupError extends LaneAccountSourceError {
  constructor(readonly laneAuthDir: string) {
    super("account-source-cleanup-failed", `the lane credential handoff could not be fully removed: ${laneAuthDir}`);
  }
}

/** Remove a lane dir; when recursive removal fails, unlink each credential file independently, then report the dir. */
function removeLaneDir(dir: string): void {
  try { rmSync(dir, { recursive: true, force: true }); return; } catch { /* fall back to per-file unlink */ }
  for (const file of ["secret", "redact"]) try { unlinkSync(join(dir, file)); } catch { /* absent or stuck: dir reported */ }
  throw new LaneCredentialCleanupError(dir);
}

/** Refuse a runtime dir whose canonical path or any ancestor holds a .git entry (checkout or worktree; design §2). */
function assertOutsideCheckout(path: string): void {
  for (let dir = canonicalWorkPath(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) fail("account-source-runtime-in-worktree", "the lane auth runtime dir is inside a Git checkout");
    if (dir === dirname(dir)) return;
  }
}

/** Copy one allowlisted file: absent is skipped; a symlink, non-regular or oversized file refuses (bounded read). */
function copyRegularFile(source: string, target: string): void {
  let fd: number;
  try { fd = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  try {
    if (!fstatSync(fd).isFile()) throw new Error("allowlisted config is not a regular file");
    const buffer = Buffer.alloc(MAX_COPY_BYTES + 1);
    let size = 0;
    for (let n = 1; n > 0 && size < buffer.length; size += n) n = readSync(fd, buffer, size, buffer.length - size, null);
    if (size > MAX_COPY_BYTES) throw new Error("allowlisted config exceeds the copy bound");
    const out = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { writeFileSync(out, buffer.subarray(0, size)); } finally { closeSync(out); }
  } finally { closeSync(fd); }
}

/** Every profile is registered; only `vibe` has an adapter. A missing adapter is refused even when marked verified. */
export const PROVIDER_ACCOUNT_ADAPTERS: Readonly<Record<LaneAccountProfile, ProviderAccountAdapter | null>> = Object.freeze({
  vibe: {
    credentialVar: "MISTRAL_API_KEY", unsetVars: Object.freeze(["MISTRAL_API_KEY", "mistral_api_key", "H2A_VIBE_ENV_FILE"]),
    materialize(laneAuthDir, configEnv) {
      // Caller paths verbatim (design §2). Isolated VIBE_HOME: an ambient .env or *.env is never copied, so it cannot shadow the key.
      const source = configEnv.VIBE_HOME || join(configEnv.HOME || homedir(), ".vibe");
      const vibeHome = join(laneAuthDir, "vibe-home");
      ensurePrivateSeatDirectory(vibeHome);
      for (const name of VIBE_HOME_FILES) copyRegularFile(join(source, name), join(vibeHome, name));
      if (existsSync(join(vibeHome, ".env"))) throw new Error("isolated Vibe home holds a .env");
      return { VIBE_HOME: vibeHome };
    },
  },
  claude: null, codex: null, muse: null, agy: null,
});

/** Write the one-shot handoff for one lane under the private runtime root; any failure removes the lane dir. */
/** The per-user lane-auth base: every handoff is a direct child of it (also the native host's redactFile boundary). */
export const laneAuthBase = (): string => join(dirname(resolvePrivateRuntimeRoot()), "h2a-lane-auth");

export function prepareLaneCredentialInjection(profile: string, material: LaneCredentialMaterial,
  opts: PrepareLaneCredentialOptions): LaneCredentialInjection {
  if (opts.gateway === "required") fail("account-source-gateway-conflict", "an explicit account source cannot use a required gateway");
  if (!Object.hasOwn(PROVIDER_ACCOUNT_SPECS, profile)) fail("account-source-invalid", "accountSource is not supported for this profile");
  const name = profile as LaneAccountProfile;
  const spec = PROVIDER_ACCOUNT_SPECS[name];
  const adapter = PROVIDER_ACCOUNT_ADAPTERS[name];
  if (!adapter || (!spec.liveVerified && opts.verifiedProfiles?.has(name) !== true)) {
    fail("account-source-adapter-unverified", `the ${name} account adapter is not live-verified (gate ${spec.probeGate})`);
  }
  const secret = validCredentialValue(material?.accessToken);
  if (typeof opts.laneId !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(opts.laneId) || /^\.+$/.test(opts.laneId)) {
    fail("account-source-invalid", "lane id is not a safe directory name");
  }
  let dir: string | undefined;
  try {
    const laneRoot = laneAuthBase();
    assertOutsideCheckout(laneRoot);
    const root = resolvePrivateRuntimeRoot(laneRoot);
    const candidate = join(root, `${opts.laneId}-${randomBytes(8).toString("hex")}`);
    if (/[\x00-\x1f\x7f]/.test(candidate)) throw new Error("lane auth dir path holds a control character");
    mkdirSync(candidate, { mode: 0o700 });
    dir = candidate;
    ensurePrivateSeatDirectory(dir);
    const pairs = adapter.materialize?.(dir, opts.configEnv) ?? {};
    const envPairsFile = Object.keys(pairs).length > 0 ? join(dir, "env-pairs") : undefined;
    if (envPairsFile) writePrivateSeatFile(envPairsFile, Object.entries(pairs).map(([key, value]) => `${key}=${value}\n`).join(""));
    // Credentials are written last, after every non-secret step. Modes are per-lane 0700/0600 as in arch-1140-r5 §2
    // ("Private Runtime Root & Delivery Primitives"): they isolate other UIDs; same-UID access is the documented residual.
    const secretFile = join(dir, "secret");
    const redactFile = join(dir, "redact");
    writePrivateSeatFile(secretFile, `${secret}\n`);
    writePrivateSeatFile(redactFile, `${secret}\n`);
    const laneAuthDir = dir;
    return { profile: name, laneAuthDir, secretFile, redactFile, ...(envPairsFile ? { envPairsFile } : {}),
      credentialVar: adapter.credentialVar, unsetVars: adapter.unsetVars, pairs,
      env: { H2A_CRED_DIR: laneAuthDir, H2A_CRED_FILE: secretFile, H2A_CRED_VAR: adapter.credentialVar,
        H2A_CRED_UNSET: adapter.unsetVars.join(","), ...(envPairsFile ? { H2A_CRED_ENV_FILE: envPairsFile } : {}) },
      cleanup: () => removeLaneDir(laneAuthDir) };
  } catch (error) {
    if (dir) removeLaneDir(dir);
    if (error instanceof LaneAccountSourceError) throw error;
    return fail("account-source-unreadable", "the lane credential handoff could not be prepared privately");
  }
}

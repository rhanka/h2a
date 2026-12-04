/**
 * Launcher-side verified session identity helpers (`h2a-runtime`).
 *
 * Bridges host launch primitives (`native-host.ts`, `tmux.ts`, `session-exec-wrapper.ts`)
 * and `h2a-runtime` CLI entry points (`index.ts`) with the core session substrate
 * (`session-auth.ts`):
 *  - explicit `LaunchSessionIdentity` contract (`reuse` | `mint` | `none-shell`),
 *  - durable `<host>:<slug>:<uuid12>` + Ed25519 keypair minting under `storeRoot`,
 *  - orphan sweep + pre-spawn `sessionKey`/`secret` generation + launcher fiche/sidecar
 *    publication anchored on `leaderPid` / descendant `h2a-session-*.scope`,
 *  - shell prelude waiting up to 10s for the launcher-published fiche before execing
 *    the host CLI (failing closed without dropping to an interactive login shell).
 */

import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { withFileLock } from "./file-lock.js";
import {
  CANONICAL_LOGIN_RE,
  DEFAULT_AGENT_ROLE,
  ensureSessionRuntimeDirForLauncher,
  mintSessionKeyAndSecret,
  purgeSessionArtifacts,
  readBootId,
  readDescendantSessionScopeUnit,
  readMachineId,
  readPidNamespaceId,
  readProcStat,
  readSessionFiche,
  readSessionSidecar,
  hasSandboxOrQualificationRuntime,
  resolveSessionRuntimeDir,
  SESSION_CLASS_ENV,
  SESSION_PROOF_PATH_ENV,
  SESSION_REF_ENV,
  sessionSecretPath,
  listSessionFiches,
  sweepOrphanSessionFiches,
  UUID_V4_RE,
  verifySessionSecretFile,
  writeBufferAtomic0600,
  writeRelaunchHandoff,
  writeSessionFiche,
  writeSessionSidecar,
  type InvocationMode,
  type SessionClass,
  type SessionFiche,
  type SessionSidecar,
} from "./session-auth.js";
import { guardTestStateWrite } from "./test-state-guard.js";

export type LaunchSessionIdentity =
  | {
      readonly kind: "reuse";
      readonly host: string;
      readonly actorId: string;
      readonly agentUuid: string;
      readonly sessionClass: SessionClass;
      readonly invocationMode: InvocationMode;
      readonly hostSessionId?: string | null | undefined;
      readonly delegatorInstance?: string | null | undefined;
      readonly delegatorSessionKey?: string | null | undefined;
    }
  | {
      readonly kind: "mint";
      readonly host: string;
      readonly label: string;
      readonly sessionClass: SessionClass;
      readonly invocationMode: InvocationMode;
      readonly hostSessionId?: string | null | undefined;
      readonly delegatorInstance?: string | null | undefined;
      readonly delegatorSessionKey?: string | null | undefined;
    }
  | {
      readonly kind: "none-shell";
      readonly sessionClass?: SessionClass | undefined;
    };

export interface MintedActorIdentity {
  readonly actorId: string;
  readonly agentUuid: string;
}

export interface MintLaunchActorInput {
  readonly host: string;
  readonly label: string;
  readonly storeRoot?: string | undefined;
  readonly agentUuid?: string | undefined;
}

export type LaunchActorIdentityMinter = (input: MintLaunchActorInput) => MintedActorIdentity;

let customActorIdentityMinter: LaunchActorIdentityMinter | undefined;

export function registerLaunchActorIdentityMinter(
  minter: LaunchActorIdentityMinter | undefined,
): void {
  customActorIdentityMinter = minter;
}

function normalizeHostSlug(host: string): string {
  const cleaned = host
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "agent";
}

function normalizeLabelSlug(label: string): string {
  const cleaned = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
  return cleaned || "agent";
}

export function deriveCanonicalActorId(host: string, label: string, agentUuid: string): string {
  const hostSlug = normalizeHostSlug(host);
  const labelSlug = normalizeLabelSlug(label);
  const uuidHex = agentUuid.replace(/-/g, "").slice(0, 12).toLowerCase();
  const candidate = `${hostSlug}:${labelSlug}:${uuidHex}`;
  if (!CANONICAL_LOGIN_RE.test(candidate)) {
    return `${hostSlug}:agent:${uuidHex.padEnd(12, "0").slice(0, 12)}`;
  }
  return candidate;
}

export function resolveIdentityStoreRoot(
  storeRoot?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = storeRoot?.trim();
  if (explicit) return explicit;
  const fromEnv = env["H2A_ROOT"]?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), "h2a-workspace", ".h2a");
}

function instancesFileContainsId(instancesPath: string, actorId: string): boolean {
  if (!existsSync(instancesPath)) return false;
  try {
    const raw = readFileSync(instancesPath, "utf8");
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { id?: unknown };
        if (parsed.id === actorId) return true;
      } catch {
        /* tolerate torn legacy lines during scan */
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Default actor identity minter: builds `<host>:<slug>:<uuid12>` + v4 `agentUuid`,
 * writes 0600 Ed25519 key files under `<storeRoot>/keys/`, and appends the
 * registration row to `<storeRoot>/registry/instances.jsonl` under a file lock.
 */
export function defaultMintLaunchActorIdentity(input: MintLaunchActorInput): MintedActorIdentity {
  const agentUuid = input.agentUuid && UUID_V4_RE.test(input.agentUuid)
    ? input.agentUuid.toLowerCase()
    : randomUUID();
  const actorId = deriveCanonicalActorId(input.host, input.label, agentUuid);
  const storeRoot = resolveIdentityStoreRoot(input.storeRoot);
  const keysDir = join(storeRoot, "keys");
  const registryDir = join(storeRoot, "registry");
  const instancesPath = join(registryDir, "instances.jsonl");
  const keysPath = join(registryDir, "keys.jsonl");
  const keyBase = actorId.replace(/[:/]/g, "-");
  const privKeyPath = join(keysDir, `${keyBase}.key.pem`);
  const pubKeyPath = join(keysDir, `${keyBase}.pub.pem`);

  for (const guarded of [storeRoot, keysDir, registryDir, instancesPath, keysPath, privKeyPath, pubKeyPath, `${instancesPath}.lock`]) {
    guardTestStateWrite(guarded);
  }

  mkdirSync(keysDir, { recursive: true, mode: 0o700 });
  mkdirSync(registryDir, { recursive: true, mode: 0o700 });

  let publicKeyPem: string;
  if (existsSync(privKeyPath) && existsSync(pubKeyPath)) {
    publicKeyPem = readFileSync(pubKeyPath, "utf8");
  } else {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    publicKeyPem = publicKey;
    writeBufferAtomic0600(privKeyPath, privateKey);
    writeBufferAtomic0600(pubKeyPath, publicKeyPem);
    try {
      chmodSync(pubKeyPath, 0o644);
    } catch {
      /* ignore */
    }
  }

  withFileLock(instancesPath, () => {
    if (instancesFileContainsId(instancesPath, actorId)) return;
    const nowIso = new Date().toISOString();
    const registration = {
      id: actorId,
      instance: actorId,
      roles: [DEFAULT_AGENT_ROLE],
      scopes: ["default"],
      capabilities: [],
      endpoints: [{ kind: "local-files", uri: storeRoot }],
      publicKeys: [publicKeyPem],
      acceptedPolicies: [],
      createdAt: nowIso,
      agentUuid,
      name: input.label,
    };
    appendFileSync(instancesPath, `${JSON.stringify(registration)}\n`, "utf8");
    const keyEvent = {
      type: "added",
      instance: actorId,
      publicKey: publicKeyPem,
      at: nowIso,
    };
    appendFileSync(keysPath, `${JSON.stringify(keyEvent)}\n`, "utf8");
  });

  return { actorId, agentUuid };
}

export function mintLaunchActorIdentity(input: MintLaunchActorInput): MintedActorIdentity {
  return customActorIdentityMinter
    ? customActorIdentityMinter(input)
    : defaultMintLaunchActorIdentity(input);
}

export type PreparedSessionIdentity =
  | { readonly kind: "none-shell"; readonly sessionClass: SessionClass }
  | {
      readonly kind: "verified";
      readonly runtimeDir: string;
      readonly sessionKey: string;
      readonly secretPath: string;
      readonly secretSha256: string;
      readonly actorId: string;
      readonly agentUuid: string;
      readonly host: string;
      readonly sessionClass: SessionClass;
      readonly invocationMode: InvocationMode;
      readonly hostSessionId: string | null;
      readonly delegatorInstance: string | null;
      readonly delegatorSessionKey: string | null;
      readonly jobId?: string | undefined;
    };

function readVerifiedGlobalCallerContext(): StoredVerifiedCallerContext | undefined {
  return (globalThis as Record<symbol, StoredVerifiedCallerContext | undefined>)[
    VERIFIED_CALLER_CONTEXT_SYMBOL
  ];
}

export function resolveRuntimeDirForLauncher(options: {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly sessionRuntimeDir?: string | undefined;
  readonly isolatedTmpRoot?: string | undefined;
  readonly uid?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly procRoot?: string | undefined;
  readonly linuxRunUserRoot?: string | undefined;
} = {}): string {
  const env = options.env ?? process.env;
  const globalCtx = env === process.env ? readVerifiedGlobalCallerContext() : undefined;
  const allowCreate = !(
    globalCtx?.isForeignPidNamespace &&
    !options.sessionRuntimeDir &&
    !options.isolatedTmpRoot &&
    !hasSandboxOrQualificationRuntime(env, { uid: options.uid, platform: options.platform, procRoot: options.procRoot })
  );
  return ensureSessionRuntimeDirForLauncher({
    env,
    sessionRuntimeDir: options.sessionRuntimeDir,
    isolatedTmpRoot: options.isolatedTmpRoot,
    createIfMissing: allowCreate,
    uid: options.uid,
    platform: options.platform,
    procRoot: options.procRoot,
    linuxRunUserRoot: options.linuxRunUserRoot,
  });
}

/**
 * Core-side resume primitives. The h2a entry injects the readers of record
 * (`bindings.ts` with its pending winner, `possession.ts` under the registry
 * lock) before dispatching here; a standalone runtime uses the readers below.
 */
export interface ResumeIdentityProvider {
  readonly findBinding: (
    storeRoot: string,
    host: string,
    hostSessionId: string,
  ) => { readonly instance: string; readonly agentUuid: string } | undefined;
  readonly provesLocalKey: (storeRoot: string, instance: string) => boolean;
}

let resumeIdentityProvider: ResumeIdentityProvider | undefined;

export function registerResumeIdentityProvider(provider: ResumeIdentityProvider | undefined): void {
  resumeIdentityProvider = provider;
}

/**
 * Complete (LF-terminated) JSONL rows that mention `value`, in file order.
 * Only the candidate lines are parsed, so the cost no longer grows with the
 * journal; a torn tail is never read.
 */
function jsonlRowsMentioning(file: string, value: string): Record<string, unknown>[] {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    return [];
  }
  const probe = Buffer.from(JSON.stringify(value), "utf8");
  const rows: Record<string, unknown>[] = [];
  for (let at = bytes.indexOf(probe); at !== -1; ) {
    const start = at === 0 ? 0 : bytes.lastIndexOf(10, at - 1) + 1;
    const end = bytes.indexOf(10, at);
    if (end === -1) break;
    try {
      const row: unknown = JSON.parse(bytes.toString("utf8", start, end));
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row as Record<string, unknown>);
    } catch {
      /* a malformed line never proves anything */
    }
    at = bytes.indexOf(probe, end + 1);
  }
  return rows;
}

/**
 * Standalone proof of local key possession, same rule as `possession.ts`: the
 * instance must be registered, its active keys are the registered ones plus
 * the `added` minus the `revoked` key events, the public file must derive
 * from the private one, and a fresh signature must verify against an active
 * key. The private key is read as bytes and wiped. No registry lock is taken
 * here: only complete lines are read, and a miss mints a fresh login.
 */
function provesLocalKeyStandalone(storeRoot: string, instance: string): boolean {
  const keyBase = instance.replace(/[:/]/g, "-");
  const privPath = join(storeRoot, "keys", `${keyBase}.key.pem`);
  const pubPath = join(storeRoot, "keys", `${keyBase}.pub.pem`);
  let privBytes: Buffer | undefined;
  try {
    const privStat = lstatSync(privPath);
    const pubStat = lstatSync(pubPath);
    if (!privStat.isFile() || privStat.isSymbolicLink() || !pubStat.isFile() || pubStat.isSymbolicLink()) {
      return false;
    }
    const registration = jsonlRowsMentioning(join(storeRoot, "registry", "instances.jsonl"), instance)
      .find((row) => row["id"] === instance);
    if (!registration || registration["revoked"] === true || !Array.isArray(registration["publicKeys"])) {
      return false;
    }
    const active = new Set<string>(
      (registration["publicKeys"] as unknown[]).filter((pk): pk is string => typeof pk === "string"),
    );
    const events = jsonlRowsMentioning(join(storeRoot, "registry", "keys.jsonl"), instance)
      .filter((row) => row["instance"] === instance && typeof row["publicKey"] === "string");
    for (const row of events) if (row["type"] === "added") active.add(row["publicKey"] as string);
    for (const row of events) if (row["type"] === "revoked") active.delete(row["publicKey"] as string);
    privBytes = readFileSync(privPath);
    const privateKey = createPrivateKey(privBytes);
    const derived = createPublicKey(privateKey).export({ type: "spki", format: "der" });
    if (!derived.equals(createPublicKey(readFileSync(pubPath)).export({ type: "spki", format: "der" }))) {
      return false;
    }
    const nonce = randomBytes(32);
    const signature = sign(null, nonce, privateKey);
    return [...active].some((pem) => {
      try {
        return verify(null, nonce, pem, signature);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  } finally {
    privBytes?.fill(0);
  }
}

/** Proof of local key possession for a resumed login; total, never throws. */
export function provesResumeKey(storeRoot: string, instance: string): boolean {
  if (!CANONICAL_LOGIN_RE.test(instance)) return false;
  if (resumeIdentityProvider) {
    try {
      return resumeIdentityProvider.provesLocalKey(storeRoot, instance);
    } catch {
      // A contended registry lock must not cost the session its login: fall
      // through to the lock-free read of complete lines.
    }
  }
  return provesLocalKeyStandalone(storeRoot, instance);
}

/**
 * Resolve an existing `(actorId, agentUuid)` pair from the conversation's
 * latest identity binding when resuming a session whose registry row lacks
 * identity fields, only after proving local key possession. Returns
 * `undefined` when unbacked so callers fall back to minting a fresh login.
 * As in `bindings.ts`, `workspaceId` is metadata and never a match key.
 */
export function lookupBoundResumeIdentity(input: {
  readonly host: string;
  readonly hostSessionId?: string | undefined;
  readonly storeRoot?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): { readonly actorId: string; readonly agentUuid: string } | undefined {
  const convId = input.hostSessionId?.trim();
  if (!convId || input.host === "shell") return undefined;
  const storeRoot = resolveIdentityStoreRoot(input.storeRoot, input.env);
  let matched: { readonly instance?: unknown; readonly agentUuid?: unknown } | undefined;
  try {
    matched = resumeIdentityProvider
      ? resumeIdentityProvider.findBinding(storeRoot, input.host, convId)
      : jsonlRowsMentioning(join(storeRoot, "identity", "bindings.jsonl"), convId)
          .filter((row) => row["host"] === input.host && row["providerSessionId"] === convId)
          .at(-1);
  } catch {
    return undefined;
  }
  if (
    !matched ||
    typeof matched.instance !== "string" ||
    typeof matched.agentUuid !== "string" ||
    !UUID_V4_RE.test(matched.agentUuid) ||
    !provesResumeKey(storeRoot, matched.instance)
  ) {
    return undefined;
  }
  return { actorId: matched.instance, agentUuid: matched.agentUuid };
}

/** Identity of the live session fiche that already carries this conversation. */
function liveFicheResumeIdentity(
  host: string,
  hostSessionId: string | undefined,
  env: Readonly<Record<string, string | undefined>> | undefined,
): { readonly actorId: string; readonly agentUuid: string } | undefined {
  if (!hostSessionId) return undefined;
  try {
    const runtimeDir = resolveSessionRuntimeDir({ ...(env ? { env } : {}), createIfMissing: false }).dir;
    const fiche = listSessionFiches(runtimeDir).find(
      (candidate) => candidate.host === host && candidate.hostSessionId === hostSessionId,
    );
    return fiche ? { actorId: fiche.actorId, agentUuid: fiche.agentUuid } : undefined;
  } catch {
    return undefined;
  }
}

export class ForeignResumeRefusedError extends Error {
  readonly code = "session-not-owned-by-caller" as const;

  constructor(message: string) {
    super(message);
    this.name = "ForeignResumeRefusedError";
  }
}

export function resolveLaunchSessionIdentity(input: {
  readonly host: string;
  readonly label: string;
  readonly sessionClass: SessionClass;
  readonly invocationMode: InvocationMode;
  readonly hostSessionId?: string | null | undefined;
  readonly actorId?: string | undefined;
  readonly agentUuid?: string | undefined;
  readonly delegatorInstance?: string | undefined;
  readonly delegatorSessionKey?: string | undefined;
  readonly caller?: {
    readonly actorId: string | null;
    readonly sessionKey: string | null;
    readonly isAgent?: boolean | undefined;
  } | undefined;
  readonly storeRoot?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}): LaunchSessionIdentity {
  if (input.host === "shell") {
    return { kind: "none-shell", sessionClass: input.sessionClass };
  }
  const host = input.host;
  const caller = input.caller ?? resolveCurrentCallerSessionContext(input.env);
  const callerIsAgent = caller.isAgent ?? (caller.actorId !== null);
  const trimmedHostSessionId = input.hostSessionId?.trim();
  const hasResumeTarget = Boolean(
    (trimmedHostSessionId && trimmedHostSessionId.length > 0) ||
    (input.actorId && input.agentUuid),
  );
  // Order of DESIGN § 1.2.A: live fiche, then the registry row, then the
  // conversation binding; a login is reused only once its local key is proven.
  const storeRoot = resolveIdentityStoreRoot(input.storeRoot, input.env);
  const recorded = [
    liveFicheResumeIdentity(host, trimmedHostSessionId, input.env),
    input.actorId && input.agentUuid
      ? { actorId: input.actorId, agentUuid: input.agentUuid }
      : undefined,
  ].find((candidate) => candidate !== undefined && provesResumeKey(storeRoot, candidate.actorId));
  const resolved =
    recorded ??
    (trimmedHostSessionId
      ? lookupBoundResumeIdentity({
          host,
          hostSessionId: trimmedHostSessionId,
          storeRoot: input.storeRoot,
          env: input.env,
        })
      : undefined);

  if (hasResumeTarget && callerIsAgent && caller.actorId) {
    const ownsByActor = resolved !== undefined && resolved.actorId === caller.actorId;
    const ownsByDelegator =
      input.delegatorInstance !== undefined && input.delegatorInstance === caller.actorId;
    if (!ownsByActor && !ownsByDelegator) {
      const message =
        `session-not-owned-by-caller: refusing to resume conversation ` +
        `"${trimmedHostSessionId || input.label}" as verified agent "${caller.actorId}" ` +
        `(target actor="${resolved?.actorId ?? "unknown"}", target delegator="${input.delegatorInstance ?? "none"}")`;
      writeRuntimeIdentitySecurityEvent({
        reasonCode: "session-not-owned-by-caller",
        commandVerb: "run",
        message,
        actorId: caller.actorId,
        sessionKey: caller.sessionKey,
        host,
        sessionClass: input.sessionClass,
        delegatorInstance: input.delegatorInstance ?? null,
        alert: true,
        ...(input.env !== undefined ? { env: input.env } : {}),
      });
      throw new ForeignResumeRefusedError(message);
    }
  }

  if (resolved) {
    // Preserve recorded delegator provenance on resume rather than overwriting it with the resuming caller.
    const delegatorInstance = input.delegatorInstance;
    const delegatorSessionKey = input.delegatorSessionKey;
    return {
      kind: "reuse",
      host,
      actorId: resolved.actorId,
      agentUuid: resolved.agentUuid,
      sessionClass: input.sessionClass,
      invocationMode: input.invocationMode,
      ...(trimmedHostSessionId ? { hostSessionId: trimmedHostSessionId } : {}),
      ...(delegatorInstance ? { delegatorInstance } : {}),
      ...(delegatorSessionKey ? { delegatorSessionKey } : {}),
    };
  }
  const delegatorInstance = hasResumeTarget
    ? input.delegatorInstance
    : (input.delegatorInstance ?? caller.actorId ?? undefined);
  const delegatorSessionKey = hasResumeTarget
    ? input.delegatorSessionKey
    : (input.delegatorSessionKey ?? caller.sessionKey ?? undefined);
  return {
    kind: "mint",
    host,
    label: input.label,
    sessionClass: input.sessionClass,
    invocationMode: input.invocationMode,
    ...(trimmedHostSessionId ? { hostSessionId: trimmedHostSessionId } : {}),
    ...(delegatorInstance ? { delegatorInstance } : {}),
    ...(delegatorSessionKey ? { delegatorSessionKey } : {}),
  };
}

/**
 * Prepare a new session launch BEFORE spawning the wrapper/process:
 *  - sweeps orphan fiches in the runtime directory,
 *  - resolves or mints `(actorId, agentUuid)`,
 *  - generates a fresh `sessionKey` and 0600 CSPRNG secret.
 * Throws fail-closed if the runtime directory is unavailable or unsafe.
 */
export function prepareSessionIdentityLaunch(
  identity: LaunchSessionIdentity | undefined,
  options: {
    readonly jobId?: string | undefined;
    readonly sessionRuntimeDir?: string | undefined;
    readonly isolatedTmpRoot?: string | undefined;
    readonly storeRoot?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
    readonly uid?: number | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly procRoot?: string | undefined;
    readonly linuxRunUserRoot?: string | undefined;
  } = {},
): PreparedSessionIdentity {
  if (!identity || identity.kind === "none-shell") {
    return {
      kind: "none-shell",
      sessionClass: identity?.sessionClass ?? "human",
    };
  }

  const runtimeDir = resolveRuntimeDirForLauncher({
    env: options.env,
    sessionRuntimeDir: options.sessionRuntimeDir,
    isolatedTmpRoot: options.isolatedTmpRoot,
    uid: options.uid,
    platform: options.platform,
    procRoot: options.procRoot,
    linuxRunUserRoot: options.linuxRunUserRoot,
  });

  sweepOrphanSessionFiches(runtimeDir);

  let actorId: string;
  let agentUuid: string;
  if (identity.kind === "reuse") {
    actorId = identity.actorId;
    agentUuid = identity.agentUuid;
  } else {
    const minted = mintLaunchActorIdentity({
      host: identity.host,
      label: identity.label,
      storeRoot: options.storeRoot,
    });
    actorId = minted.actorId;
    agentUuid = minted.agentUuid;
  }

  const mintedSecret = mintSessionKeyAndSecret(runtimeDir);

  return {
    kind: "verified",
    runtimeDir,
    sessionKey: mintedSecret.sessionKey,
    secretPath: mintedSecret.secretPath,
    secretSha256: mintedSecret.secretSha256,
    actorId,
    agentUuid,
    host: identity.host,
    sessionClass: identity.sessionClass,
    invocationMode: identity.invocationMode,
    hostSessionId: identity.hostSessionId ?? null,
    delegatorInstance: identity.delegatorInstance ?? null,
    delegatorSessionKey: identity.delegatorSessionKey ?? null,
    ...(options.jobId !== undefined ? { jobId: options.jobId } : {}),
  };
}

export function applyVerifiedSessionEnv(
  env: Record<string, string>,
  prepared: Extract<PreparedSessionIdentity, { readonly kind: "verified" }>,
): void {
  env[SESSION_CLASS_ENV] = prepared.sessionClass;
  env[SESSION_REF_ENV] = prepared.sessionKey;
  env[SESSION_PROOF_PATH_ENV] = prepared.secretPath;
  if (prepared.jobId) {
    env["REMOTE_JOB_ID"] = prepared.jobId;
  }
}

export function cleanupFailedSessionIdentityLaunch(
  prepared: PreparedSessionIdentity | undefined,
): void {
  if (!prepared || prepared.kind !== "verified") return;
  purgeSessionArtifacts(prepared.runtimeDir, prepared.sessionKey);
}

export function writeLauncherRelaunchHandoff(
  prepared: Extract<PreparedSessionIdentity, { readonly kind: "verified" }>,
): string {
  return writeRelaunchHandoff(prepared.runtimeDir, {
    version: 1,
    sessionKey: prepared.sessionKey,
    actorId: prepared.actorId,
    agentUuid: prepared.agentUuid,
    host: prepared.host,
    invocationMode: prepared.invocationMode,
    sessionClass: prepared.sessionClass,
    delegatorInstance: prepared.delegatorInstance,
    delegatorSessionKey: prepared.delegatorSessionKey,
    hostSessionId: prepared.hostSessionId,
    ...(prepared.jobId !== undefined ? { jobId: prepared.jobId } : {}),
    secretPath: prepared.secretPath,
    secretSha256: prepared.secretSha256,
    issuedAt: new Date().toISOString(),
  });
}

export function publishLauncherSessionFiche(
  prepared: Extract<PreparedSessionIdentity, { readonly kind: "verified" }>,
  input: {
    readonly leaderPid: number;
    readonly leaderStartTime?: string | undefined;
    readonly cliPid?: number | null | undefined;
    readonly cliStartTime?: string | null | undefined;
    readonly expectScope: boolean;
    readonly scopeTimeoutMs?: number | undefined;
    readonly procRoot?: string | undefined;
  },
): SessionFiche {
  const procRoot = input.procRoot ?? "/proc";
  const leaderStartTime =
    input.leaderStartTime ?? readProcStat(input.leaderPid, procRoot)?.startTime ?? "0";
  const cliPid = input.cliPid ?? null;
  const cliStartTime =
    cliPid !== null
      ? input.cliStartTime ?? readProcStat(cliPid, procRoot)?.startTime ?? null
      : null;
  const scopeUnit = input.expectScope
    ? readDescendantSessionScopeUnit(input.leaderPid, {
        procRoot,
        expectScope: true,
        timeoutMs: input.scopeTimeoutMs ?? 1_000,
      })
    : null;
  const fiche: SessionFiche = {
    version: 1,
    sessionKey: prepared.sessionKey,
    actorId: prepared.actorId,
    agentUuid: prepared.agentUuid,
    host: prepared.host,
    invocationMode: prepared.invocationMode,
    createdBy: "launcher",
    hostSessionId: prepared.hostSessionId,
    cliPid,
    cliStartTime,
    sessionClass: prepared.sessionClass,
    delegatorInstance: prepared.delegatorInstance,
    delegatorSessionKey: prepared.delegatorSessionKey,
    secretSha256: prepared.secretSha256,
    leaderPid: input.leaderPid,
    leaderStartTime,
    bootId: readBootId(procRoot) ?? "nonlinux-boot",
    pidNamespace: readPidNamespaceId("self", procRoot) ?? "nonlinux-pidns",
    machineId: readMachineId(),
    scopeUnit,
    issuedAt: new Date().toISOString(),
  };
  writeSessionFiche(prepared.runtimeDir, fiche);
  return fiche;
}

export function publishLauncherSidecar(
  sessionKey: string,
  sidecarPid: number,
  options: {
    readonly sidecarStartTime?: string | undefined;
    readonly sessionRuntimeDir?: string | undefined;
    readonly isolatedTmpRoot?: string | undefined;
    readonly procRoot?: string | undefined;
  } = {},
): SessionSidecar {
  const procRoot = options.procRoot ?? "/proc";
  const runtimeDir = resolveRuntimeDirForLauncher({
    sessionRuntimeDir: options.sessionRuntimeDir,
    isolatedTmpRoot: options.isolatedTmpRoot,
  });
  const sidecarStartTime =
    options.sidecarStartTime ?? readProcStat(sidecarPid, procRoot)?.startTime ?? "0";
  const sidecar: SessionSidecar = {
    version: 1,
    sessionKey,
    sidecarPid,
    sidecarStartTime,
    bootId: readBootId(procRoot) ?? "nonlinux-boot",
    pidNamespace: readPidNamespaceId("self", procRoot) ?? "nonlinux-pidns",
    machineId: readMachineId(),
    issuedAt: new Date().toISOString(),
  };
  writeSessionSidecar(runtimeDir, sidecar);
  return sidecar;
}

export function carryForwardNativeSidecarIfAny(
  oldSessionKey: string | undefined,
  newSessionKey: string,
  options: {
    readonly sessionRuntimeDir?: string | undefined;
    readonly isolatedTmpRoot?: string | undefined;
  } = {},
): SessionSidecar | undefined {
  if (!oldSessionKey) return undefined;
  const runtimeDir = resolveRuntimeDirForLauncher({
    sessionRuntimeDir: options.sessionRuntimeDir,
    isolatedTmpRoot: options.isolatedTmpRoot,
  });
  const existing = readSessionSidecar(runtimeDir, oldSessionKey);
  if (!existing) return undefined;
  const carried: SessionSidecar = {
    ...existing,
    sessionKey: newSessionKey,
    issuedAt: new Date().toISOString(),
  };
  writeSessionSidecar(runtimeDir, carried);
  return carried;
}

const VERIFIED_CALLER_CONTEXT_SYMBOL = Symbol.for("h2a.verifiedCallerContext");

interface StoredVerifiedCallerContext {
  readonly verified?: boolean;
  readonly isAgent?: boolean;
  readonly isForeignPidNamespace?: boolean;
  readonly actorId?: string | null;
  readonly sessionKey?: string | null;
  readonly mode?: string;
  readonly host?: string | null;
  readonly agentUuid?: string | null;
  readonly delegatorInstance?: string | null;
}

/**
 * `h2a identity status`: the caller the CLI guard verified for THIS process.
 * It reports what was proved (never the session key or secret), so an agent
 * can check which instance its `--as` login resolves to without the MCP.
 */
export function describeVerifiedCaller(): {
  readonly verified: boolean;
  readonly mode: string;
  readonly instance: string | null;
  readonly host: string | null;
  readonly agentUuid: string | null;
  readonly delegatorInstance: string | null;
  readonly channel: "cli";
} {
  const ctx = readVerifiedGlobalCallerContext();
  return {
    verified: ctx?.verified === true,
    mode: ctx?.mode ?? "unverified",
    instance: ctx?.actorId ?? null,
    host: ctx?.host ?? null,
    agentUuid: ctx?.agentUuid ?? null,
    delegatorInstance: ctx?.delegatorInstance ?? null,
    channel: "cli",
  };
}

export function writeRuntimeIdentitySecurityEvent(input: {
  readonly reasonCode: string;
  readonly commandVerb: string;
  readonly message: string;
  readonly actorId?: string | null;
  readonly sessionKey?: string | null;
  readonly host?: string | null;
  readonly sessionClass?: SessionClass | null;
  readonly delegatorInstance?: string | null;
  readonly alert?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): void {
  const env = input.env ?? process.env;
  const xdgState = env["XDG_STATE_HOME"]?.trim();
  const home = env["HOME"]?.trim() || homedir();
  const dir = join(xdgState && xdgState.length > 0 ? xdgState : join(home, ".local", "state"), "h2a");
  const at = new Date().toISOString();
  const auditRow = {
    at,
    stage: "cli",
    outcome: "denied",
    reasonCode: input.reasonCode,
    verificationMode: "proc-lineage",
    codexThreadAudit: null,
    grantId: null,
    grantAct: null,
    claimedLogin: input.actorId ?? null,
    verifiedLogin: input.actorId ?? null,
    sessionKey: input.sessionKey ?? null,
    host: input.host ?? null,
    sessionClass: input.sessionClass ?? null,
    delegatorInstance: input.delegatorInstance ?? null,
    commandVerb: input.commandVerb,
    callerPid: process.pid,
    leaderPid: null,
    scopeUnit: null,
    isTty: process.stdin.isTTY === true,
  };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, "cli-identity-audit.jsonl"), `${JSON.stringify(auditRow)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch {
    process.stderr.write(`[h2a-audit-fallback] ${JSON.stringify(auditRow)}\n`);
  }
  if (input.alert) {
    const alertRow = {
      at,
      kind: "cli-identity-alert",
      reasonCode: input.reasonCode,
      commandVerb: input.commandVerb,
      claimedLogin: input.actorId ?? null,
      verifiedLogin: input.actorId ?? null,
      callerPid: process.pid,
      message: input.message,
    };
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      appendFileSync(join(dir, "owner-alerts.jsonl"), `${JSON.stringify(alertRow)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      process.stderr.write(`[h2a-alert-fallback] ${JSON.stringify(alertRow)}\n`);
    }
  }
}

export function resolveCurrentCallerSessionContext(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: {
    readonly sessionRuntimeDir?: string | undefined;
    readonly isolatedTmpRoot?: string | undefined;
    readonly procRoot?: string | undefined;
  } = {},
): {
  readonly sessionKey: string | null;
  readonly actorId: string | null;
  readonly isAgent: boolean;
} {
  if (!options.sessionRuntimeDir && !options.isolatedTmpRoot && env === process.env) {
    const globalCtx = (globalThis as Record<symbol, StoredVerifiedCallerContext | undefined>)[
      VERIFIED_CALLER_CONTEXT_SYMBOL
    ];
    if (globalCtx?.verified) {
      return {
        sessionKey: globalCtx.sessionKey ?? null,
        actorId: globalCtx.actorId ?? null,
        isAgent: globalCtx.isAgent === true,
      };
    }
  }
  const sessionKey = env[SESSION_REF_ENV]?.trim();
  const procRoot = options.procRoot ?? "/proc";
  const currentBootId = readBootId(procRoot) ?? "nonlinux-boot";
  const currentPidNs = readPidNamespaceId("self", procRoot) ?? "nonlinux-pidns";
  try {
    const runtimeDir = resolveSessionRuntimeDir({
      env,
      sessionRuntimeDir: options.sessionRuntimeDir,
      isolatedTmpRoot: options.isolatedTmpRoot,
      createIfMissing: false,
    }).dir;
    const fiches = listSessionFiches(runtimeDir);
    // 1. Prefer verified /proc lineage ancestor matching a live fiche + valid 0600 secret.
    let curPid = process.pid;
    const seen = new Set<number>();
    for (let hop = 0; hop < 64 && curPid > 0 && !seen.has(curPid); hop++) {
      seen.add(curPid);
      const st = readProcStat(curPid, procRoot);
      if (!st) break;
      const match = fiches.find(
        (f) =>
          f.bootId === currentBootId &&
          f.pidNamespace === currentPidNs &&
          f.leaderPid === curPid &&
          f.leaderStartTime === st.startTime,
      );
      if (match) {
        const secOk = verifySessionSecretFile(
          sessionSecretPath(runtimeDir, match.sessionKey),
          match.secretSha256,
        );
        if (secOk) {
          return { sessionKey: match.sessionKey, actorId: match.actorId, isAgent: true };
        }
      }
      if (st.ppid <= 0 || curPid === 1) break;
      curPid = st.ppid;
    }
    // 2. Bounded pidns-session-ref fallback when isolated PID namespace differs and secret matches.
    if (sessionKey) {
      const fiche = readSessionFiche(runtimeDir, sessionKey);
      if (
        fiche &&
        fiche.bootId === currentBootId &&
        fiche.pidNamespace !== currentPidNs
      ) {
        const secOk = verifySessionSecretFile(
          sessionSecretPath(runtimeDir, fiche.sessionKey),
          fiche.secretSha256,
        );
        if (secOk) {
          return { sessionKey, actorId: fiche.actorId, isAgent: true };
        }
      }
    }
    return { sessionKey: sessionKey ?? null, actorId: null, isAgent: false };
  } catch {
    return { sessionKey: sessionKey ?? null, actorId: null, isAgent: false };
  }
}

export function checkCallerOwnsTargetSession(input: {
  readonly commandVerb: string;
  readonly targetLabel: string;
  readonly targetDelegatorInstance: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly sessionRuntimeDir?: string;
}): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const caller = resolveCurrentCallerSessionContext(input.env ?? process.env, {
    ...(input.sessionRuntimeDir ? { sessionRuntimeDir: input.sessionRuntimeDir } : {}),
  });
  if (!caller.isAgent || !caller.actorId) {
    return { ok: true };
  }
  if (input.targetDelegatorInstance === caller.actorId) {
    return { ok: true };
  }
  const message =
    `session-not-owned-by-caller: refusing \`h2a ${input.commandVerb} ${input.targetLabel}\` ` +
    `(target delegator="${input.targetDelegatorInstance ?? "none"}", caller="${caller.actorId}")`;
  writeRuntimeIdentitySecurityEvent({
    reasonCode: "session-not-owned-by-caller",
    commandVerb: input.commandVerb,
    message,
    actorId: caller.actorId,
    sessionKey: caller.sessionKey,
    delegatorInstance: input.targetDelegatorInstance ?? null,
    alert: true,
    ...(input.env !== undefined ? { env: input.env } : {}),
  });
  return { ok: false, message };
}

export function findActiveSessionKey(input: {
  readonly actorId?: string | undefined;
  readonly hostSessionId?: string | undefined;
  readonly sessionRuntimeDir?: string | undefined;
}): string | undefined {
  if (!input.actorId && !input.hostSessionId) return undefined;
  try {
    const runtimeDir = resolveSessionRuntimeDir({
      sessionRuntimeDir: input.sessionRuntimeDir,
      createIfMissing: false,
    }).dir;
    const fiches = listSessionFiches(runtimeDir);
    const match = fiches.find(
      (f) =>
        (input.actorId !== undefined && f.actorId === input.actorId) ||
        (input.hostSessionId !== undefined && f.hostSessionId === input.hostSessionId),
    );
    return match?.sessionKey;
  } catch {
    return undefined;
  }
}

/**
 * Bounded 10s bash wait inserted at the top of `LOCAL_WRAPPER`,
 * `STRUCTURED_LOCAL_WRAPPER`, `HEADLESS_WRAPPER`, and `agy-headless.ts`
 * when `H2A_SESSION_REF` is set: refuses to start the CLI or fall back to an
 * interactive login shell if the launcher-published fiche is still absent.
 */
export const WAIT_FOR_FICHE_SHELL_PRELUDE =
  'if [ -n "${H2A_SESSION_REF:-}" ]; then ' +
  '_h2a_rt=""; ' +
  'if [ -n "${H2A_SESSION_PROOF_PATH:-}" ]; then _h2a_rt="$(dirname -- "$(dirname -- "${H2A_SESSION_PROOF_PATH}")")"; fi; ' +
  'if [ -z "${_h2a_rt}" ]; then _h2a_rt="/run/user/$(id -u)/h2a"; fi; ' +
  '_h2a_fiche="${_h2a_rt}/sessions/${H2A_SESSION_REF}.json"; ' +
  '_h2a_n=0; ' +
  'while [ ! -f "${_h2a_fiche}" ] && [ "${_h2a_n}" -lt 200 ]; do sleep 0.05; _h2a_n=$((_h2a_n + 1)); done; ' +
  'if [ ! -f "${_h2a_fiche}" ]; then ' +
  'echo "[h2a] session fiche missing after 10s for ${H2A_SESSION_REF}" >&2; ' +
  'rm -f -- "${H2A_SESSION_PROOF_PATH:-}" >/dev/null 2>&1 || true; ' +
  'exit 2; ' +
  'fi; ' +
  'unset _h2a_rt _h2a_fiche _h2a_n; ' +
  'fi';

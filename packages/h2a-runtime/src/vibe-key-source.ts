import { readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseEnv } from "node:util";
import { assertApiKeySyntax, scrubSecret, validApiKey, VIBE_ENV_FILE_ENV, VIBE_KEY_VAR } from "./vibe-headless.js";

/** Explicit per-lane credential source for a headless Vibe run (#1140). */
export type VibeKeySource = { kind: "keyring"; account: string } | { kind: "file"; path: string };
/** Secret-free provenance of the key a lane received. */
export type VibeKeySourceRecord =
  | { kind: "keyring"; accountId: string; accountLabel?: string }
  | { kind: "file"; path: string } | { kind: "env-file"; path: string } | { kind: "env" };
export type VibeKeySourceFailureReason = "key-source-invalid" | "key-source-locked" | "key-source-unreadable"
  | "key-source-missing" | "key-source-ambiguous" | "key-source-removed" | "key-source-expired"
  | "key-source-scope-mismatch" | "key-source-malformed";
export interface ResolvedVibeKey { apiKey: string; record: VibeKeySourceRecord }
/** Narrow structural seam over the llm-mesh administrative facade, injectable by tests. */
export interface VibeKeyringFacade {
  listAccounts(input: { ownerScope: string }): Promise<readonly
    { accountId: string; accountLabel?: string | undefined; providerId: string; status: string }[]>;
  acquire(input: { accountId: string; ownerScopeRef: string; targetProviderId: string; transportProviderId: string;
    requestId: string }): Promise<{ material: { accessToken: string; accountId?: string | null | undefined } }>;
  release(acquisition: never): Promise<void>;
}

/** Typed refusal. Messages are static: they name the source, never a key value. */
export class VibeKeySourceError extends Error {
  constructor(readonly reason: VibeKeySourceFailureReason, message: string) { super(message); this.name = "VibeKeySourceError"; }
}

function fail(reason: VibeKeySourceFailureReason, message: string): never { throw new VibeKeySourceError(reason, message); }

export function validateVibeKeySource(value: unknown): VibeKeySource {
  const proto = value !== null && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (proto === Object.prototype || proto === null) {
    const v = value as Record<string, unknown>;
    const keys = Object.keys(v).sort().join(",");
    if (v.kind === "keyring" && keys === "account,kind" && typeof v.account === "string" && v.account.trim()
      && v.account.length <= 128 && !/[\x00-\x1f\x7f]/.test(v.account)) return { kind: "keyring", account: v.account };
    if (v.kind === "file" && keys === "kind,path" && typeof v.path === "string" && isAbsolute(v.path)
      && !/[\0\r\n]/.test(v.path)) return { kind: "file", path: v.path };
  }
  return fail("key-source-invalid", 'keySource must be { kind: "keyring", account } or { kind: "file", path } (absolute)');
}

function validKey(value: string): string {
  try { return validApiKey(value); } catch { return fail("key-source-malformed", `${VIBE_KEY_VAR} is malformed`); }
}

/** Read only MISTRAL_API_KEY from one regular `.env` file, with no other fallback. */
export function resolveVibeKeyFromFile(path: string): string {
  let text: string;
  try {
    if (!statSync(path).isFile()) fail("key-source-unreadable", `${VIBE_KEY_VAR} key file is not a regular file`);
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof VibeKeySourceError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") fail("key-source-missing", `${VIBE_KEY_VAR} key file does not exist`);
    return fail("key-source-unreadable", `${VIBE_KEY_VAR} key file is unreadable`);
  }
  try { assertApiKeySyntax(text); } catch { fail("key-source-malformed", `${VIBE_KEY_VAR} is malformed`); }
  const value = parseEnv(text)[VIBE_KEY_VAR];
  if (!value?.trim()) fail("key-source-missing", `${VIBE_KEY_VAR} is missing from the key file`);
  return validKey(value);
}

// @sentropic/cluster-mesh 0.26.0 folds removal and scope refusals into no_active_account.
const ACQUIRE_REASONS: Record<string, VibeKeySourceFailureReason> = { no_account: "key-source-missing",
  "account-removed": "key-source-removed", "scope-mismatch": "key-source-scope-mismatch",
  "access-unavailable": "key-source-expired", no_active_account: "key-source-expired" };

function keyringReason(error: unknown): VibeKeySourceFailureReason {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === "string" && Object.hasOwn(ACQUIRE_REASONS, code)) return ACQUIRE_REASONS[code]!;
  if (typeof message === "string" && message.includes("lock acquisition timed out")) return "key-source-unreadable";
  return "key-source-locked";
}

async function defaultFacade(configEnv: Readonly<NodeJS.ProcessEnv>, ownerScope: string): Promise<VibeKeyringFacade> {
  const { createCliLlmMeshFacade } = await import("./llm-mesh-accounts.js");
  const keyringDir = configEnv.SENTROPIC_LLM_MESH_KEYRING_DIR?.trim()
    || join(configEnv.HOME?.trim() || homedir(), ".sentropic", "llm-mesh-keyring");
  return createCliLlmMeshFacade({ keyringDir, ownerScope });
}

/** `configEnv` is the effective config env: owner scope and keyring dir are read there, never from process.env. */
export interface ResolveVibeKeyOptions {
  launchEnv: Readonly<NodeJS.ProcessEnv>; configEnv: Readonly<NodeJS.ProcessEnv>; facade?: VibeKeyringFacade; requestId?: string;
}

/** Read exactly one enrolled mistral-vibe account, then release its reservation without an outcome. */
export async function resolveVibeKeyFromKeyring(account: string, options: ResolveVibeKeyOptions): Promise<ResolvedVibeKey> {
  const ownerScope = options.configEnv.H2A_LLM_MESH_OWNER_SCOPE?.trim() || `cli:${hostname()}`;
  const named = `${VIBE_KEY_VAR} keyring account "${account}"`;
  const facade = options.facade ?? await defaultFacade(options.configEnv, ownerScope).catch(() => fail("key-source-locked", `${named} keyring is unavailable`));
  let accounts: Awaited<ReturnType<VibeKeyringFacade["listAccounts"]>>;
  try { accounts = await facade.listAccounts({ ownerScope }); }
  catch (error) { return fail(keyringReason(error), `${named} could not be read from the keyring`); }
  const matches = accounts.filter(entry => entry.providerId === "mistral-vibe"
    && (entry.accountId === account || entry.accountLabel === account));
  if (matches.length === 0) fail("key-source-missing", `${named} is not enrolled`);
  if (matches.length > 1) fail("key-source-ambiguous", `${named} matches several enrolled accounts`);
  const selected = matches[0]!;
  if (["reauth_required", "expired", "revoked"].includes(selected.status)) fail("key-source-expired", `${named} needs sign-in again`);
  let acquisition: Awaited<ReturnType<VibeKeyringFacade["acquire"]>>;
  try {
    acquisition = await facade.acquire({ accountId: selected.accountId, ownerScopeRef: ownerScope,
      targetProviderId: "mistral", transportProviderId: "mistral-vibe", requestId: options.requestId ?? "vibe-headless" });
  } catch (error) { return fail(keyringReason(error), `${named} could not be acquired from the keyring`); }
  const token = acquisition.material?.accessToken;
  try {
    if (acquisition.material?.accountId !== selected.accountId) fail("key-source-missing", `${named} was not the account delivered`);
    const record: VibeKeySourceRecord = { kind: "keyring", accountId: selected.accountId,
      ...(selected.accountLabel ? { accountLabel: selected.accountLabel } : {}) };
    return { apiKey: validKey(typeof token === "string" ? token : ""), record };
  } catch (error) {
    const known = error instanceof VibeKeySourceError;
    throw new VibeKeySourceError(known ? error.reason : "key-source-malformed",
      scrubSecret(known ? error.message : `${named} delivered an unusable credential`, token?.trim() || token));
  } finally {
    try { await facade.release(acquisition as never); } catch { /* neutral release is best effort */ }
  }
}

/** One lane's key: an explicit source wins exclusively; omitted keeps launch env, then the workstation `.env`. */
export async function resolveVibeKey(source: unknown, options: ResolveVibeKeyOptions): Promise<ResolvedVibeKey> {
  if (source !== undefined) {
    const valid = validateVibeKeySource(source);
    if (valid.kind === "keyring") return resolveVibeKeyFromKeyring(valid.account, options);
    return { apiKey: resolveVibeKeyFromFile(valid.path), record: { kind: "file", path: valid.path } };
  }
  const present = options.launchEnv[VIBE_KEY_VAR]?.trim();
  if (present) return { apiKey: validKey(present), record: { kind: "env" } };
  const path = options.configEnv[VIBE_ENV_FILE_ENV];
  if (!path?.trim()) return fail("key-source-missing", `${VIBE_KEY_VAR} is missing and no key source is configured`);
  return { apiKey: resolveVibeKeyFromFile(path), record: { kind: "env-file", path } };
}

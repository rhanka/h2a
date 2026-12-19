/** Generic per-lane account source (#1140): one enrolled keyring account per lane, fail-closed, every provider. */
import { homedir, hostname } from "node:os";
import { join } from "node:path";

/** Explicit per-lane account selector (keyring-only); `account` is an enrolled account id or unique label. */
export type LaneAccountSource = { kind: "keyring"; account: string };
/** Secret-free provenance of the credential a lane received. */
export type LaneAccountSourceRecord =
  | { kind: "keyring"; providerId: string; accountId: string; accountLabel?: string }
  | { kind: "native-default"; providerId: string }
  | { kind: "env"; providerId: string } | { kind: "env-file"; providerId: string; path: string };
export type LaneAccountSourceFailureReason = "account-source-invalid" | "account-source-gateway-conflict"
  | "account-source-tmux-unsupported" | "account-source-respawn-unsupported" | "account-source-relaunch-unsupported"
  | "account-source-adapter-unverified" | "account-source-locked" | "account-source-unreadable"
  | "account-source-missing" | "account-source-ambiguous" | "account-source-removed"
  | "account-source-scope-mismatch" | "account-source-expired" | "account-source-malformed"
  | "account-source-runtime-in-worktree" | "account-source-cleanup-failed";
/** What a lane may receive: never a refresh token (consumer non-renewal custody). */
export interface LaneCredentialMaterial {
  accessToken: string; accountId: string; accountLabel?: string; expiresAt?: string; metadata?: Record<string, unknown>;
}
export interface ResolvedLaneAccount { material: LaneCredentialMaterial; record: LaneAccountSourceRecord }
/** Narrow structural seam over the llm-mesh administrative facade (listAccounts/acquire/release). */
export interface LaneKeyringFacade {
  listAccounts(input: { ownerScope: string }): Promise<readonly
    { accountId: string; accountLabel?: string | null | undefined; providerId: string; status: string }[]>;
  acquire(input: { accountId: string; ownerScopeRef: string; targetProviderId: string; transportProviderId: string;
    requestId: string }): Promise<{ material: { accessToken: string; accountId?: string | null; accountLabel?: string | null;
      expiresAt?: string | null; metadata?: Record<string, unknown> } }>;
  release(acquisition: never): Promise<void>;
}
export interface ProviderAccountSpec { transportProviderId: string; targetProviderId: string; liveVerified: boolean; probeGate: string }

/** Every h2a run profile; none is live-verified until an owner-approved probe attestation flips it. */
export const PROVIDER_ACCOUNT_SPECS: Readonly<Record<"vibe" | "claude" | "codex" | "muse" | "agy", ProviderAccountSpec>> = Object.freeze({
  vibe: { transportProviderId: "mistral-vibe", targetProviderId: "mistral", liveVerified: false, probeGate: "P-VIBE" },
  claude: { transportProviderId: "claude-code", targetProviderId: "anthropic", liveVerified: false, probeGate: "P-NOREFRESH" },
  codex: { transportProviderId: "codex", targetProviderId: "openai", liveVerified: false, probeGate: "P-NOREFRESH+CODEX_TRUST_DIALOG_PROBE" },
  muse: { transportProviderId: "muse", targetProviderId: "muse", liveVerified: false, probeGate: "P-MUSE" },
  agy: { transportProviderId: "cloud-code", targetProviderId: "gemini", liveVerified: false, probeGate: "P-AGY" },
});

/** Typed refusal. Messages are static: they name the selector, never a credential value. */
export class LaneAccountSourceError extends Error {
  constructor(readonly reason: LaneAccountSourceFailureReason, message: string) { super(message); this.name = "LaneAccountSourceError"; }
}

function fail(reason: LaneAccountSourceFailureReason, message: string): never { throw new LaneAccountSourceError(reason, message); }

export function validateLaneAccountSource(value: unknown): LaneAccountSource {
  const proto = value !== null && typeof value === "object" ? Object.getPrototypeOf(value) : undefined;
  if (proto === Object.prototype || proto === null) {
    const v = value as Record<string, unknown>;
    if (v.kind === "keyring" && Object.keys(v).sort().join(",") === "account,kind" && typeof v.account === "string"
      && v.account.trim() && v.account.length <= 128 && !/[\x00-\x1f\x7f]/.test(v.account)) return { kind: "keyring", account: v.account };
  }
  return fail("account-source-invalid", 'accountSource must be { kind: "keyring", account } with a non-empty account of at most 128 characters');
}

/** A credential value is non-empty and free of control characters (NUL/CR/LF would corrupt env or argv handoff). */
export function validCredentialValue(value: unknown): string {
  if (typeof value === "string" && value.trim() && !/[\x00-\x1f\x7f]/.test(value)) return value;
  return fail("account-source-malformed", "the keyring delivered an unusable credential");
}

/** Owner scope and keyring dir come strictly from the effective config env, never process.env. */
export function laneKeyringConfig(configEnv: Readonly<NodeJS.ProcessEnv>): { ownerScope: string; keyringDir: string } {
  return { ownerScope: configEnv.H2A_LLM_MESH_OWNER_SCOPE?.trim() || `cli:${hostname()}`,
    keyringDir: configEnv.SENTROPIC_LLM_MESH_KEYRING_DIR?.trim() || join(configEnv.HOME?.trim() || homedir(), ".sentropic", "llm-mesh-keyring") };
}

// Native AccountTransportAcquireError codes of the llm-mesh facade (0.38.18), reached via ./llm-mesh-accounts.js.
const ACQUIRE_REASONS: Record<string, LaneAccountSourceFailureReason> = { no_account: "account-source-missing",
  "account-removed": "account-source-removed", "scope-mismatch": "account-source-scope-mismatch",
  "access-unavailable": "account-source-expired", no_active_account: "account-source-expired" };

function keyringReason(error: unknown): LaneAccountSourceFailureReason {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === "string" && Object.hasOwn(ACQUIRE_REASONS, code)) return ACQUIRE_REASONS[code]!;
  if (typeof message === "string" && message.includes("lock acquisition timed out")) return "account-source-unreadable";
  return "account-source-locked";
}

export interface ResolveLaneAccountOptions { configEnv: Readonly<NodeJS.ProcessEnv>; laneId: string; facade?: LaneKeyringFacade }

/** Read exactly one enrolled account for the profile's provider, then release its reservation without an outcome. */
export async function resolveLaneAccountFromKeyring(profile: string, source: LaneAccountSource, options: ResolveLaneAccountOptions): Promise<ResolvedLaneAccount> {
  const { account } = validateLaneAccountSource(source);
  if (!Object.hasOwn(PROVIDER_ACCOUNT_SPECS, profile)) fail("account-source-invalid", "accountSource is not supported for this profile");
  const spec = PROVIDER_ACCOUNT_SPECS[profile as keyof typeof PROVIDER_ACCOUNT_SPECS];
  const { ownerScope, keyringDir } = laneKeyringConfig(options.configEnv);
  const named = `${spec.transportProviderId} keyring account "${account}"`;
  const facade = options.facade ?? await import("./llm-mesh-accounts.js")
    .then(m => m.createCliLlmMeshFacade({ keyringDir, ownerScope }) as LaneKeyringFacade)
    .catch(() => fail("account-source-locked", `${named}: keyring is unavailable`));
  let accounts: Awaited<ReturnType<LaneKeyringFacade["listAccounts"]>>;
  try { accounts = await facade.listAccounts({ ownerScope }); }
  catch (error) { return fail(keyringReason(error), `${named} could not be read from the keyring`); }
  const matches = accounts.filter(e => e.providerId === spec.transportProviderId && (e.accountId === account || e.accountLabel === account));
  if (matches.length === 0) fail("account-source-missing", `${named} is not enrolled`);
  if (matches.length > 1) fail("account-source-ambiguous", `${named} matches several enrolled accounts`);
  const selected = matches[0]!;
  if (["reauth_required", "expired", "revoked", "disabled"].includes(selected.status)) fail("account-source-expired", `${named} needs sign-in again`);
  let acquisition: Awaited<ReturnType<LaneKeyringFacade["acquire"]>>;
  try {
    acquisition = await facade.acquire({ accountId: selected.accountId, ownerScopeRef: ownerScope, targetProviderId: spec.targetProviderId,
      transportProviderId: spec.transportProviderId, requestId: `lane:${profile}:${options.laneId}` });
  } catch (error) { return fail(keyringReason(error), `${named} could not be acquired from the keyring`); }
  try {
    const m = acquisition.material;
    if (m?.accountId !== selected.accountId) fail("account-source-missing", `${named} was not the account delivered`);
    const material: LaneCredentialMaterial = { accessToken: validCredentialValue(m.accessToken), accountId: selected.accountId,
      ...(m.accountLabel ? { accountLabel: m.accountLabel } : {}), ...(m.expiresAt ? { expiresAt: m.expiresAt } : {}),
      ...(m.metadata ? { metadata: m.metadata } : {}) };
    return { material, record: { kind: "keyring", providerId: spec.transportProviderId, accountId: selected.accountId,
      ...(selected.accountLabel ? { accountLabel: selected.accountLabel } : {}) } };
  } finally {
    await facade.release(acquisition as never).catch(() => { /* neutral release is best effort */ });
  }
}

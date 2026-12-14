/** Five-profile trust preflight (#913 increment 5, design r2 §3/§5): the owner policy, the grant ledger and the AGY native precheck, composed OUTSIDE `onboarding-core.ts`, so no profile runs on a withdrawn grant or a kill switch. */
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { canonicalizeWorkspacePath, checkAgyTrustPrecheckSync, isUnsupportedTrustRoot, OnboardingLaunchError, type OnboardingFailureCode, type TrustOwnerAlert } from "./onboarding-core.js";
import { evaluateTrustPolicy, loadTrustPolicy, TRUST_POLICY_PROFILES, type TrustPolicyProfile } from "./trust-policy.js";
import { readTrustLedgerSync, trustGrantState, type TrustGrantRecord, type TrustLedgerDeps } from "./trust-ledger.js";
import { readTrustOwnerAlerts } from "./trust-alerts.js";

export interface ProfileTrustPreflight {
  readonly profile: TrustPolicyProfile; readonly realCwd: string; readonly coverage: "native" | "grant" | "ledger-exact"; readonly needsSettingsOverride: boolean;
  readonly settingsOverrideJson?: string; readonly grantId?: string; readonly alerts: readonly TrustOwnerAlert[];
}
export interface TrustPreflightOptions {
  readonly profile: string; readonly cwd: string; readonly ledger?: TrustLedgerDeps; readonly env?: Readonly<Record<string, string | undefined>>;
  readonly actor?: { readonly instance?: string; readonly conductorName?: string; readonly workspaceReal?: string };
  /** Human launches REPORT an untrusted folder, and an unreadable policy keeps their consent flow, instead of refusing; `strictPolicy` holds a headless path closed anyway. */
  readonly softNativeRefusals?: boolean; readonly strictPolicy?: boolean;
}
const WITHDRAWN = ["revoked", "expired", "stale"] as const;
const STATE_CODES: Record<(typeof WITHDRAWN)[number], OnboardingFailureCode> = { revoked: "cli-trust-revoked", expired: "cli-trust-expired", stale: "cli-trust-stale" };

const refuse = (code: OnboardingFailureCode, message: string): never => { throw new OnboardingLaunchError({ code, phase: "onboarding", message, retrySafe: true }); };

/** Re-identify the live directory, reusing only the record's own git fields: a recreated inode reads `stale`. */
function liveIdentity(record: TrustGrantRecord, path: string) {
  try { const dir = lstatSync(path, { bigint: true }), dot = lstatSync(join(path, ".git"), { bigint: true }); return { ...record.dirIdentity, dev: dir.dev.toString(), ino: dir.ino.toString(), dotGitIno: dot.ino.toString(), birthtimeNs: dir.birthtimeNs > 0n ? dir.birthtimeNs.toString() : undefined }; } catch { return undefined; }
}

/** The ledger is append-only: the newest live grant supersedes older withdrawn history for its folder,
 * but a revoke recorded AFTER that grant still wins. A broken ledger throws instead of reading as empty. */
function scanGrants(profile: string, realCwd: string, deps: TrustLedgerDeps) {
  const now = (deps.now ?? Date.now)();
  const matching = readTrustLedgerSync(deps).grants.filter((grant) => grant.profile === profile && grant.path === realCwd);
  const states = matching.map((grant) => trustGrantState(grant, liveIdentity(grant, realCwd), now));
  const latest = matching.filter((_grant, index) => states[index] === "active").at(-1), revokedAt = matching.flatMap((grant, index) => (states[index] === "revoked" ? [grant.revokedAtMs ?? 0] : []));
  return { active: latest !== undefined && !revokedAt.some((at) => at > latest.createdAtMs) ? latest : undefined, withdrawn: WITHDRAWN.find((state) => states.includes(state)) };
}

/** `conductorFolderTrustSync("agy")` accepts the exact ledger grant a conductor was granted. */
export const hasActiveProfileGrantSync = (profile: string, realCwd: string, deps: TrustLedgerDeps): boolean => scanGrants(profile, realCwd, deps).active !== undefined;

/** A folder that no longer resolves (a registry row outliving its directory) has no grant identity, so only AGY holds closed on it — as its own precheck always did. */
const resolvableCwd = (cwd: string, profile: TrustPolicyProfile): string => { try { return canonicalizeWorkspacePath(cwd); } catch (error) { if (profile === "agy") throw error; return resolve(cwd); } };

/** The exact-folder override AGY runs with, and nothing else — interactive and headless alike. */
export const trustPreflightArgs = (preflight: ProfileTrustPreflight | undefined): string[] => preflight?.settingsOverrideJson === undefined ? [] : ["--settings", preflight.settingsOverrideJson];

export function checkProfileTrustPreflightSync(options: TrustPreflightOptions): ProfileTrustPreflight | undefined {
  if (!(TRUST_POLICY_PROFILES as readonly string[]).includes(options.profile)) return undefined;
  const profile = options.profile as TrustPolicyProfile;
  const env = options.env ?? process.env, actor = options.actor ?? {}, realCwd = resolvableCwd(options.cwd, profile);
  // `$HOME` and `/` hold the operator's own config, so they are never a lane-writable root: the AGY precheck still refuses them with `cli-trust-unsupported-cwd`, and a human launch reports instead.
  const loaded = loadTrustPolicy({ env, ...(isUnsupportedTrustRoot(realCwd, env) ? {} : { targetReal: realCwd }), ...(actor.workspaceReal === undefined ? {} : { workspaceReal: actor.workspaceReal }) });
  // An unreadable policy (an unmapped root, a foreign operator directory, a config file shadowed by a lane root) is a host fault, not an owner decision: only a readable policy, and a path that asked to stay strict, can refuse.
  const soft = loaded.source === "fail-closed" && options.strictPolicy !== true;
  const verdict = soft ? undefined : evaluateTrustPolicy(loaded.policy, { profile, targetReal: realCwd, ...actor });
  if (verdict && !verdict.allowed) refuse(verdict.code, `trust policy refuses ${profile} at ${realCwd}: ${verdict.reason}`);
  const { active, withdrawn } = scanGrants(profile, realCwd, { env, ...options.ledger });
  // A grant a denied conductor wrote authorizes nothing, however live it is.
  const grantor = !soft && active?.grantor.kind === "conductor" ? evaluateTrustPolicy(loaded.policy, { profile, targetReal: realCwd, instance: active.grantor.actor, ...(active.grantor.conductorName === undefined ? {} : { conductorName: active.grantor.conductorName }) }) : undefined;
  if (grantor && !grantor.allowed) refuse(grantor.code, `the trust grant for ${profile} at ${realCwd} was issued by a denied conductor: ${grantor.reason}`);
  const refuseWithdrawn = () => { if (withdrawn) refuse(STATE_CODES[withdrawn], `the trust grant for ${profile} at ${realCwd} is ${withdrawn}`); };
  if (profile !== "agy") {
    if (!active) refuseWithdrawn();
    return { profile, realCwd, coverage: active ? "grant" : "native", needsSettingsOverride: false, ...(active ? { grantId: active.grantId } : {}), alerts: soft && loaded.alert ? [loaded.alert] : [] };
  }
  try {
    const native = checkAgyTrustPrecheckSync({ cwd: realCwd, env });
    return { profile, realCwd, coverage: "native", needsSettingsOverride: native.needsSettingsOverride, ...(native.settingsOverrideJson === undefined ? {} : { settingsOverrideJson: native.settingsOverrideJson }), alerts: soft && loaded.alert ? [...native.alerts, loaded.alert] : native.alerts };
  } catch (error) {
    // A sticky refusal, an unsupported root and an unreadable config are never rescued by a grant.
    if (!(error instanceof OnboardingLaunchError) || !["cli-workspace-not-trusted", "cli-trust-unsupported-cwd"].includes(error.code)) throw error;
    if (active && error.code === "cli-workspace-not-trusted") {
      return { profile, realCwd, coverage: "ledger-exact", needsSettingsOverride: true, settingsOverrideJson: JSON.stringify({ trustedWorkspaces: [realCwd] }), grantId: active.grantId, alerts: [] };
    }
    refuseWithdrawn();
    if (!options.softNativeRefusals) throw error;
    return { profile, realCwd, coverage: "native", needsSettingsOverride: false, alerts: readTrustOwnerAlerts(env) };
  }
}

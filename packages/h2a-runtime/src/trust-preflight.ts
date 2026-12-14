/** Five-profile trust preflight (#913 increment 5, design r2 §3/§5): policy, grant ledger and the AGY
 * native precheck, composed OUTSIDE `onboarding-core.ts`, so no profile runs on a withdrawn grant or a kill switch. */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeWorkspacePath, checkAgyTrustPrecheckSync, OnboardingLaunchError, type OnboardingFailureCode, type TrustOwnerAlert } from "./onboarding-core.js";
import { evaluateTrustPolicy, loadTrustPolicy, TRUST_POLICY_PROFILES, type TrustPolicyProfile } from "./trust-policy.js";
import { readTrustLedgerSync, trustGrantState, type TrustGrantRecord, type TrustLedgerDeps } from "./trust-ledger.js";
import { readTrustOwnerAlerts } from "./trust-alerts.js";

export interface ProfileTrustPreflight {
  readonly profile: TrustPolicyProfile; readonly realCwd: string;
  readonly coverage: "native" | "grant" | "ledger-exact"; readonly needsSettingsOverride: boolean;
  readonly settingsOverrideJson?: string; readonly grantId?: string;
  readonly alerts: readonly TrustOwnerAlert[];
}
export interface TrustPreflightOptions {
  readonly profile: string; readonly cwd: string; readonly ledger?: TrustLedgerDeps;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly actor?: { readonly instance?: string; readonly conductorName?: string; readonly workspaceReal?: string };
  /** Human launches REPORT an untrusted folder (host consent flow) instead of refusing. */
  readonly softNativeRefusals?: boolean;
}
const WITHDRAWN = ["revoked", "expired", "stale"] as const;
const STATE_CODES: Record<(typeof WITHDRAWN)[number], OnboardingFailureCode> = { revoked: "cli-trust-revoked", expired: "cli-trust-expired", stale: "cli-trust-stale" };

const refuse = (code: OnboardingFailureCode, message: string): never => {
  throw new OnboardingLaunchError({ code, phase: "onboarding", message, retrySafe: true });
};

/** Re-identify the live directory, reusing only the record's own git fields: a recreated inode reads `stale`. */
function liveIdentity(record: TrustGrantRecord, path: string) {
  try {
    const dir = lstatSync(path, { bigint: true }), dot = lstatSync(join(path, ".git"), { bigint: true });
    return { ...record.dirIdentity, dev: dir.dev.toString(), ino: dir.ino.toString(), dotGitIno: dot.ino.toString(), birthtimeNs: dir.birthtimeNs > 0n ? dir.birthtimeNs.toString() : undefined };
  } catch { return undefined; }
}

/** Worst state wins: a withdrawn grant is never hidden behind a live one, and a broken ledger throws. */
function scanGrants(profile: string, realCwd: string, deps: TrustLedgerDeps) {
  const now = (deps.now ?? Date.now)();
  const matching = readTrustLedgerSync(deps).grants.filter((grant) => grant.profile === profile && grant.path === realCwd);
  const states = matching.map((grant) => trustGrantState(grant, liveIdentity(grant, realCwd), now));
  return { active: matching.find((_grant, index) => states[index] === "active"), withdrawn: WITHDRAWN.find((state) => states.includes(state)) };
}

/** `conductorFolderTrustSync("agy")` accepts the exact ledger grant a conductor was granted. */
export const hasActiveProfileGrantSync = (profile: string, realCwd: string, deps: TrustLedgerDeps): boolean =>
  scanGrants(profile, realCwd, deps).active !== undefined;

/** The exact-folder override AGY runs with, and nothing else — interactive and headless alike. */
export const trustPreflightArgs = (preflight: ProfileTrustPreflight | undefined): string[] =>
  preflight?.settingsOverrideJson === undefined ? [] : ["--settings", preflight.settingsOverrideJson];

export function checkProfileTrustPreflightSync(options: TrustPreflightOptions): ProfileTrustPreflight | undefined {
  if (!(TRUST_POLICY_PROFILES as readonly string[]).includes(options.profile)) return undefined;
  const profile = options.profile as TrustPolicyProfile;
  const env = options.env ?? process.env, actor = options.actor ?? {}, realCwd = canonicalizeWorkspacePath(options.cwd);
  const loaded = loadTrustPolicy({ env, targetReal: realCwd, ...(actor.workspaceReal === undefined ? {} : { workspaceReal: actor.workspaceReal }) });
  const verdict = evaluateTrustPolicy(loaded.policy, { profile, targetReal: realCwd, ...actor });
  if (!verdict.allowed) refuse(verdict.code, `trust policy refuses ${profile} at ${realCwd}: ${verdict.reason}`);
  const { active, withdrawn } = scanGrants(profile, realCwd, { env, ...options.ledger });
  const refuseWithdrawn = () => { if (withdrawn) refuse(STATE_CODES[withdrawn], `the trust grant for ${profile} at ${realCwd} is ${withdrawn}`); };
  if (profile !== "agy") {
    refuseWithdrawn();
    return { profile, realCwd, coverage: active ? "grant" : "native", needsSettingsOverride: false, ...(active ? { grantId: active.grantId } : {}), alerts: [] };
  }
  try {
    const native = checkAgyTrustPrecheckSync({ cwd: realCwd, env });
    return { profile, realCwd, coverage: "native", needsSettingsOverride: native.needsSettingsOverride, ...(native.settingsOverrideJson === undefined ? {} : { settingsOverrideJson: native.settingsOverrideJson }), alerts: native.alerts };
  } catch (error) {
    // A sticky refusal, an unsupported root and an unreadable config are never rescued by a grant.
    if (!(error instanceof OnboardingLaunchError) || !["cli-workspace-not-trusted", "cli-trust-unsupported-cwd"].includes(error.code)) throw error;
    refuseWithdrawn();
    if (active && error.code === "cli-workspace-not-trusted") {
      return { profile, realCwd, coverage: "ledger-exact", needsSettingsOverride: true, settingsOverrideJson: JSON.stringify({ trustedWorkspaces: [realCwd] }), grantId: active.grantId, alerts: [] };
    }
    if (!options.softNativeRefusals) throw error;
    return { profile, realCwd, coverage: "native", needsSettingsOverride: false, alerts: readTrustOwnerAlerts(env) };
  }
}

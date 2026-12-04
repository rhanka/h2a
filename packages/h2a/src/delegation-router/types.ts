/**
 * Delegation router (lot 1): local routing decision by model class and live
 * capacity. Pure types — no I/O, no MCP, no network.
 *
 * The owner policy lives in a versioned JSON file
 * (`packages/h2a/delegation-router/h-cond-*.json`), never in code. Rules
 * name model CLASSES bound to AIs (Track 01M8MCF9FXMJWA8JVWTDETQKQE); the
 * selector resolves them to exact launch targets from the live snapshot.
 * Pinning one model stays possible per request, never by default.
 */

/** Task kinds. A dossier review is a separate request from its dossier. */
export const DELEGATION_KINDS = [
  "design",
  "dossier",
  "spec_review",
  "dossier_review",
  "code_review",
  "build"
] as const;
export type DelegationKind = (typeof DELEGATION_KINDS)[number];

/** Launch profiles (same surface as `h2a_run`). */
export const DELEGATION_PROFILES = ["claude", "codex", "agy", "muse"] as const;
export type DelegationProfile = (typeof DELEGATION_PROFILES)[number];

/** Requested effort, or semantic `max` (resolved to the profile-native max). */
export const DELEGATION_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type DelegationEffort = (typeof DELEGATION_EFFORTS)[number];

/** Routing request. `mode: "plan"` is the default and starts zero processes. */
export interface DelegationRequest {
  readonly requestId: string;
  readonly kind: DelegationKind;
  readonly project: string;
  readonly workspace?: string;
  /** Effective author model id (or alias) — required for reviews. */
  readonly authorModel?: string;
  readonly artifact?: string;
  readonly revision?: string;
  readonly effort?: DelegationEffort;
  /** Pin narrows the route to one target; it can never grant a model. */
  readonly onlyModel?: string;
  readonly brief?: string;
  readonly mode?: "plan" | "dispatch";
}

/** One expiring quota override: the seat is exhausted while `now < until`. */
export interface DelegationQuotaEntry {
  /** Target key, full model id, profile name or alias. */
  readonly seat: string;
  readonly until: string;
  readonly note?: string;
}

/** One timestamped, bounded auth/capacity incident. */
export interface DelegationIncident {
  readonly id: string;
  readonly realm: string;
  /** Profiles blocked while the incident is active (e.g. `["agy"]`). */
  readonly profiles: readonly DelegationProfile[];
  /** Normalized cause (e.g. `agy_auth_required`). */
  readonly cause: string;
  readonly observedAt: string;
  /** Recovery clears the incident; expiry bounds it. */
  readonly clearedAt?: string;
  readonly expiresAt?: string;
}

/** Positive seat evidence for one target (fresh, bindable login). */
export interface DelegationSeat {
  readonly target: string;
  readonly accountRef: string;
  /** Null when the project admits unmetered seats. */
  readonly remainingTokens: number | null;
  readonly observedAt: string;
}

/**
 * Timestamped, bounded live snapshot. `asOf` plus `snapshotId` make every
 * decision reproducible; lot 1 reads quota overrides and incidents only.
 */
export interface DelegationSnapshot {
  readonly asOf: string;
  readonly snapshotId: string;
  readonly quota?: readonly DelegationQuotaEntry[];
  readonly incidents?: readonly DelegationIncident[];
  readonly seats?: readonly DelegationSeat[];
  /** Targets with no fresh evidence (stale health stays unknown). */
  readonly unverified?: readonly string[];
  /** At most one review claim per (project, artifact, revision). */
  readonly reviewClaimed?: boolean;
  /** Station admission passthrough (lot 3 adapters; honoured as-is). */
  readonly hostGate?: "host_pressure" | "lane_cap" | "capacity_unknown";
}

/** One versioned policy target: an exact, launchable model. */
export interface DelegationTarget {
  readonly label: string;
  readonly model: string | null;
  readonly profile: DelegationProfile;
  readonly maxEffort: DelegationEffort;
  readonly classes: readonly string[];
  readonly aliases: readonly string[];
  readonly source: string;
}

export interface DelegationTargetOrderEdge {
  readonly target: string;
  readonly after?: string;
  readonly on?: readonly string[];
}

export interface DelegationClassOrderEdge {
  readonly class: string;
  readonly afterClass?: string;
  readonly on?: readonly string[];
}

export type DelegationOrderEdge = DelegationTargetOrderEdge | DelegationClassOrderEdge;

/** One class member: a target key, or a (model, effort) pair with attestation. */
export interface DelegationClassMemberObject {
  readonly model: string;
  readonly effort: DelegationEffort;
  readonly attested: boolean;
  readonly note?: string;
}

export type DelegationClassMember = string | DelegationClassMemberObject;

export interface DelegationClassDefinition {
  readonly description: string;
  readonly members: readonly DelegationClassMember[];
}

export interface DelegationRetired {
  readonly model: string;
  readonly reason: string;
  readonly since: string;
}

export interface DelegationRule {
  readonly role: string;
  /** Legacy target-based allow (deprecated): absent when allowClasses is set. */
  readonly allow?: readonly string[];
  /** Legacy target-based deny (deprecated): absent when allowClasses is set. */
  readonly deny?: readonly string[];
  /** Class-based allow (default): no frozen target when set. */
  readonly allowClasses?: readonly string[];
  /** Class-based deny (default): no frozen target when set. */
  readonly denyClasses?: readonly string[];
  readonly order: readonly DelegationOrderEdge[];
  readonly review?: boolean;
  readonly effort?: DelegationEffort;
  readonly sources: readonly string[];
  readonly note?: string;
}

export interface DelegationPolicy {
  readonly version: 1;
  readonly policyRevision: string;
  readonly previousRevision?: {
    readonly id: string;
    readonly source: string;
    readonly assignments?: Readonly<Record<string, string>>;
  };
  readonly activity: string;
  readonly conductor: string;
  readonly project: string;
  readonly review: { readonly count: number; readonly distinctEffectiveModel: boolean; readonly source: string };
  readonly snapshotMaxAgeH: number;
  readonly classes: Readonly<Record<string, DelegationClassDefinition>>;
  readonly retired?: readonly DelegationRetired[];
  readonly targets: Readonly<Record<string, DelegationTarget>>;
  readonly roles: Readonly<Record<string, readonly string[]>>;
  readonly taskRules: Readonly<Record<string, string>>;
  readonly rules: Readonly<Record<string, DelegationRule>>;
  /** Optional conductor workspace root: a request workspace must stay inside. */
  readonly workspaceRoot?: string;
}

/** Why one considered target was not selected. */
export interface DelegationExclusion {
  readonly target: string;
  readonly cause: string;
  readonly evidence?: string;
  readonly resetsAt?: string;
  readonly observations?: readonly string[];
  readonly source?: string;
}

export interface DelegationSelected {
  readonly target: string;
  readonly label: string;
  readonly model: string;
  readonly profile: DelegationProfile;
  readonly accountRef: string;
  readonly requestedEffort: DelegationEffort;
  readonly launchEffort: DelegationEffort;
  readonly remainingTokens: number | null;
}

/** Exact `h2a_run` launch rendering. Prompt travels on stdin. */
export interface DelegationLaunch {
  readonly tool: "h2a_run";
  readonly arguments: {
    readonly profile: DelegationProfile;
    readonly name: string;
    readonly workspace: string;
    readonly model: string;
    readonly effort: DelegationEffort;
    readonly gateway: "off";
    readonly background: true;
    readonly headless: boolean;
    readonly h2aSidecar?: false;
    readonly prompt: string;
  };
  /** Canonical local form (`h2a run <profile> … --prompt-stdin`). */
  readonly argv: string;
}

export type DelegationStatus = "ready" | "deferred" | "refused";

/** One receipt per outcome. `selected`/`launch` are null unless ready. */
export interface DelegationReceipt {
  readonly requestId: string;
  readonly decisionId: string;
  readonly status: DelegationStatus;
  readonly project: string;
  readonly kind: DelegationKind;
  readonly policyRevision: string;
  readonly asOf: string;
  readonly snapshotId: string;
  readonly rule: string;
  readonly sources: readonly string[];
  readonly selected: DelegationSelected | null;
  readonly launch: DelegationLaunch | null;
  readonly reason: string;
  readonly cause?: string;
  readonly excluded: readonly DelegationExclusion[];
  readonly retryAt?: string;
  readonly retryEvent?: string;
}

/** Fail-closed error: invalid policy, snapshot or transport input. */
export class DelegationRouterError extends Error {
  readonly code: "policy_invalid" | "snapshot_invalid" | "bad_input";
  constructor(code: DelegationRouterError["code"], message: string) {
    super(message);
    this.name = "DelegationRouterError";
    this.code = code;
  }
}

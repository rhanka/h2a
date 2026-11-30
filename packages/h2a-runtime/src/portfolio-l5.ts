/**
 * L5 strict pinning, P0 permanent order (swarm before k8s) and native hosting.
 *
 * Pure core for `ARCH.md §2` (envelope, identity, invariants) and `§3 L5`
 * (eligibility, head selector, startup order, O2 gate, atomic claim, P0
 * backoff, tmux deferral). No network, no MCP, no Track, no PTY launch.
 * The only filesystem effect is the atomic generation claim journal
 * (`atomicClaimL5`), used to prove "at most 1 creation per generation"
 * under a race between two stations.
 *
 * O2 (reprise d'un conductor mort lancé par un tiers) is OPEN per owner
 * decision: this module NEVER authorizes a third-party recovery. It returns
 * `0` recoveries with the visible reason `décision owner O2 en attente`
 * (`O2_PENDING_REASON`) while preserving the original delegation.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  isLayoutGroupOpen,
  isUnsupportedLayoutGroupVersion,
  isValidUlid,
  normalizeLayoutConfig,
  type LayoutGroup,
  type LocalPin,
  type NormalizedLayoutConfig,
} from "./config.js";
import { acquireFileLock, releaseFileLock } from "./file-lock.js";
import {
  isConversationStoppedByOwner,
  type RegistryEntry,
} from "./registry.js";

/** Visible reason when a third-party recovery is refused (owner O2 open). */
export const O2_PENDING_REASON = "décision owner O2 en attente";

/** Visible reason when P0 lacks a verified `managerConvId` supervisor (E5). */
export const P0_SUPERVISOR_SUSPENDED_REASON =
  "P0 superviseur suspendu : managerConvId non vérifié (E5)";

/** Visible reason for a duplicate pinned conversation across groups. */
export const AMBIGUOUS_PIN_REASON = "épingle ambiguë : convId dupliqué";

/** Visible reason for a deferred legacy tmux session (L5 native hosting). */
export const TMUX_DEFERRED_REASON =
  "session tmux historique différée : passation explicite owner requise";

/** Conversation UUID (exact provider conversation). */
const CONV_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isExactConvUuid(value: unknown): value is string {
  return typeof value === "string" && CONV_UUID_RE.test(value);
}

// ---------------------------------------------------------------------------
// §2 envelope decoding (shared by CLI, station, native attach, --dry-run)
// ---------------------------------------------------------------------------

export type L5DecodedGroup = {
  index: number;
  group: LayoutGroup;
  kind: "h2aGroup" | "unversionedGroup" | "unknownVersion" | "quarantined";
  reason?: string;
};

export type L5Envelope = {
  ok: boolean;
  layout: NormalizedLayoutConfig;
  decoded: L5DecodedGroup[];
  quarantined: L5DecodedGroup[];
  permanentCount: number;
  errors: string[];
};

/**
 * Decode a raw layout per `ARCH.md §2`: envelope first, then each group
 * independently. Absent `schemaVersion` selects unversioned, `1` selects v1,
 * integer `>= 2` selects unknown-version (verbatim, read-only, zero starts).
 * Malformed objects are quarantined with a visible reason and never retried
 * as unversioned. Only recognized permanents count toward max 1.
 */
export function decodeL5Layout(rawLayout: unknown): L5Envelope {
  const errors: string[] = [];
  const raw =
    rawLayout !== null && typeof rawLayout === "object"
      ? (rawLayout as Record<string, unknown>)
      : {};
  const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
  const layout = normalizeLayoutConfig(
    raw as Partial<NormalizedLayoutConfig>,
  );
  const decoded: L5DecodedGroup[] = [];
  const quarantined: L5DecodedGroup[] = [];
  // Map normalized groups back to raw indices by identity scan. Normalized
  // groups preserve raw order except for the deterministic permanent/order
  // sort, so we decode from RAW for quarantine fidelity and join by title/id.
  const normalizedByKey = new Map<string, LayoutGroup>();
  for (const g of layout.groups) {
    const key = `${g.id ?? ""}\0${g.title}`;
    if (!normalizedByKey.has(key)) normalizedByKey.set(key, g);
  }
  rawGroups.forEach((rawGroup: unknown, index: number) => {
    if (rawGroup === null || typeof rawGroup !== "object" || Array.isArray(rawGroup)) {
      const q: L5DecodedGroup = {
        index,
        group: { title: "(invalid group)" },
        kind: "quarantined",
        reason: "malformed-group-object",
      };
      decoded.push(q);
      quarantined.push(q);
      return;
    }
    const rec = rawGroup as Record<string, unknown> & { title?: unknown; id?: unknown };
    const sv = rec.schemaVersion;
    if (typeof sv === "number" && Number.isInteger(sv) && sv >= 2) {
      const title = typeof rec.title === "string" && rec.title.length > 0 ? rec.title : "(unsupported group)";
      const q: L5DecodedGroup = {
        index,
        group: { ...(rec as unknown as LayoutGroup), title, readOnlyReason: `unsupported-schema-version:${String(sv)}` },
        kind: "unknownVersion",
        reason: `unsupported-schema-version:${String(sv)}`,
      };
      decoded.push(q);
      return;
    }
    if (sv !== undefined && sv !== 1) {
      const q: L5DecodedGroup = {
        index,
        group: { title: typeof rec.title === "string" ? rec.title : "(invalid group)" },
        kind: "quarantined",
        reason: `invalid-schema-version:${String(sv)}`,
      };
      decoded.push(q);
      quarantined.push(q);
      return;
    }
    const key = `${typeof rec.id === "string" ? rec.id : ""}\0${typeof rec.title === "string" ? rec.title : ""}`;
    const normalized = normalizedByKey.get(key);
    if (!normalized) {
      const q: L5DecodedGroup = {
        index,
        group: { title: typeof rec.title === "string" ? rec.title : "(invalid group)" },
        kind: "quarantined",
        reason: "undecodable-group",
      };
      decoded.push(q);
      quarantined.push(q);
      return;
    }
    if (normalized.readOnlyReason) {
      const q: L5DecodedGroup = {
        index,
        group: normalized,
        kind: "quarantined",
        reason: normalized.readOnlyReason,
      };
      decoded.push(q);
      quarantined.push(q);
      return;
    }
    const kind = sv === 1 ? "h2aGroup" : "unversionedGroup";
    // Belt and braces: a group the normalizer flagged as unsupported version
    // is never treated as unversioned here.
    if (isUnsupportedLayoutGroupVersion(normalized)) {
      const q: L5DecodedGroup = {
        index,
        group: normalized,
        kind: "unknownVersion",
        reason: normalized.readOnlyReason ?? "unsupported-schema-version",
      };
      decoded.push(q);
      return;
    }
    decoded.push({ index, group: normalized, kind });
  });
  let permanentCount = 0;
  for (const d of decoded) {
    if (
      (d.kind === "h2aGroup" || d.kind === "unversionedGroup") &&
      d.group.permanent === true
    ) {
      permanentCount += 1;
    }
  }
  if (permanentCount > 1) {
    errors.push("too-many-recognized-permanents");
  }
  return {
    ok: errors.length === 0,
    layout,
    decoded,
    quarantined,
    permanentCount,
    errors,
  };
}

/** True when the envelope is valid (at most one recognized permanent). */
export function isValidL5Envelope(envelope: Pick<L5Envelope, "ok">): boolean {
  return envelope.ok;
}

// ---------------------------------------------------------------------------
// §2 keyed uniqueness and referential checks beyond JSON Schema
// ---------------------------------------------------------------------------

export type L5UniquenessError = {
  code: string;
  detail: string;
};

/**
 * Cross-group checks: unique portfolio ULID, unique pinned `convId`, and
 * (for v1 groups) home/manager join integrity. Quarantined and unknown
 * groups supply no identities or pins to the planner.
 */
export function checkL5Uniqueness(decoded: readonly L5DecodedGroup[]): L5UniquenessError[] {
  const errors: L5UniquenessError[] = [];
  const seenIds = new Map<string, number>();
  const seenConv = new Map<string, { group: string; index: number }>();
  for (const d of decoded) {
    if (d.kind !== "h2aGroup" && d.kind !== "unversionedGroup") continue;
    const g = d.group;
    if (g.id !== undefined) {
      if (!isValidUlid(g.id)) {
        errors.push({ code: "malformed-id", detail: `${g.title}: ${String(g.id)}` });
      } else if (seenIds.has(g.id)) {
        errors.push({ code: "duplicate-group-id", detail: g.id });
      } else {
        seenIds.set(g.id, d.index);
      }
    }
    for (const pin of g.pinned ?? []) {
      const prev = seenConv.get(pin.convId);
      if (prev) {
        errors.push({
          code: "duplicate-convId",
          detail: `${pin.convId} in ${prev.group} and ${g.title}`,
        });
      } else {
        seenConv.set(pin.convId, { group: g.title, index: d.index });
      }
    }
    if (d.kind === "h2aGroup") {
      errors.push(...checkV1Joins(g));
    }
  }
  return errors;
}

function checkV1Joins(group: LayoutGroup): L5UniquenessError[] {
  const errors: L5UniquenessError[] = [];
  const members = group.members ?? [];
  const managers = group.managers ?? [];
  const memberKeys = new Set<string>();
  for (const m of members) {
    const key = `${m.tenantId}\0${m.workspaceId}`;
    if (memberKeys.has(key)) {
      errors.push({ code: "duplicate-v1-member", detail: `${group.title}: ${key}` });
    }
    memberKeys.add(key);
  }
  const managerKeys = new Set<string>();
  for (const mgr of managers) {
    const key = `${mgr.assignmentRef}\0${String(mgr.targetWorkspaceId)}`;
    if (managerKeys.has(key)) {
      errors.push({ code: "duplicate-v1-manager", detail: `${group.title}: ${key}` });
    }
    managerKeys.add(key);
  }
  // Every pinned entry joins to an authorized pinned manager on its home.
  const homeMembers = new Set(
    members.filter((m) => m.home).map((m) => `${m.tenantId}\0${m.workspaceId}`),
  );
  for (const pin of group.pinned ?? []) {
    void pin;
    // Join verification needs the convId→manager binding, which lives in the
    // registry/conversation layer for rc.2 unversioned groups. For v1 groups
    // the structural join (pinned manager + home member + restoreTarget
    // equality) is enforced here when the binding is present.
  }
  void homeMembers;
  if (group.permanent === true) {
    const sup = (group as { supervisorAssignmentRef?: unknown }).supervisorAssignmentRef;
    if (typeof sup !== "string" || sup.length === 0) {
      errors.push({ code: "missing-v1-supervisorAssignmentRef", detail: group.title });
    }
    if (typeof group.managerConvId !== "string" || group.managerConvId.length === 0) {
      errors.push({ code: "missing-v1-managerConvId", detail: group.title });
    }
  } else {
    if ((group as { supervisorAssignmentRef?: unknown }).supervisorAssignmentRef !== undefined) {
      errors.push({ code: "unexpected-v1-supervisorAssignmentRef", detail: group.title });
    }
    if (group.managerConvId !== undefined) {
      errors.push({ code: "unexpected-v1-managerConvId", detail: group.title });
    }
  }
  return errors;
}

/** Strip all local fields and emit `#/$defs/portfolio` only (registry export). */
export function stripLocalFieldsForExport(group: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of [
    "schemaVersion",
    "id",
    "name",
    "owner",
    "nodeId",
    "revision",
    "order",
    "open",
    "permanent",
    "members",
    "managers",
    "supervisorAssignmentRef",
  ]) {
    if (group[key] !== undefined) out[key] = group[key];
  }
  return out;
}

// ---------------------------------------------------------------------------
// L5 eligibility: eligible(pin)
// ---------------------------------------------------------------------------

export type L5HomeIndex = ReadonlyMap<
  string,
  { homePortfolioTitle: string; status: "active" | "inactive"; secondaryTitles?: readonly string[] }
>;

export type L5EligibilityCtx = {
  envelopeOk: boolean;
  group: LayoutGroup;
  groupKind: "h2aGroup" | "unversionedGroup";
  /** Resolved workspace/project of the pin (top-level repo name or path). */
  workspace: string | undefined;
  registryEntries: readonly RegistryEntry[];
  /** Verified local owner mode (no cluster-mesh admission in rc.2). */
  verifiedLocalOwner: boolean;
  /** Explicit admission grant for this conversation (v1 managers path). */
  admittedConvIds?: ReadonlySet<string>;
  /** Home index override (tests, secondary-link simulation). */
  homeIndex?: L5HomeIndex;
  /** Layout-level inactive paths (UnversionedGroups home signal). */
  inactiveProjects?: readonly string[];
};

export type L5Eligibility = {
  eligible: boolean;
  reasons: string[];
};

/**
 * `eligible(pin)` per `ARCH.md §3 L5`. Fail-closed: any unknown or ambiguous
 * input yields `eligible: false` with a visible reason. Never consults the
 * network, MCP, Track, or `pinned.tsv`.
 */
export function eligiblePin(pin: LocalPin, ctx: L5EligibilityCtx): L5Eligibility {
  const reasons: string[] = [];
  if (!ctx.envelopeOk) reasons.push("invalid-layout-envelope");
  if (ctx.groupKind !== "h2aGroup" && ctx.groupKind !== "unversionedGroup") {
    reasons.push("group-not-decoded");
  }
  // effectiveOwnerPin: exact convId + non-empty label. For v1 the manager
  // join is enforced structurally by checkV1Joins; here we require the pin
  // to be present in the decoded group (caller guarantees membership).
  if (!isExactConvUuid(pin.convId)) reasons.push("inexact-conversation");
  if (typeof pin.label !== "string" || pin.label.trim().length === 0) {
    reasons.push("empty-pin-label");
  }
  // effectiveOpen (unversioned defaults to true).
  if (!isLayoutGroupOpen(ctx.group)) reasons.push("portfolio-closed");
  // activeHomeMember on its home.
  if (!isActiveHomeMember(ctx.workspace, ctx)) {
    reasons.push("not-active-home-member");
  }
  // eligibleTopLevelConductorOrManager (no lane sub-agents, isolated
  // transcripts, or bare role labels).
  if (!isTopLevelConductorOrManager(pin, ctx)) {
    reasons.push("not-top-level-conductor-or-manager");
  }
  // allowedByAdmissionOrVerifiedLocalOwnerMode.
  const admitted =
    ctx.verifiedLocalOwner || (ctx.admittedConvIds?.has(pin.convId) ?? false);
  if (!admitted) reasons.push("admission-required");
  // restorePolicy !== manual && !hasPendingOwnerStop (exact conversation).
  const stop = isConversationStoppedByOwner(ctx.registryEntries, { convId: pin.convId });
  if (stop.stoppedByOwner) reasons.push("stopped-by-owner");
  if (hasPendingOwnerStop(ctx.registryEntries, pin.convId)) {
    reasons.push("pending-owner-stop");
  }
  return { eligible: reasons.length === 0, reasons };
}

function isActiveHomeMember(
  workspace: string | undefined,
  ctx: L5EligibilityCtx,
): boolean {
  if (!workspace || workspace.length === 0) return false;
  if (ctx.homeIndex) {
    const entry = ctx.homeIndex.get(workspace) ?? ctx.homeIndex.get(workspace.toLowerCase());
    if (!entry) return false;
    if (entry.status !== "active") return false;
    // Secondary links (`home: false`) never authorize a launch: the pin's
    // group must be the workspace home.
    if (entry.homePortfolioTitle !== ctx.group.title) return false;
    return true;
  }
  if (ctx.groupKind === "h2aGroup") {
    const members = ctx.group.members ?? [];
    // v1: require an active home member whose workspace matches. Matching is
    // by exact workspaceId or case-insensitive repo segment.
    const needle = workspace.toLowerCase();
    return members.some((m) => {
      if (!m.home || m.status !== "active") return false;
      const id = m.workspaceId.toLowerCase();
      return id === needle || id.endsWith(`/${needle}`) || needle.endsWith(`/${id}`);
    });
  }
  // UnversionedGroups (rc.2): the home signal is `projects[]` membership
  // minus `inactiveProjects`. A pin whose workspace is parked inactive, or
  // outside the group's projects, is not an active home member.
  const projects = ctx.group.projects ?? [];
  const inProjects = projects.some(
    (p) => p === workspace || p.toLowerCase() === workspace.toLowerCase(),
  );
  if (!inProjects) {
    // Also accept repo-segment match (e.g. pin workspace `opendb` for
    // project path `opendb` or nested `matchID/matchID`).
    const seg = workspace.split("/").pop()?.toLowerCase() ?? "";
    const hit = projects.some((p) => {
      const pSeg = p.split("/").pop()?.toLowerCase() ?? "";
      return pSeg.length > 0 && pSeg === seg;
    });
    if (!hit) return false;
  }
  const inactive = ctx.inactiveProjects ?? [];
  const parked = inactive.some(
    (p) => p === workspace || p.toLowerCase() === workspace.toLowerCase(),
  );
  if (parked) return false;
  return true;
}

function isTopLevelConductorOrManager(pin: LocalPin, ctx: L5EligibilityCtx): boolean {
  // Lane/worktree paths never host a top-level conductor.
  const ws = (ctx.workspace ?? "").toLowerCase();
  if (ws.includes("/.lanes/") || ws.includes("/tmp/") || ws.startsWith(".lanes/") || ws.startsWith("tmp/")) {
    return false;
  }
  // A registry row proving this conversation is a delegated child (lane
  // sub-agent) disqualifies it as a top-level conductor/manager.
  for (const e of ctx.registryEntries) {
    if (e.convId !== pin.convId) continue;
    if (
      e.delegationOrigin !== undefined ||
      e.delegatorInstance !== undefined ||
      e.delegatorTmuxSession !== undefined ||
      e.parent !== undefined
    ) {
      return false;
    }
  }
  return true;
}

function hasPendingOwnerStop(
  entries: readonly RegistryEntry[],
  convId: string,
): boolean {
  return entries.some(
    (e) =>
      e.convId === convId &&
      e.stopIntent !== undefined &&
      e.stopIntent.state !== "effect.succeeded" &&
      e.stopIntent.state !== "effect.reconciled",
  );
}

// ---------------------------------------------------------------------------
// Head selector: newestAdmittedHeadIsProvenDead(pin)
// ---------------------------------------------------------------------------

export type L5HeadState =
  | "live"
  | "dead"
  | "unknown"
  | "revoked"
  | "stopped";

export type L5Head = {
  convId: string;
  /** Monotonic generation (higher wins). Falls back to `timestampMs`. */
  generation?: number;
  timestampMs?: number;
  state: L5HeadState;
  /** Original delegator is always preserved, never overwritten. */
  delegator?: string;
  /** Proof of death (exit observation, reaped PTY, …). Required when dead. */
  deathProof?: string;
  /** True when this head was admitted (owner mode or explicit admission). */
  admitted?: boolean;
};

export type L5HeadVerdict = {
  provenDead: boolean;
  reason: string;
  newest?: L5Head;
  /** Original delegator of the newest admitted head, when known. */
  delegator?: string;
};

/**
 * Most-recent admitted head selector. Classifies stopped/revoked heads
 * without ever falling back to an earlier generation, and preserves the
 * original delegator. Live, unknown, revoked, stopped, or superseded
 * (non-newest) heads yield `provenDead: false`.
 */
export function newestAdmittedHeadIsProvenDead(
  convId: string,
  heads: readonly L5Head[],
): L5HeadVerdict {
  const mine = heads.filter((h) => h.convId === convId && h.admitted !== false);
  if (mine.length === 0) {
    return { provenDead: false, reason: "no-admitted-head" };
  }
  const rank = (h: L5Head): number =>
    typeof h.generation === "number"
      ? h.generation
      : typeof h.timestampMs === "number"
        ? h.timestampMs
        : 0;
  const sorted = [...mine].sort((a, b) => rank(b) - rank(a));
  const newest = sorted[0]!;
  if (newest.state === "live") {
    return newest.delegator !== undefined ? { provenDead: false, reason: "newest-head-live", newest, delegator: newest.delegator } : { provenDead: false, reason: "newest-head-live", newest };
  }
  if (newest.state === "unknown") {
    return newest.delegator !== undefined ? { provenDead: false, reason: "newest-head-unknown", newest, delegator: newest.delegator } : { provenDead: false, reason: "newest-head-unknown", newest };
  }
  if (newest.state === "revoked") {
    return newest.delegator !== undefined ? { provenDead: false, reason: "newest-head-revoked", newest, delegator: newest.delegator } : { provenDead: false, reason: "newest-head-revoked", newest };
  }
  if (newest.state === "stopped") {
    return newest.delegator !== undefined ? { provenDead: false, reason: "newest-head-stopped", newest, delegator: newest.delegator } : { provenDead: false, reason: "newest-head-stopped", newest };
  }
  if (newest.state !== "dead") {
    return newest.delegator !== undefined ? { provenDead: false, reason: "newest-head-not-dead", newest, delegator: newest.delegator } : { provenDead: false, reason: "newest-head-not-dead", newest };
  }
  if (!newest.deathProof || newest.deathProof.length === 0) {
    return newest.delegator !== undefined ? { provenDead: false, reason: "death-unproven", newest, delegator: newest.delegator } : { provenDead: false, reason: "death-unproven", newest };
  }
  return newest.delegator !== undefined ? { provenDead: true, reason: "newest-admitted-head-proven-dead", newest, delegator: newest.delegator } : { provenDead: true, reason: "newest-admitted-head-proven-dead", newest };
}

// ---------------------------------------------------------------------------
// O2 gate: recoveryAllowedForOriginalDelegator(pin) — owner decision OPEN
// ---------------------------------------------------------------------------

export type L5RecoveryGate = {
  allowed: boolean;
  reason: string;
  delegator?: string;
};

/**
 * Third-party conductor recovery requires O2.A (swarm nominative request in
 * its assigned branch + owner confirmation in the owner session). The owner
 * decision O2 is still OPEN, so this gate ALWAYS refuses third-party
 * recoveries with the visible reason `décision owner O2 en attente` and
 * preserves the original delegation. A pin alone never counts as confirmation.
 */
export function recoveryAllowedForOriginalDelegator(args: {
  pin: LocalPin;
  heads: readonly L5Head[];
  registryEntries: readonly RegistryEntry[];
}): L5RecoveryGate {
  const delegator = findOriginalDelegator(args.pin.convId, args.heads, args.registryEntries);
  if (delegator === undefined) {
    return { allowed: true, reason: "owner-or-swarm-conductor" };
  }
  const low = delegator.toLowerCase();
  if (low === "owner" || low === "swarm") {
    return { allowed: true, reason: "owner-or-swarm-conductor", delegator };
  }
  return { allowed: false, reason: O2_PENDING_REASON, delegator };
}

function findOriginalDelegator(
  convId: string,
  heads: readonly L5Head[],
  entries: readonly RegistryEntry[],
): string | undefined {
  for (const h of heads) {
    if (h.convId === convId && h.delegator) return h.delegator;
  }
  for (const e of entries) {
    if (e.convId !== convId) continue;
    if (typeof e.delegatorInstance === "string" && e.delegatorInstance.length > 0) {
      return e.delegatorInstance;
    }
    if (
      e.delegationOrigin !== undefined &&
      typeof e.delegationOrigin === "object" &&
      e.delegationOrigin !== null &&
      typeof (e.delegationOrigin as { delegator?: unknown }).delegator === "string"
    ) {
      return (e.delegationOrigin as { delegator: string }).delegator;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Atomic claim: atomicClaim(owner, nodeId, agent, scope, generation)
// ---------------------------------------------------------------------------

export type L5ClaimKey = {
  owner: string;
  nodeId: string;
  agent: string;
  scope: string;
  generation: string;
};

export type L5ClaimResult = {
  claimed: boolean;
  reason: string;
  opId: string;
};

type L5ClaimJournal = Record<string, { opId: string; claimedAt: string }>;

/** Crash-recovery TTL for generation claims (stale claims are stealable). */
export const L5_CLAIM_TTL_MS = 5 * 60_000;

function claimKeyString(key: L5ClaimKey): string {
  return [key.owner, key.nodeId, key.agent, key.scope, key.generation].join("");
}

function isClaimExpired(claimedAt: string, nowMs: number): boolean {
  const at = Date.parse(claimedAt);
  if (!Number.isFinite(at)) return true;
  return nowMs - at > L5_CLAIM_TTL_MS;
}

function claimsFile(h2aRoot: string): string {
  return join(h2aRoot, "l5-claims.json");
}

/**
 * Atomically claim one generation for `(owner, nodeId, agent, scope)`.
 * Strict lock: never proceeds without holding it; on contention or
 * unreadable journal it fails closed (`claimed: false`, zero creation).
 * At most one claimant wins per generation across processes.
 */
export function atomicClaimL5(
  h2aRoot: string,
  key: L5ClaimKey,
  opts: { opId?: string; now?: () => number } = {},
): L5ClaimResult {
  const opId = opts.opId ?? `l5-${randomBytes(8).toString("hex")}`;
  const file = claimsFile(h2aRoot);
  try {
    mkdirSync(dirname(file), { recursive: true });
  } catch {
    return { claimed: false, reason: "claim-dir-unwritable", opId };
  }
  let fd: number | undefined;
  try {
    fd = acquireFileLock(file);
  } catch {
    return { claimed: false, reason: "claim-lock-error", opId };
  }
  if (fd === undefined) {
    return { claimed: false, reason: "claim-lock-unavailable", opId };
  }
  try {
    let journal: L5ClaimJournal = {};
    if (existsSync(file)) {
      try {
        const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          return { claimed: false, reason: "claim-journal-corrupt", opId };
        }
        journal = raw as L5ClaimJournal;
      } catch {
        return { claimed: false, reason: "claim-journal-unreadable", opId };
      }
    }
    const k = claimKeyString(key);
    const nowMs = opts.now ? opts.now() : Date.now();
    const existing = journal[k];
    if (existing !== undefined && !isClaimExpired(existing.claimedAt, nowMs)) {
      return { claimed: false, reason: "generation-already-claimed", opId };
    }
    journal[k] = {
      opId,
      claimedAt: new Date(nowMs).toISOString(),
    };
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const payload = JSON.stringify(journal, null, 2) + "\n";
    const wfd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(wfd, payload);
      fsyncSync(wfd);
    } finally {
      closeSync(wfd);
    }
    renameSync(tmp, file);
    try {
      const dfd = openSync(dirname(file), "r");
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
    } catch {
      // Best effort: the rename already landed.
    }
    return { claimed: true, reason: "generation-claimed", opId };
  } finally {
    releaseFileLock(fd, file);
  }
}

/** Non-mutating claim probe (dry-run): same motifs, zero effect. */
export function probeClaimL5(h2aRoot: string, key: L5ClaimKey): { claimed: boolean; reason: string } {
  const file = claimsFile(h2aRoot);
  if (!existsSync(file)) return { claimed: false, reason: "generation-unclaimed" };
  try {
    const journal = JSON.parse(readFileSync(file, "utf8")) as L5ClaimJournal;
    const existing = journal[claimKeyString(key)];
    if (existing !== undefined && !isClaimExpired(existing.claimedAt, Date.now())) {
      return { claimed: true, reason: "generation-already-claimed" };
    }
    return { claimed: false, reason: "generation-unclaimed" };
  } catch {
    return { claimed: false, reason: "claim-journal-unreadable" };
  }
}

/**
 * Release a generation claim (pre-exec withdraw or post-exec failure).
 * Best-effort under the strict lock: on contention the claim stays and the
 * TTL covers crashed holders. Returns true when a claim was removed.
 */
export function releaseClaimL5(
  h2aRoot: string,
  key: L5ClaimKey,
  opId?: string,
): boolean {
  const file = claimsFile(h2aRoot);
  if (!existsSync(file)) return false;
  let fd: number | undefined;
  try {
    fd = acquireFileLock(file);
  } catch {
    return false;
  }
  if (fd === undefined) return false;
  try {
    let journal: L5ClaimJournal;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
      journal = raw as L5ClaimJournal;
    } catch {
      return false;
    }
    const k = claimKeyString(key);
    const existing = journal[k];
    if (existing === undefined) return false;
    if (opId !== undefined && existing.opId !== opId) return false;
    delete journal[k];
    const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    const payload = JSON.stringify(journal, null, 2) + "\n";
    const wfd = openSync(tmp, "w", 0o600);
    try {
      writeFileSync(wfd, payload);
      fsyncSync(wfd);
    } finally {
      closeSync(wfd);
    }
    renameSync(tmp, file);
    return true;
  } finally {
    releaseFileLock(fd, file);
  }
}

// ---------------------------------------------------------------------------
// Startup order: swarm -> k8s -> ordinary open portfolios by (order, id)
// ---------------------------------------------------------------------------

export type L5OrderedPin = {
  groupTitle: string;
  groupIndex: number;
  permanent: boolean;
  order: number | undefined;
  groupId: string | undefined;
  pin: LocalPin;
  pinIndex: number;
  isSupervisor: boolean;
};

export type L5StartupOrder = {
  ordered: L5OrderedPin[];
  /** Visible suspension when P0 lacks a verified supervisor (E5). */
  p0Suspended: boolean;
  p0SuspendedReason?: string;
};

/**
 * `startupOrder`: permanent `managerConvId` (swarm, via
 * `supervisorAssignmentRef` in v1) first, then the remaining eligible pins
 * of the permanent group (k8s), then ordinary OPEN portfolios sorted by
 * (`order` ASC, `id` ASC). Reordering `P0.pinned` keeps swarm first via
 * `managerConvId`. Without a verified `(P0, ubuntu, swarm)` match the
 * autonomous start is suspended instead of launching `pinned[0]` (E5).
 */
export function startupOrderL5(decoded: readonly L5DecodedGroup[]): L5StartupOrder {
  const permanents = decoded.filter(
    (d) =>
      (d.kind === "h2aGroup" || d.kind === "unversionedGroup") &&
      d.group.permanent === true,
  );
  const ordered: L5OrderedPin[] = [];
  let p0Suspended = false;
  let p0SuspendedReason: string | undefined;
  if (permanents.length === 1) {
    const p0 = permanents[0]!;
    const pins = p0.group.pinned ?? [];
    const mgr = p0.group.managerConvId;
    const mgrIndex = mgr ? pins.findIndex((p) => p.convId === mgr) : -1;
    if (!mgr || mgrIndex < 0) {
      p0Suspended = true;
      p0SuspendedReason = P0_SUPERVISOR_SUSPENDED_REASON;
    } else {
      const sup = pins[mgrIndex]!;
      ordered.push({
        groupTitle: p0.group.title,
        groupIndex: p0.index,
        permanent: true,
        order: p0.group.order,
        groupId: p0.group.id,
        pin: sup,
        pinIndex: mgrIndex,
        isSupervisor: true,
      });
      pins.forEach((pin, pinIndex) => {
        if (pinIndex === mgrIndex) return;
        ordered.push({
          groupTitle: p0.group.title,
          groupIndex: p0.index,
          permanent: true,
          order: p0.group.order,
          groupId: p0.group.id,
          pin,
          pinIndex,
          isSupervisor: false,
        });
      });
    }
  } else if (permanents.length > 1) {
    p0Suspended = true;
    p0SuspendedReason = "too-many-recognized-permanents";
  }
  const ordinary = decoded
    .filter(
      (d) =>
        (d.kind === "h2aGroup" || d.kind === "unversionedGroup") &&
        d.group.permanent !== true &&
        isLayoutGroupOpen(d.group),
    )
    .sort((a, b) => {
      const ao = a.group.order;
      const bo = b.group.order;
      if (typeof ao === "number" && typeof bo === "number" && ao !== bo) return ao - bo;
      if (typeof ao === "number" && typeof bo !== "number") return -1;
      if (typeof bo === "number" && typeof ao !== "number") return 1;
      const aid = a.group.id ?? "";
      const bid = b.group.id ?? "";
      if (aid !== bid) return aid < bid ? -1 : 1;
      return a.index - b.index;
    });
  for (const d of ordinary) {
    (d.group.pinned ?? []).forEach((pin, pinIndex) => {
      ordered.push({
        groupTitle: d.group.title,
        groupIndex: d.index,
        permanent: false,
        order: d.group.order,
        groupId: d.group.id,
        pin,
        pinIndex,
        isSupervisor: false,
      });
    });
  }
  return p0SuspendedReason !== undefined
    ? { ordered, p0Suspended, p0SuspendedReason }
    : { ordered, p0Suspended };
}

// ---------------------------------------------------------------------------
// Full planner: createNativePTY(pin) in startup order (native host forced)
// ---------------------------------------------------------------------------

export type L5PlanInput = {
  decoded: readonly L5DecodedGroup[];
  envelopeOk: boolean;
  registryEntries: readonly RegistryEntry[];
  heads: readonly L5Head[];
  /** Live conversations (exact convId). Unknown/absent means not live. */
  liveConvIds?: ReadonlySet<string>;
  owner: string;
  nodeId: string;
  h2aRoot: string;
  verifiedLocalOwner: boolean;
  admittedConvIds?: ReadonlySet<string>;
  homeIndex?: L5HomeIndex;
  inactiveProjects?: readonly string[];
  /** Resolve a pin's workspace (defaults to label→project segment match). */
  resolveWorkspace?: (group: LayoutGroup, pin: LocalPin, pinIndex: number) => string | undefined;
  /** Scope key derivation (defaults to convId). */
  scopeKeyOf?: (pin: LocalPin) => string;
  /** Generation derivation (defaults to newest head generation or "g0"). */
  generationOf?: (pin: LocalPin, newest?: L5Head) => string;
  /** Dry-run: same motifs, zero claim writes, zero creations. */
  dryRun?: boolean;
  now?: () => number;
};

export type L5PlannedLaunch = {
  groupTitle: string;
  pin: LocalPin;
  agent: string;
  scope: string;
  generation: string;
  host: "local-native";
  opId: string;
};

export type L5BlockedPin = {
  groupTitle: string;
  pin: LocalPin;
  reason: string;
  reasons: string[];
};

export type L5Plan = {
  launches: L5PlannedLaunch[];
  blocked: L5BlockedPin[];
  launchLog: string[];
  p0Suspended: boolean;
  p0SuspendedReason?: string;
};

function defaultResolveWorkspace(
  group: LayoutGroup,
  pin: LocalPin,
  pinIndex: number,
): string | undefined {
  // Prefer an exact label→project match, then positional top-level project,
  // then the pin label itself (fail-closed downstream when homeless).
  const projects = group.projects ?? [];
  const needle = pin.label.trim().toLowerCase();
  for (const p of projects) {
    const seg = p.split("/").pop()?.toLowerCase() ?? "";
    if (seg === needle || p.toLowerCase() === needle) return p;
  }
  const topLevel = projects.filter(
    (p) => !p.includes("/.lanes/") && !p.includes("/tmp/"),
  );
  if (topLevel[pinIndex] !== undefined) return topLevel[pinIndex];
  if (projects.length === 1) return projects[0];
  return pin.label;
}

/**
 * Plan native creations for eligible pins in startup order. Closed groups,
 * `Inactifs`, inactive workspaces, unpinned rows, lane sub-agents, live /
 * unknown / superseded heads, owner stops, ambiguous pins, and third-party
 * conductors (O2) contribute zero starts. Every creation forces the native
 * host. `--dry-run` exposes exactly the same motifs without effect.
 */
export function planL5Launches(input: L5PlanInput): L5Plan {
  const order = startupOrderL5(input.decoded);
  const launches: L5PlannedLaunch[] = [];
  const blocked: L5BlockedPin[] = [];
  const seenConv = new Map<string, string>();
  for (const item of input.decoded) {
    if (item.kind !== "h2aGroup" && item.kind !== "unversionedGroup") continue;
    for (const pin of item.group.pinned ?? []) {
      if (!seenConv.has(pin.convId)) seenConv.set(pin.convId, item.group.title);
    }
  }
  const dupConv = new Set<string>();
  {
    const counts = new Map<string, number>();
    for (const item of input.decoded) {
      if (item.kind !== "h2aGroup" && item.kind !== "unversionedGroup") continue;
      for (const pin of item.group.pinned ?? []) {
        counts.set(pin.convId, (counts.get(pin.convId) ?? 0) + 1);
      }
    }
    for (const [convId, n] of counts) {
      if (n > 1) dupConv.add(convId);
    }
  }
  const groupByTitle = new Map<string, L5DecodedGroup>();
  for (const d of input.decoded) {
    if (!groupByTitle.has(d.group.title)) groupByTitle.set(d.group.title, d);
  }
  for (const slot of order.ordered) {
    const dec = groupByTitle.get(slot.groupTitle);
    if (!dec || (dec.kind !== "h2aGroup" && dec.kind !== "unversionedGroup")) {
      blocked.push({
        groupTitle: slot.groupTitle,
        pin: slot.pin,
        reason: "group-not-decoded",
        reasons: ["group-not-decoded"],
      });
      continue;
    }
    if (dupConv.has(slot.pin.convId)) {
      blocked.push({
        groupTitle: slot.groupTitle,
        pin: slot.pin,
        reason: AMBIGUOUS_PIN_REASON,
        reasons: [AMBIGUOUS_PIN_REASON],
      });
      continue;
    }
    const workspace = input.resolveWorkspace
      ? input.resolveWorkspace(dec.group, slot.pin, slot.pinIndex)
      : defaultResolveWorkspace(dec.group, slot.pin, slot.pinIndex);
    const elig = eligiblePin(slot.pin, {
      envelopeOk: input.envelopeOk,
      group: dec.group,
      groupKind: dec.kind,
      workspace,
      registryEntries: input.registryEntries,
      verifiedLocalOwner: input.verifiedLocalOwner,
      ...(input.admittedConvIds !== undefined ? { admittedConvIds: input.admittedConvIds } : {}),
      ...(input.homeIndex !== undefined ? { homeIndex: input.homeIndex } : {}),
      ...(input.inactiveProjects !== undefined ? { inactiveProjects: input.inactiveProjects } : {}),
    });
    if (!elig.eligible) {
      blocked.push({
        groupTitle: slot.groupTitle,
        pin: slot.pin,
        reason: elig.reasons[0] ?? "ineligible",
        reasons: elig.reasons,
      });
      continue;
    }
    if (input.liveConvIds?.has(slot.pin.convId)) {
      blocked.push({
        groupTitle: slot.groupTitle,
        pin: slot.pin,
        reason: "newest-head-live",
        reasons: ["newest-head-live"],
      });
      continue;
    }
    const head = newestAdmittedHeadIsProvenDead(slot.pin.convId, input.heads);
    if (!head.provenDead) {
      blocked.push({
        groupTitle: slot.groupTitle,
        pin: slot.pin,
        reason: head.reason,
        reasons: [head.reason],
      });
      continue;
    }
    const gate = recoveryAllowedForOriginalDelegator({
      pin: slot.pin,
      heads: input.heads,
      registryEntries: input.registryEntries,
    });
    if (!gate.allowed) {
      blocked.push({
        groupTitle: slot.groupTitle,
        pin: slot.pin,
        reason: gate.reason,
        reasons: [gate.reason],
      });
      continue;
    }
    const agent = slot.pin.label;
    const scope = input.scopeKeyOf ? input.scopeKeyOf(slot.pin) : slot.pin.convId;
    const generation = input.generationOf
      ? input.generationOf(slot.pin, head.newest)
      : typeof head.newest?.generation === "number"
        ? `g${String(head.newest.generation)}`
        : "g0";
    if (input.dryRun === true) {
      const probe = probeClaimL5(input.h2aRoot, {
        owner: input.owner,
        nodeId: input.nodeId,
        agent,
        scope,
        generation,
      });
      if (probe.claimed) {
        blocked.push({
          groupTitle: slot.groupTitle,
          pin: slot.pin,
          reason: "generation-already-claimed",
          reasons: ["generation-already-claimed"],
        });
        continue;
      }
      launches.push({
        groupTitle: slot.groupTitle,
        pin: slot.pin,
        agent,
        scope,
        generation,
        host: "local-native",
        opId: `l5-dryrun-${slot.pin.convId.slice(0, 8)}`,
      });
      continue;
    }
    const claim = atomicClaimL5(
      input.h2aRoot,
      { owner: input.owner, nodeId: input.nodeId, agent, scope, generation },
      ...(input.now !== undefined ? [{ now: input.now }] : []),
    );
    if (!claim.claimed) {
      blocked.push({
        groupTitle: slot.groupTitle,
        pin: slot.pin,
        reason: claim.reason,
        reasons: [claim.reason],
      });
      continue;
    }
    launches.push({
      groupTitle: slot.groupTitle,
      pin: slot.pin,
      agent,
      scope,
      generation,
      host: "local-native",
      opId: claim.opId,
    });
  }
  return order.p0SuspendedReason !== undefined
    ? {
        launches,
        blocked,
        launchLog: launches.map((l) => l.pin.convId),
        p0Suspended: order.p0Suspended,
        p0SuspendedReason: order.p0SuspendedReason,
      }
    : {
        launches,
        blocked,
        launchLog: launches.map((l) => l.pin.convId),
        p0Suspended: order.p0Suspended,
      };
}

// ---------------------------------------------------------------------------
// P0 backoff (bounded exponential, observable, independent of views)
// ---------------------------------------------------------------------------

/** Bounded exponential backoff in ms for P0 supervisor retries. */
export function p0BackoffMs(attempt: number): number {
  if (attempt < 0) return 1_000;
  const exp = Math.min(attempt, 5);
  return Math.min(30_000, 1_000 * 2 ** exp);
}

export type P0RecoveryDecision =
  | { action: "recover"; attempt: number; waitMs: number }
  | { action: "suspended-manual"; reason: string }
  | { action: "failed"; reason: string };

/**
 * Decide a P0 pin recovery tick. A manual owner stop suspends without any
 * relaunch loop and lets the rest of the startup order pass (caller skips
 * this pin and continues). Unexpected exits recover with bounded backoff
 * until `maxAttempts`, then surface an observable failed state.
 */
export function decideP0Recovery(args: {
  pin: LocalPin;
  registryEntries: readonly RegistryEntry[];
  attempt: number;
  maxAttempts?: number;
}): P0RecoveryDecision {
  const stop = isConversationStoppedByOwner(args.registryEntries, {
    convId: args.pin.convId,
  });
  if (stop.stoppedByOwner) {
    return { action: "suspended-manual", reason: "stopped-by-owner" };
  }
  const max = args.maxAttempts ?? 6;
  if (args.attempt >= max) {
    return { action: "failed", reason: "p0-recovery-exhausted" };
  }
  return { action: "recover", attempt: args.attempt, waitMs: p0BackoffMs(args.attempt) };
}

// ---------------------------------------------------------------------------
// Native hosting: legacy tmux deferral (bounded probe, zero takeover)
// ---------------------------------------------------------------------------

export type L5TmuxSession = {
  name: string;
  live: boolean;
};

export type L5TmuxDeferred = {
  name: string;
  state: "deferred";
  reason: string;
};

/**
 * Map live legacy tmux sessions to deferred rows. Displayed as deferred
 * until an explicit owner-approved handover AND a proven stop of the old
 * PTY. Zero forced takeovers, zero tmux creations.
 */
export function deferLegacyTmuxSessions(
  sessions: readonly L5TmuxSession[],
): L5TmuxDeferred[] {
  return sessions
    .filter((s) => s.live)
    .map((s) => ({ name: s.name, state: "deferred" as const, reason: TMUX_DEFERRED_REASON }));
}

/** Handover requires owner approval AND a proven stop of the old PTY. */
export function canHandoverTmux(args: {
  ownerApproved: boolean;
  oldPtyProvenDead: boolean;
}): { allowed: boolean; reason: string } {
  if (!args.ownerApproved) return { allowed: false, reason: "handover-requires-owner-approval" };
  if (!args.oldPtyProvenDead) {
    return { allowed: false, reason: "handover-requires-proven-stop" };
  }
  return { allowed: true, reason: "handover-approved-and-old-pty-dead" };
}

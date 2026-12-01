/**
 * Pure routing selector (lot 1). `routeDelegation` is a pure function of
 * (request, effective policy, snapshot, clock): same inputs always give the
 * same receipt. It reads the expiring quota override and the timestamped,
 * bounded incident snapshot; it starts nothing and touches no transport.
 */
import { effectiveModel, isRetiredModel, resolveClassTargets, resolveTargetKey } from "./policy.js";
import { normalizeWorkspace, renderLaunch } from "./render.js";
import { DelegationRouterError } from "./types.js";
import type {
  DelegationEffort,
  DelegationKind,
  DelegationPolicy,
  DelegationReceipt,
  DelegationRequest,
  DelegationSnapshot
} from "./types.js";

const EFFORT_RANK: Record<DelegationEffort, number> = {
  low: 0,
  medium: 1,
  high: 2,
  xhigh: 3,
  max: 4
};

/** Native cap rank: agy refuses `xhigh`, Claude maps intent `max` to `xhigh`. */
function capRank(policy: DelegationPolicy, targetKey: string): number {
  return EFFORT_RANK[(policy.targets[targetKey] as { maxEffort: DelegationEffort }).maxEffort];
}

function isIsoDate(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

export interface RouteInputs {
  readonly request: DelegationRequest;
  readonly policy: DelegationPolicy;
  readonly snapshot: DelegationSnapshot;
  readonly now?: Date | string;
}

function refused(
  base: Omit<DelegationReceipt, "status" | "selected" | "launch" | "reason" | "cause" | "excluded">,
  cause: string,
  reason: string,
  excluded: DelegationReceipt["excluded"] = []
): DelegationReceipt {
  return { ...base, status: "refused", selected: null, launch: null, reason, cause, excluded };
}

function deferred(
  base: Omit<DelegationReceipt, "status" | "selected" | "launch" | "reason" | "excluded">,
  reason: string,
  excluded: DelegationReceipt["excluded"],
  retry?: { retryAt?: string; retryEvent?: string },
  cause?: string
): DelegationReceipt {
  return {
    ...base,
    status: "deferred",
    selected: null,
    launch: null,
    reason,
    ...(cause === undefined ? {} : { cause }),
    excluded,
    ...(retry?.retryAt === undefined ? {} : { retryAt: retry.retryAt }),
    ...(retry?.retryEvent === undefined ? {} : { retryEvent: retry.retryEvent })
  };
}

/** Active while observed and neither cleared nor expired. */
function incidentActive(
  incident: NonNullable<DelegationSnapshot["incidents"]>[number],
  nowMs: number
): boolean {
  const observed = Date.parse(incident.observedAt);
  if (!Number.isFinite(observed) || observed > nowMs) return false;
  if (incident.clearedAt !== undefined) {
    const cleared = Date.parse(incident.clearedAt);
    if (Number.isFinite(cleared) && cleared <= nowMs) return false;
  }
  if (incident.expiresAt !== undefined) {
    const expires = Date.parse(incident.expiresAt);
    if (Number.isFinite(expires) && expires <= nowMs) return false;
  }
  return true;
}

function seatMatches(needle: string, keys: readonly string[]): boolean {
  const n = needle.toLowerCase();
  return keys.some((k) => k.toLowerCase() === n);
}

/**
 * Route one request. Throws `DelegationRouterError(policy_invalid)` for a
 * contradictory policy or an unreadable snapshot; every request-driven
 * outcome (ready, deferred, refused) is a receipt, never a throw.
 */
export function routeDelegation(inputs: RouteInputs): DelegationReceipt {
  const { request, policy, snapshot } = inputs;
  const now = inputs.now === undefined ? new Date() : new Date(inputs.now);
  if (!Number.isFinite(now.getTime())) {
    throw new DelegationRouterError("snapshot_invalid", "Delegation clock is not a date.");
  }
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  if (!isIsoDate(snapshot.asOf) || typeof snapshot.snapshotId !== "string" || snapshot.snapshotId.length === 0) {
    throw new DelegationRouterError("snapshot_invalid", "Delegation snapshot needs asOf and snapshotId.");
  }
  for (const q of snapshot.quota ?? []) {
    if (typeof q.seat !== "string" || q.seat.length === 0 || !isIsoDate(q.until)) {
      throw new DelegationRouterError("snapshot_invalid", `Malformed quota entry: ${JSON.stringify(q)}.`);
    }
  }
  for (const i of snapshot.incidents ?? []) {
    if (typeof i.id !== "string" || typeof i.realm !== "string" || !Array.isArray(i.profiles) || typeof i.cause !== "string" || !isIsoDate(i.observedAt)) {
      throw new DelegationRouterError("snapshot_invalid", `Malformed incident entry: ${JSON.stringify(i)}.`);
    }
    if (i.clearedAt !== undefined && !isIsoDate(i.clearedAt)) {
      throw new DelegationRouterError("snapshot_invalid", `Malformed incident clearedAt: ${i.id}.`);
    }
    if (i.expiresAt !== undefined && !isIsoDate(i.expiresAt)) {
      throw new DelegationRouterError("snapshot_invalid", `Malformed incident expiresAt: ${i.id}.`);
    }
  }

  const ruleName = (policy.taskRules as Record<string, string>)[request.kind];
  const base = {
    requestId: request.requestId,
    decisionId: `${request.requestId}-1`,
    project: policy.project,
    kind: request.kind,
    policyRevision: policy.policyRevision,
    asOf: snapshot.asOf,
    snapshotId: snapshot.snapshotId,
    rule: ruleName ?? "unknown",
    sources: [] as string[]
  };

  if (typeof request.requestId !== "string" || request.requestId.length === 0) {
    return refused({ ...base, requestId: "missing" }, "invalid_request", "A stable requestId is required.", []);
  }
  if (ruleName === undefined || policy.rules[ruleName] === undefined) {
    return refused(base, "invalid_kind", `Unknown kind ${JSON.stringify(request.kind)}.`, []);
  }
  const rule = policy.rules[ruleName] as NonNullable<DelegationPolicy["rules"][string]>;
  const withSources = { ...base, sources: [...rule.sources] };

  if (request.project !== policy.project) {
    return refused(withSources, "project_mismatch", `Request project ${JSON.stringify(request.project)} is not ${policy.project}.`, []);
  }
  if (request.mode !== undefined && request.mode !== "plan" && request.mode !== "dispatch") {
    return refused(withSources, "invalid_request", `Unknown mode ${JSON.stringify(request.mode)}.`, []);
  }
  if (request.mode === "dispatch") {
    return refused(
      withSources,
      "dispatch_unavailable",
      "Automatic execution arrives with the shared claim (lot 3); lot 1 plans only.",
      []
    );
  }
  if (request.workspace === undefined) {
    return refused(
      withSources,
      "invalid_request",
      "A plan needs an absolute workspace to render the exact launch.",
      []
    );
  }
  {
    const workspace = normalizeWorkspace(request.workspace);
    if (workspace === null) {
      return refused(withSources, "invalid_request", "Workspace must be an absolute path.", []);
    }
    if (
      policy.workspaceRoot !== undefined &&
      workspace !== policy.workspaceRoot &&
      !workspace.startsWith(`${policy.workspaceRoot}/`)
    ) {
      return refused(
        withSources,
        "workspace_outside_root",
        `Workspace must resolve inside ${policy.workspaceRoot}.`,
        []
      );
    }
  }

  const snapshotAgeH = (nowMs - Date.parse(snapshot.asOf)) / 3_600_000;
  if (snapshotAgeH > policy.snapshotMaxAgeH) {
    return deferred(
      withSources,
      `Snapshot is ${snapshotAgeH.toFixed(1)}h old (bound ${policy.snapshotMaxAgeH}h): refresh evidence before planning.`,
      [],
      { retryEvent: "evidence_refresh" },
      "snapshot_stale"
    );
  }

  const isClassRule = (rule as { allowClasses?: unknown }).allowClasses !== undefined;
  const roleMembers = policy.roles[rule.role] as readonly string[];

  // Class-based allow set: resolve every allowed class to exact targets,
  // minus denied classes, intersected with the role. Retired models never
  // route, even when a class still names them.
  let allowedSet: Set<string> | undefined;
  let deniedSet: Set<string> | undefined;
  const classTargets = new Map<string, string[]>();
  const orderedSet = new Set<string>();
  if (isClassRule) {
    const allowClasses = (rule as { allowClasses: readonly string[] }).allowClasses;
    const denyClasses = (rule as { denyClasses: readonly string[] }).denyClasses;
    allowedSet = new Set<string>();
    for (const c of allowClasses) {
      for (const k of resolveClassTargets(policy, c)) allowedSet.add(k);
    }
    deniedSet = new Set<string>();
    for (const c of denyClasses) {
      for (const k of resolveClassTargets(policy, c)) deniedSet.add(k);
    }
    for (const k of [...allowedSet]) {
      if (deniedSet.has(k)) allowedSet.delete(k);
    }
    for (const k of [...allowedSet]) {
      const target = policy.targets[k] as { model: string | null } | undefined;
      if (target === undefined || isRetiredModel(policy, target.model)) allowedSet.delete(k);
    }
    for (const edge of rule.order) {
      if (!("class" in edge)) continue;
      const cls = (edge as { class: string }).class;
      const expanded = resolveClassTargets(policy, cls).filter(
        (k) => allowedSet !== undefined && allowedSet.has(k)
      );
      classTargets.set(cls, expanded);
      for (const k of expanded) orderedSet.add(k);
    }
  }

  // A pin narrows the route; it can never grant a model.
  let pinKey: string | undefined;
  if (request.onlyModel !== undefined) {
    pinKey = resolveTargetKey(policy, request.onlyModel);
    if (pinKey === undefined) {
      return refused(withSources, "invalid_pin", `Unknown model pin ${JSON.stringify(request.onlyModel)}.`, []);
    }
    if (isClassRule) {
      if (!roleMembers.includes(pinKey) || !(allowedSet as Set<string>).has(pinKey)) {
        return refused(
          withSources,
          "policy_denied",
          `${(policy.targets[pinKey] as { label: string }).label} is not permitted for ${request.kind} (${policy.policyRevision}).`,
          [{ target: pinKey, cause: "policy_denied", source: rule.sources[0] }]
        );
      }
      const pinned = policy.targets[pinKey] as { model: string | null };
      if (isRetiredModel(policy, pinned.model)) {
        return refused(
          withSources,
          "policy_denied",
          `${pinned.model} is retired and cannot be routed (${policy.policyRevision}).`,
          [{ target: pinKey, cause: "policy_denied", source: rule.sources[0] }]
        );
      }
    } else {
      if (!roleMembers.includes(pinKey) || !rule.allow!.includes(pinKey) || rule.deny!.includes(pinKey)) {
        return refused(
          withSources,
          "policy_denied",
          `${(policy.targets[pinKey] as { label: string }).label} is not permitted for ${request.kind} (${policy.policyRevision}).`,
          [{ target: pinKey, cause: "policy_denied", source: rule.sources[0] }]
        );
      }
    }
  }

  const allowed = (key: string): boolean => {
    if (!(policy.roles[rule.role] as readonly string[]).includes(key)) return false;
    if (isClassRule) return (allowedSet as Set<string>).has(key);
    return rule.allow!.includes(key) && !rule.deny!.includes(key);
  };

  // Effective author for the independent-review check (aliases count as the author).
  let authorIdentity: string | undefined;
  if (rule.review === true) {
    if (request.authorModel === undefined) {
      return deferred(
        withSources,
        "A review needs its effective author: pass authorModel (or an attested identity).",
        [],
        { retryEvent: "author_verified" },
        "author_unverified"
      );
    }
    authorIdentity = effectiveModel(policy, request.authorModel);
    if (authorIdentity === undefined) {
      return deferred(
        withSources,
        `Author ${JSON.stringify(request.authorModel)} is not a known launch target: it cannot be told apart from the reviewer.`,
        [],
        { retryEvent: "author_verified" },
        "author_unverified"
      );
    }
  }

  if (rule.review === true && snapshot.reviewClaimed === true) {
    return deferred(
      withSources,
      "This review slot is already claimed: one review per artifact revision.",
      [],
      { retryEvent: "slot_released" },
      "review_claimed"
    );
  }
  if (snapshot.hostGate !== undefined) {
    const gateRetry = snapshot.hostGate === "host_pressure" ? "slot_released" : "slot_released";
    return deferred(
      withSources,
      snapshot.hostGate === "capacity_unknown"
        ? "Station capacity is unknown: reconcile lanes before planning."
        : `Station cannot admit a lane (${snapshot.hostGate}): changing model cannot free capacity.`,
      [],
      { retryEvent: gateRetry },
      snapshot.hostGate
    );
  }

  const reasons = new Map<string, string>();
  const observations = new Map<string, string[]>();
  const evidence = new Map<string, string>();
  const resets = new Map<string, string>();

  const providerCause = (key: string): string | undefined => {
    const target = policy.targets[key] as { model: string | null; profile: string; aliases: readonly string[] };
    if (target.model === null) return "model_unattested";
    const seatKeys = [key, target.model, target.profile, ...target.aliases];
    for (const q of snapshot.quota ?? []) {
      if (seatMatches(q.seat, seatKeys) && Date.parse(q.until) > nowMs) {
        evidence.set(key, q.note !== undefined && q.note.length > 0 ? q.note : `seat ${q.seat}`);
        resets.set(key, q.until);
        return "quota_exhausted";
      }
    }
    for (const incident of snapshot.incidents ?? []) {
      if (
        incidentActive(incident, nowMs) &&
        (incident.profiles as readonly string[]).includes(target.profile)
      ) {
        evidence.set(key, incident.id);
        return incident.cause;
      }
    }
    if ((snapshot.unverified ?? []).some((u) => seatMatches(u, seatKeys))) return "availability_unknown";
    const seatKeysForSeat: string[] = [key, ...target.aliases];
    if (target.model !== null) seatKeysForSeat.push(target.model);
    const seat = (snapshot.seats ?? []).find((s) => seatMatches(s.target, seatKeysForSeat));
    if (seat === undefined) return "availability_unknown";
    return undefined;
  };

  const requested: DelegationEffort =
    rule.effort ?? request.effort ?? (request.kind === "build" ? "xhigh" : "max");

  const tryTarget = (key: string): DelegationReceipt | undefined => {
    if (pinKey !== undefined && key !== pinKey) {
      reasons.set(key, "pin_mismatch");
      return undefined;
    }
    const target = policy.targets[key] as { model: string; profile: string };
    if (
      rule.review === true &&
      policy.review.distinctEffectiveModel === true &&
      authorIdentity !== undefined &&
      target.model.toLowerCase() === authorIdentity
    ) {
      reasons.set(key, "same_author");
      return undefined;
    }
    const cause = providerCause(key);
    if (cause !== undefined) {
      reasons.set(key, cause);
      return undefined;
    }
    if (requested !== "max" && EFFORT_RANK[requested] > capRank(policy, key)) {
      reasons.set(key, "effort_unsupported");
      return undefined;
    }
    const launchEffort: DelegationEffort =
      requested === "max" ? (policy.targets[key] as { maxEffort: DelegationEffort }).maxEffort : requested;
    return readyReceipt(
      withSources,
      request,
      policy,
      snapshot,
      ruleName,
      key,
      requested,
      launchEffort,
      reasons,
      observations,
      evidence,
      resets
    );
  };

  if (isClassRule) {
    // Allowed in principle but outside this automatic sequence: pre-mark each
    // unordered target with its own cause as an observation (never a grant).
    for (const key of allowedSet as Set<string>) {
      if (orderedSet.has(key) || !allowed(key)) continue;
      const own = providerCause(key);
      if (own !== undefined) observations.set(key, [own]);
      reasons.set(key, "outside_fallback_order");
    }
    for (const edge of rule.order) {
      if (!("class" in edge)) continue;
      const cls = (edge as { class: string }).class;
      const afterClass = (edge as { afterClass?: string }).afterClass;
      const on = (edge as { on?: readonly string[] }).on ?? [];
      const members = classTargets.get(cls) ?? [];
      if (afterClass !== undefined) {
        const afterMembers = classTargets.get(afterClass) ?? [];
        if (afterMembers.length > 0) {
          let gated = true;
          for (const prev of afterMembers) {
            const r = reasons.get(prev);
            if (r === undefined || !on.includes(r)) {
              gated = false;
              break;
            }
          }
          if (!gated) {
            for (const key of members) {
              if (!allowed(key) || reasons.has(key)) continue;
              const own = providerCause(key);
              if (own !== undefined) observations.set(key, [own]);
              reasons.set(key, "outside_fallback_order");
            }
            continue;
          }
        }
      }
      for (const key of members) {
        if (!allowed(key)) continue;
        if (reasons.has(key) && reasons.get(key) === "outside_fallback_order") continue;
        const receipt = tryTarget(key);
        if (receipt !== undefined) return receipt;
      }
    }
    return deferredReceipt(withSources, request, policy, ruleName, reasons, observations, evidence, resets);
  }

  // Allowed in principle but outside this automatic sequence: pre-mark each
  // unordered target with its own cause as an observation (never a grant), so
  // ready and deferred receipts carry the same complete exclusion picture.
  for (const key of rule.allow!) {
    if (rule.order.some((edge) => "target" in edge && edge.target === key) || !allowed(key)) continue;
    const own = providerCause(key);
    if (own !== undefined) observations.set(key, [own]);
    reasons.set(key, "outside_fallback_order");
  }

  for (const edge of rule.order) {
    if (!("target" in edge)) continue;
    const key = edge.target;
    if (!allowed(key)) continue;
    if (edge.after !== undefined && !((edge.on ?? []).includes(reasons.get(edge.after) as string))) {
      const own = providerCause(key);
      if (own !== undefined) observations.set(key, [own]);
      reasons.set(key, "outside_fallback_order");
      continue;
    }
    const receipt = tryTarget(key);
    if (receipt !== undefined) return receipt;
  }

  return deferredReceipt(withSources, request, policy, ruleName, reasons, observations, evidence, resets);
}

function candidateKeys(
  policy: DelegationPolicy,
  ruleName: string
): { role: readonly string[]; rule: NonNullable<DelegationPolicy["rules"][string]> } {
  const rule = policy.rules[ruleName] as NonNullable<DelegationPolicy["rules"][string]>;
  return { role: policy.roles[rule.role] as readonly string[], rule };
}

function describeBlocked(
  policy: DelegationPolicy,
  reasons: Map<string, string>,
  evidence: Map<string, string>
): string {
  const parts: string[] = [];
  for (const [key, cause] of reasons) {
    if (cause === "pin_mismatch" || cause === "outside_fallback_order") continue;
    const label = (policy.targets[key] as { label: string }).label;
    parts.push(`${label}: ${cause}${evidence.get(key) === undefined ? "" : ` (${evidence.get(key)})`}`);
  }
  return parts.join("; ");
}

function buildExcluded(
  policy: DelegationPolicy,
  ruleName: string,
  reasons: Map<string, string>,
  observations: Map<string, string[]>,
  evidence: Map<string, string>,
  resets: Map<string, string>,
  selectedKey?: string
): { target: string; cause: string; evidence?: string; resetsAt?: string; observations?: readonly string[]; source?: string }[] {
  const { role, rule } = candidateKeys(policy, ruleName);
  const excluded: { target: string; cause: string; evidence?: string; resetsAt?: string; observations?: readonly string[]; source?: string }[] = [];
  const isClass = (rule as { allowClasses?: unknown }).allowClasses !== undefined;
  let allowedSet: Set<string> | undefined;
  let deniedSet: Set<string> | undefined;
  if (isClass) {
    allowedSet = new Set<string>();
    for (const c of (rule as { allowClasses: readonly string[] }).allowClasses) {
      for (const k of resolveClassTargets(policy, c)) allowedSet.add(k);
    }
    deniedSet = new Set<string>();
    for (const c of (rule as { denyClasses: readonly string[] }).denyClasses) {
      for (const k of resolveClassTargets(policy, c)) deniedSet.add(k);
    }
    for (const k of [...allowedSet]) {
      if ((deniedSet as Set<string>).has(k)) allowedSet.delete(k);
    }
  }
  for (const key of Object.keys(policy.targets)) {
    if (key === selectedKey) continue;
    if (isClass) {
      if (!role.includes(key)) {
        excluded.push({ target: key, cause: "role_not_permitted" });
        continue;
      }
      if ((deniedSet as Set<string>).has(key)) {
        excluded.push({ target: key, cause: "policy_denied", source: rule.sources[0] });
        continue;
      }
      if (!(allowedSet as Set<string>).has(key)) {
        excluded.push({ target: key, cause: "policy_denied", source: rule.sources[0] });
        continue;
      }
    } else {
      if (rule.deny!.includes(key)) {
        excluded.push({ target: key, cause: "policy_denied", source: rule.sources[0] });
        continue;
      }
      if (!role.includes(key)) {
        excluded.push({ target: key, cause: "role_not_permitted" });
        continue;
      }
      if (!rule.allow!.includes(key)) {
        excluded.push({ target: key, cause: "policy_denied", source: rule.sources[0] });
        continue;
      }
    }
    const cause = reasons.get(key) ?? "outside_fallback_order";
    const entry: { target: string; cause: string; evidence?: string; resetsAt?: string; observations?: readonly string[]; source?: string } = {
      target: key,
      cause
    };
    if (cause === "policy_denied") entry.source = rule.sources[0];
    if (evidence.get(key) !== undefined) entry.evidence = evidence.get(key);
    if (resets.get(key) !== undefined) entry.resetsAt = resets.get(key);
    if (observations.get(key) !== undefined) entry.observations = observations.get(key);
    excluded.push(entry);
  }
  return excluded;
}

function retryFor(reasons: Map<string, string>, resets: Map<string, string>): { retryAt?: string; retryEvent?: string } {
  let retryAt: string | undefined;
  for (const until of resets.values()) {
    if (retryAt === undefined || Date.parse(until) < Date.parse(retryAt)) retryAt = until;
  }
  const blocked = new Set(reasons.values());
  let retryEvent: string | undefined;
  if (blocked.has("agy_auth_required")) retryEvent = "agy_login_restored";
  else if (blocked.has("availability_unknown")) retryEvent = "evidence_refresh";
  else if (
    blocked.size > 0 &&
    [...blocked].every(
      (c) => c === "same_author" || c === "outside_fallback_order" || c === "pin_mismatch"
    )
  ) {
    retryEvent = "slot_released";
  }
  const out: { retryAt?: string; retryEvent?: string } = {};
  if (retryAt !== undefined) out.retryAt = retryAt;
  if (retryEvent !== undefined) out.retryEvent = retryEvent;
  return out;
}

function readyReceipt(
  base: {
    requestId: string;
    decisionId: string;
    project: string;
    kind: DelegationKind;
    policyRevision: string;
    asOf: string;
    snapshotId: string;
    rule: string;
    sources: string[];
  },
  request: DelegationRequest,
  policy: DelegationPolicy,
  snapshot: DelegationSnapshot,
  ruleName: string,
  key: string,
  requested: DelegationEffort,
  launchEffort: DelegationEffort,
  reasons: Map<string, string>,
  observations: Map<string, string[]>,
  evidence: Map<string, string>,
  resets: Map<string, string>
): DelegationReceipt {
  const target = policy.targets[key] as {
    label: string;
    model: string;
    profile: import("./types.js").DelegationProfile;
    aliases: readonly string[];
  };
  const seat = (snapshot.seats ?? []).find((s) => seatMatches(s.target, [key, target.model, ...target.aliases]));
  const blocked = describeBlocked(policy, reasons, evidence);
  const effortNote = requested === "max" ? `max intent (${launchEffort} native)` : launchEffort;
  const reason =
    blocked.length === 0
      ? `${target.label} is available at the requested effort (${effortNote}).`
      : `${blocked}. ${target.label} is the first permitted fallback at ${effortNote}.`;
  const launch = renderLaunch({
    profile: target.profile,
    workspace: request.workspace as string,
    name: `${request.requestId}-1`,
    model: target.model,
    effort: launchEffort,
    prompt: request.brief ?? `${request.kind} ${request.requestId}`
  });
  return {
    ...base,
    status: "ready",
    selected: {
      target: key,
      label: target.label,
      model: target.model,
      profile: target.profile,
      accountRef: seat?.accountRef ?? `direct:${target.profile}`,
      requestedEffort: requested,
      launchEffort,
      remainingTokens: seat?.remainingTokens ?? null
    },
    launch,
    reason,
    excluded: buildExcluded(policy, ruleName, reasons, observations, evidence, resets, key)
  };
}

function deferredReceipt(
  base: {
    requestId: string;
    decisionId: string;
    project: string;
    kind: DelegationKind;
    policyRevision: string;
    asOf: string;
    snapshotId: string;
    rule: string;
    sources: string[];
  },
  request: DelegationRequest,
  policy: DelegationPolicy,
  ruleName: string,
  reasons: Map<string, string>,
  observations: Map<string, string[]>,
  evidence: Map<string, string>,
  resets: Map<string, string>
): DelegationReceipt {
  const blocked = describeBlocked(policy, reasons, evidence);
  const retry = retryFor(reasons, resets);
  const hint =
    retry.retryAt !== undefined
      ? ` Earliest reset: ${retry.retryAt}.`
      : retry.retryEvent !== undefined
        ? ` Reopens on ${retry.retryEvent}.`
        : "";
  void request;
  return {
    ...base,
    status: "deferred",
    selected: null,
    launch: null,
    reason: `No eligible route for ${base.kind}: ${blocked}.${hint}`,
    cause: "no_eligible_route",
    excluded: buildExcluded(policy, ruleName, reasons, observations, evidence, resets),
    ...(retry.retryAt === undefined ? {} : { retryAt: retry.retryAt }),
    ...(retry.retryEvent === undefined ? {} : { retryEvent: retry.retryEvent })
  };
}

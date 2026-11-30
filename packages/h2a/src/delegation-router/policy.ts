/**
 * Versioned policy loader. Reads the JSON rules file, validates it
 * fail-closed (`policy_invalid`), and exposes target resolution helpers.
 * No MCP, no network — plain file read plus structural checks.
 */
import { readFileSync } from "node:fs";

import { DelegationRouterError } from "./types.js";
import type {
  DelegationPolicy,
  DelegationProfile,
  DelegationTarget
} from "./types.js";

export const DELEGATION_POLICY_VERSION = 1;

const PROFILES: readonly string[] = ["claude", "codex", "agy", "muse"];
const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];
const KINDS: readonly string[] = [
  "design",
  "dossier",
  "spec_review",
  "dossier_review",
  "code_review",
  "build"
];
const EDGE_CAUSES: readonly string[] = [
  "quota_exhausted",
  "agy_auth_required",
  "same_author",
  "availability_unknown",
  "account_unbound",
  "effort_unsupported",
  "model_unattested",
  "pin_mismatch",
  "outside_fallback_order",
  "policy_denied",
  "role_not_permitted"
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new DelegationRouterError("policy_invalid", `Delegation policy invalid: ${message}`);
}

/** Parse and validate a versioned policy document. Throws `policy_invalid`. */
export function parsePolicy(raw: unknown): DelegationPolicy {
  if (!isRecord(raw)) fail("root must be an object");
  if (raw["version"] !== DELEGATION_POLICY_VERSION) {
    fail(`version must be ${DELEGATION_POLICY_VERSION}`);
  }
  const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  const strList = (v: unknown): v is readonly string[] =>
    Array.isArray(v) && v.every((e) => typeof e === "string");

  for (const f of ["policyRevision", "activity", "conductor", "project"] as const) {
    if (!str(raw[f])) fail(`${f} must be a non-empty string`);
  }
  if (typeof raw["snapshotMaxAgeH"] !== "number" || !(raw["snapshotMaxAgeH"] as number > 0)) {
    fail("snapshotMaxAgeH must be a positive number");
  }
  if (!isRecord(raw["review"])) fail("review must be an object");
  const review = raw["review"] as Record<string, unknown>;
  if (review["count"] !== 1 || review["distinctEffectiveModel"] !== true || !str(review["source"])) {
    fail("review must be { count: 1, distinctEffectiveModel: true, source } (one independent review)");
  }
  if (!isRecord(raw["targets"])) fail("targets must be an object");
  if (!isRecord(raw["roles"])) fail("roles must be an object");
  if (!isRecord(raw["taskRules"])) fail("taskRules must be an object");
  if (!isRecord(raw["rules"])) fail("rules must be an object");

  const targets = raw["targets"] as Record<string, unknown>;
  for (const [key, t] of Object.entries(targets)) {
    if (!isRecord(t)) fail(`targets.${key} must be an object`);
    if (!str(t["label"])) fail(`targets.${key}.label must be a non-empty string`);
    if (t["model"] !== null && !str(t["model"])) fail(`targets.${key}.model must be a string or null`);
    if (!PROFILES.includes(t["profile"] as string)) {
      fail(`targets.${key}.profile must be one of ${PROFILES.join("|")}`);
    }
    if (!EFFORTS.includes(t["maxEffort"] as string)) fail(`targets.${key}.maxEffort unknown`);
    if (!Array.isArray(t["classes"]) || !strList(t["aliases"])) {
      fail(`targets.${key} needs classes[] and aliases[]`);
    }
    if (!str(t["source"])) fail(`targets.${key}.source must cite its owner decision`);
  }

  for (const [role, members] of Object.entries(raw["roles"] as Record<string, unknown>)) {
    if (!Array.isArray(members) || !members.every((m) => typeof m === "string" && (targets as object as Record<string, unknown>)[m as string] !== undefined)) {
      fail(`roles.${role} must list known targets`);
    }
  }

  const taskRules = raw["taskRules"] as Record<string, unknown>;
  for (const [kind, rule] of Object.entries(taskRules)) {
    if (!KINDS.includes(kind)) fail(`taskRules key ${kind} is not a delegation kind`);
    if (typeof rule !== "string" || (raw["rules"] as Record<string, unknown>)[rule] === undefined) {
      fail(`taskRules.${kind} must name a known rule`);
    }
  }
  for (const kind of KINDS) {
    if (typeof taskRules[kind] !== "string") fail(`taskRules misses kind ${kind}`);
  }

  const rules = raw["rules"] as Record<string, unknown>;
  for (const [name, r] of Object.entries(rules)) {
    if (!isRecord(r)) fail(`rules.${name} must be an object`);
    if (typeof r["role"] !== "string" || (raw["roles"] as Record<string, unknown>)[r["role"] as string] === undefined) {
      fail(`rules.${name}.role must name a known role`);
    }
    if (!Array.isArray(r["allow"]) || !Array.isArray(r["deny"]) || !Array.isArray(r["order"])) {
      fail(`rules.${name} needs allow[], deny[] and order[]`);
    }
    for (const t of [...(r["allow"] as unknown[]), ...(r["deny"] as unknown[])]) {
      if (typeof t !== "string" || targets[t] === undefined) fail(`rules.${name} names unknown target ${String(t)}`);
    }
    if (!Array.isArray(r["sources"]) || (r["sources"] as unknown[]).length === 0) {
      fail(`rules.${name}.sources must cite at least one owner decision`);
    }
    if (r["review"] !== undefined && r["review"] !== true) fail(`rules.${name}.review must be true when set`);
    if (r["effort"] !== undefined && !EFFORTS.includes(r["effort"] as string)) {
      fail(`rules.${name}.effort unknown`);
    }
    const seen = new Set<string>();
    for (const edge of r["order"] as unknown[]) {
      if (!isRecord(edge) || typeof edge["target"] !== "string" || targets[edge["target"] as string] === undefined) {
        fail(`rules.${name}.order names an unknown target`);
      }
      const target = edge["target"] as string;
      if (seen.has(target)) fail(`rules.${name}.order lists ${target} twice`);
      seen.add(target);
      if (edge["after"] !== undefined) {
        if (typeof edge["after"] !== "string" || targets[edge["after"] as string] === undefined) {
          fail(`rules.${name}.order edge for ${target} has an unknown after`);
        }
        if (!seen.has(edge["after"] as string)) {
          fail(`rules.${name}.order edge for ${target} must follow an earlier-ordered target`);
        }
        if (!Array.isArray(edge["on"]) || (edge["on"] as unknown[]).length === 0) {
          fail(`rules.${name}.order edge for ${target} needs a non-empty on[]`);
        }
        for (const c of edge["on"] as unknown[]) {
          if (typeof c !== "string" || !EDGE_CAUSES.includes(c)) fail(`rules.${name}.order edge for ${target} has unknown cause ${String(c)}`);
        }
      }
    }
    // No cycles: every `after` must name an earlier-ordered target.
    const position = new Map<string, number>();
    (r["order"] as { target: string }[]).forEach((e, i) => position.set(e.target, i));
    for (const edge of r["order"] as { target: string; after?: string }[]) {
      if (edge.after !== undefined && (position.get(edge.after) as number) >= (position.get(edge.target) as number)) {
        fail(`rules.${name}.order: after ${edge.after} must precede ${edge.target} (would cycle)`);
      }
    }
  }

  if (raw["workspaceRoot"] !== undefined && typeof raw["workspaceRoot"] !== "string") {
    fail("workspaceRoot must be a string when set");
  }
  return raw as unknown as DelegationPolicy;
}

/** Load a versioned policy file by path. Missing/unparseable → `policy_invalid`. */
export function loadPolicyFile(path: string): DelegationPolicy {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    throw new DelegationRouterError(
      "policy_invalid",
      `Cannot read delegation policy at ${path}: ${(error as Error).message}`
    );
  }
  return parsePolicy(parsed);
}

/** Resolve a model id, alias or target key to its target key (case-insensitive). */
export function resolveTargetKey(policy: DelegationPolicy, ref: string): string | undefined {
  const needle = ref.toLowerCase();
  for (const [key, target] of Object.entries(policy.targets)) {
    if (key.toLowerCase() === needle) return key;
    const model = (target as DelegationTarget).model;
    if (model !== null && model.toLowerCase() === needle) return key;
    if ((target as DelegationTarget).aliases.some((a) => a.toLowerCase() === needle)) return key;
  }
  return undefined;
}

/** Canonical model id for author comparison (aliases resolve to one identity). */
export function effectiveModel(policy: DelegationPolicy, ref: string): string | undefined {
  const key = resolveTargetKey(policy, ref);
  if (key === undefined) return undefined;
  const model = (policy.targets[key] as DelegationTarget).model;
  return model === null ? undefined : model.toLowerCase();
}

export function targetProfile(policy: DelegationPolicy, key: string): DelegationProfile {
  return (policy.targets[key] as DelegationTarget).profile;
}

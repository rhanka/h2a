/**
 * Versioned policy loader. Reads the JSON rules file, validates it
 * fail-closed (`policy_invalid`), and exposes target resolution helpers.
 * No MCP, no network — plain file read plus structural checks.
 *
 * Classes are first-class: rules name model CLASSES (never a frozen
 * target by default) and the selector resolves them to exact launch
 * targets. A retired model can never be routed: no target may use it
 * and no attested class member may name it.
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
  if (!isRecord(raw["classes"])) fail("classes must be an object");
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
    if (!Array.isArray(t["classes"]) || !(t["classes"] as unknown[]).every((c) => typeof c === "string")) {
      fail(`targets.${key} needs classes[] (array of class names) and aliases[]`);
    }
    if (!strList(t["aliases"])) {
      fail(`targets.${key} needs classes[] and aliases[]`);
    }
    if (!str(t["source"])) fail(`targets.${key}.source must cite its owner decision`);
  }

  const classes = raw["classes"] as Record<string, unknown>;
  for (const [name, c] of Object.entries(classes)) {
    if (!isRecord(c)) fail(`classes.${name} must be an object`);
    if (!str(c["description"])) fail(`classes.${name}.description must be a non-empty string`);
    if (!Array.isArray(c["members"])) fail(`classes.${name}.members must be an array`);
    for (const m of c["members"] as unknown[]) {
      if (typeof m === "string") {
        if (m.length === 0) fail(`classes.${name} has an empty target member`);
        continue;
      }
      if (!isRecord(m)) fail(`classes.${name} member must be a target key or a (model, effort) object`);
      if (!str(m["model"])) fail(`classes.${name} member.model must be a non-empty string`);
      if (!EFFORTS.includes(m["effort"] as string)) fail(`classes.${name} member.effort unknown`);
      if (typeof m["attested"] !== "boolean") fail(`classes.${name} member.attested must be a boolean`);
      if (m["note"] !== undefined && typeof m["note"] !== "string") {
        fail(`classes.${name} member.note must be a string when set`);
      }
    }
  }
  for (const [key, t] of Object.entries(targets)) {
    const tRec = t as Record<string, unknown>;
    for (const c of tRec["classes"] as string[]) {
      if (classes[c] === undefined) fail(`targets.${key}.classes names unknown class ${c}`);
    }
  }

  const retiredRaw = raw["retired"];
  const retiredModels = new Set<string>();
  if (retiredRaw !== undefined) {
    if (!Array.isArray(retiredRaw)) fail("retired must be an array when set");
    for (const r of retiredRaw as unknown[]) {
      if (!isRecord(r) || !str(r["model"]) || !str(r["reason"]) || !str(r["since"])) {
        fail("retired entries need { model, reason, since }");
      }
      const lower = (r["model"] as string).toLowerCase();
      if (retiredModels.has(lower)) fail(`retired lists ${(r["model"] as string)} twice`);
      retiredModels.add(lower);
    }
  }
  for (const [key, t] of Object.entries(targets)) {
    const model = (t as Record<string, unknown>)["model"];
    if (typeof model === "string" && retiredModels.has(model.toLowerCase())) {
      fail(`targets.${key} uses retired model ${model}`);
    }
  }
  for (const [name, c] of Object.entries(classes)) {
    for (const m of (c as Record<string, unknown>)["members"] as unknown[]) {
      if (typeof m === "string") {
        if (targets[m] === undefined) fail(`classes.${name} names unknown target ${m}`);
        const tm = (targets[m] as Record<string, unknown>)["model"];
        if (typeof tm === "string" && retiredModels.has(tm.toLowerCase())) {
          fail(`classes.${name} member ${m} uses retired model ${tm}`);
        }
        continue;
      }
      const rec = m as Record<string, unknown>;
      if (rec["attested"] === true) {
        const model = rec["model"] as string;
        if (retiredModels.has(model.toLowerCase())) {
          fail(`classes.${name} attests retired model ${model}`);
        }
      }
    }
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
    const hasClasses = r["allowClasses"] !== undefined || r["denyClasses"] !== undefined;
    const hasTargets = r["allow"] !== undefined || r["deny"] !== undefined;
    if (hasClasses && hasTargets) {
      fail(`rules.${name} mixes class-based and target-based allow/deny (no frozen target by default)`);
    }
    if (!Array.isArray(r["order"])) fail(`rules.${name} needs order[]`);
    if (!Array.isArray(r["sources"]) || (r["sources"] as unknown[]).length === 0) {
      fail(`rules.${name}.sources must cite at least one owner decision`);
    }
    if (r["review"] !== undefined && r["review"] !== true) fail(`rules.${name}.review must be true when set`);
    if (r["effort"] !== undefined && !EFFORTS.includes(r["effort"] as string)) {
      fail(`rules.${name}.effort unknown`);
    }
    if (hasClasses) {
      if (!Array.isArray(r["allowClasses"]) || (r["allowClasses"] as unknown[]).length === 0) {
        fail(`rules.${name} needs a non-empty allowClasses[]`);
      }
      if (!Array.isArray(r["denyClasses"])) fail(`rules.${name} needs denyClasses[]`);
      const allowClasses = r["allowClasses"] as unknown[];
      const denyClasses = r["denyClasses"] as unknown[];
      for (const c of [...allowClasses, ...denyClasses]) {
        if (typeof c !== "string" || classes[c] === undefined) {
          fail(`rules.${name} names unknown class ${String(c)}`);
        }
      }
      if (new Set(allowClasses.map(String)).size !== allowClasses.length) {
        fail(`rules.${name}.allowClasses lists a class twice`);
      }
      if (new Set(denyClasses.map(String)).size !== denyClasses.length) {
        fail(`rules.${name}.denyClasses lists a class twice`);
      }
      for (const c of denyClasses) {
        if ((allowClasses as unknown[]).includes(c)) {
          fail(`rules.${name}.denyClasses overlaps allowClasses on ${String(c)}`);
        }
      }
      const seen = new Set<string>();
      for (const edge of r["order"] as unknown[]) {
        if (!isRecord(edge) || typeof edge["class"] !== "string" || classes[edge["class"] as string] === undefined) {
          fail(`rules.${name}.order names an unknown class`);
        }
        if (edge["target"] !== undefined || edge["after"] !== undefined) {
          fail(`rules.${name}.order must not pin a frozen target by default (use class/afterClass)`);
        }
        const cls = edge["class"] as string;
        if (!(allowClasses as unknown[]).includes(cls)) {
          fail(`rules.${name}.order class ${cls} is not in allowClasses`);
        }
        if ((denyClasses as unknown[]).includes(cls)) {
          fail(`rules.${name}.order class ${cls} is denied`);
        }
        if (seen.has(cls)) fail(`rules.${name}.order lists ${cls} twice`);
        seen.add(cls);
        if (edge["afterClass"] !== undefined) {
          if (typeof edge["afterClass"] !== "string" || classes[edge["afterClass"] as string] === undefined) {
            fail(`rules.${name}.order edge for ${cls} has an unknown afterClass`);
          }
          if (!seen.has(edge["afterClass"] as string)) {
            fail(`rules.${name}.order edge for ${cls} must follow an earlier-ordered class`);
          }
          if (!Array.isArray(edge["on"]) || (edge["on"] as unknown[]).length === 0) {
            fail(`rules.${name}.order edge for ${cls} needs a non-empty on[]`);
          }
          for (const c of edge["on"] as unknown[]) {
            if (typeof c !== "string" || !EDGE_CAUSES.includes(c)) {
              fail(`rules.${name}.order edge for ${cls} has unknown cause ${String(c)}`);
            }
          }
        } else if (edge["on"] !== undefined) {
          fail(`rules.${name}.order edge for ${cls} sets on[] without afterClass`);
        }
      }
      const position = new Map<string, number>();
      for (const [i, e] of (r["order"] as { class: string }[]).entries()) position.set(e.class, i);
      for (const edge of r["order"] as { class: string; afterClass?: string }[]) {
        if (edge.afterClass !== undefined && (position.get(edge.afterClass) as number) >= (position.get(edge.class) as number)) {
          fail(`rules.${name}.order: afterClass ${edge.afterClass} must precede ${edge.class} (would cycle)`);
        }
      }
      continue;
    }
    if (!Array.isArray(r["allow"]) || !Array.isArray(r["deny"])) {
      fail(`rules.${name} needs allow[], deny[] and order[]`);
    }
    for (const t of [...(r["allow"] as unknown[]), ...(r["deny"] as unknown[])]) {
      if (typeof t !== "string" || targets[t] === undefined) fail(`rules.${name} names unknown target ${String(t)}`);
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

/** True when the model id is retired (case-insensitive). */
export function isRetiredModel(policy: DelegationPolicy, model: string | null | undefined): boolean {
  if (model === null || model === undefined) return false;
  const needle = model.toLowerCase();
  return (policy.retired ?? []).some((r) => r.model.toLowerCase() === needle);
}

/**
 * Resolve one class to its exact launchable target keys, in policy order.
 * String members name a target key; object members match by model id (or
 * key) when attested. Unattested members and retired models never resolve.
 */
export function resolveClassTargets(policy: DelegationPolicy, className: string): string[] {
  const def = policy.classes[className] as
    | { description: string; members: readonly unknown[] }
    | undefined;
  if (def === undefined) return [];
  const out: string[] = [];
  for (const m of def.members) {
    if (typeof m === "string") {
      const target = (policy.targets as Record<string, DelegationTarget>)[m];
      if (target === undefined) continue;
      if (isRetiredModel(policy, target.model)) continue;
      if (!out.includes(m)) out.push(m);
      continue;
    }
    if (typeof m !== "object" || m === null || Array.isArray(m)) continue;
    const rec = m as { model?: unknown; attested?: unknown };
    if (rec["attested"] !== true || typeof rec["model"] !== "string") continue;
    const model = rec["model"] as string;
    if (isRetiredModel(policy, model)) continue;
    for (const [key, target] of Object.entries(policy.targets as Record<string, DelegationTarget>)) {
      if (key.toLowerCase() === model.toLowerCase()) {
        if (!isRetiredModel(policy, target.model) && !out.includes(key)) out.push(key);
        continue;
      }
      if (target.model !== null && target.model.toLowerCase() === model.toLowerCase()) {
        if (!out.includes(key)) out.push(key);
      }
    }
  }
  return out;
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

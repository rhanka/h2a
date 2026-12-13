/** CLI upgrade first-event policy resolver (#838 W12, design 1.1 to 1.3). Pure: no file, no
 * process, no network, no session. An act names the CLI it targets and the event types it
 * matches; the resolver finds the rule recorded for each type (the exact CLI first, then `*`),
 * consults the capability fact, and hands back the strictest verdict of the lot — any `never`
 * refuses, `ask` and an unanswered type both ask (the unanswered one in first-event form), and
 * `auto` holds only when every matching type is `auto` on a demonstrated capability. */
import type { CliUpgradeAnswer, CliUpgradeDecision, CliUpgradeEventType } from "./cli-upgrade-policy.js";

/** `ask-first` is an unanswered type: its question offers to record a rule (1.3). */
export const CLI_UPGRADE_VERDICTS = Object.freeze(["auto", "ask", "ask-first", "never"] as const);
export type CliUpgradeVerdict = (typeof CLI_UPGRADE_VERDICTS)[number];
/** The act a capability is about: an installer or a restart profile (1.1). */
export type CliUpgradeCapabilityKind = "installer" | "restart";
/** A fact of h2a's code, never a policy: a CLI absent from it is not demonstrated, and no
 * absence ever turns into consent. */
export interface CliUpgradeCapabilityFacts {
  readonly installer?: Readonly<Record<string, boolean>>;
  readonly restart?: Readonly<Record<string, boolean>>;
}
/** The part of the policy the resolver reads: the recorded rules alone. */
export interface CliUpgradeAnswerRules {
  readonly answers: Readonly<Record<string, Readonly<Record<string, CliUpgradeAnswer>>>>;
}
export interface CliUpgradeActRequest {
  /** CLI the act targets, or `*` for a fleet run. */
  readonly cli: string;
  /** Closed list of 1.2; a repeated type is evaluated once. */
  readonly eventTypes: readonly CliUpgradeEventType[];
}
/** One matching type, with the scope its rule was found at and the verdict it hands the act. */
export interface CliUpgradeTypeVerdict {
  readonly eventType: CliUpgradeEventType;
  readonly answer: CliUpgradeDecision | "unanswered";
  /** Scope of the rule found, `*` included; absent when no rule exists. */
  readonly scope?: string;
  readonly verdict: CliUpgradeVerdict;
  /** `auto` was recorded but the capability is not demonstrated, so it evaluated as `ask`. */
  readonly notice?: "auto-not-available";
}
export interface CliUpgradeActVerdict {
  readonly verdict: CliUpgradeVerdict;
  /** The question, if any, is put in its first-event form: it offers to record a rule (1.3). */
  readonly first: boolean;
  /** One entry per distinct matching type, in the requested order. */
  readonly types: readonly CliUpgradeTypeVerdict[];
}

/** Which capability an event type needs. `release.cli-undemonstrable` is the recorded proof that
 * a required fact cannot be obtained, so it is its own evidence and no capability gates it. */
const CAPABILITY: Readonly<Record<CliUpgradeEventType, CliUpgradeCapabilityKind | "none">> = Object.freeze({
  "install.available": "installer",
  "install.version-age": "installer",
  "restart.single": "restart",
  "restart.fleet": "restart",
  "restart.loops-undeclared": "restart",
  "restart.after-auto-install": "restart",
  "release.cli-undemonstrable": "none",
});
/** Weakest first. `ask-first` outranks `ask` because its question also offers to record a rule. */
const STRICTNESS: readonly CliUpgradeVerdict[] = ["auto", "ask", "ask-first", "never"];
const strictest = (a: CliUpgradeVerdict, b: CliUpgradeVerdict): CliUpgradeVerdict =>
  STRICTNESS.indexOf(a) >= STRICTNESS.indexOf(b) ? a : b;

/** The capability a type needs, read through the closed list only: a stranger needs none h2a names. */
function capabilityOf(eventType: string): CliUpgradeCapabilityKind | "none" | undefined {
  return Object.hasOwn(CAPABILITY, eventType) ? CAPABILITY[eventType as CliUpgradeEventType] : undefined;
}

/** Is the act's capability a fact h2a can point at? Only `restart.fleet` is exempt from a per-CLI
 * fact: a fleet run's sessions are re-evaluated one by one (R17), so the fleet answer alone decides
 * its own type. Every other required capability is demonstrated by its own key, `*` included. */
export function demonstratedCapability(
  eventType: CliUpgradeEventType,
  facts: CliUpgradeCapabilityFacts,
  cli: string,
): boolean {
  if (eventType === "restart.fleet") return true;
  const kind = capabilityOf(eventType);
  if (kind === undefined) return false;
  if (kind === "none") return true;
  const byCli = Object.hasOwn(facts, kind) ? facts[kind] : undefined;
  return byCli !== undefined && Object.hasOwn(byCli, cli) && byCli[cli] === true;
}

/** Scopes a type is looked up at, in order: the exact CLI first, then `*` (1.1); a fleet run is
 * `*` only (1.2). */
export function scopeCandidates(eventType: CliUpgradeEventType, cli: string): readonly string[] {
  if (eventType === "restart.fleet") return ["*"];
  return cli === "*" ? ["*"] : [cli, "*"];
}

/** The rule recorded for one type, at the first scope that carries one. Each dictionary is read
 * through its own keys only, so neither an inherited type nor an inherited scope can be forged. */
export function lookupCliUpgradeAnswer(
  policy: CliUpgradeAnswerRules,
  eventType: CliUpgradeEventType,
  cli: string,
): { scope: string; answer: CliUpgradeAnswer } | undefined {
  if (!Object.hasOwn(policy.answers, eventType)) return undefined;
  const byScope = policy.answers[eventType];
  if (!byScope) return undefined;
  for (const scope of scopeCandidates(eventType, cli)) {
    if (!Object.hasOwn(byScope, scope)) continue;
    const answer = byScope[scope];
    if (answer) return { scope, answer };
  }
  return undefined;
}

function verdictForType(
  eventType: CliUpgradeEventType,
  cli: string,
  policy: CliUpgradeAnswerRules,
  facts: CliUpgradeCapabilityFacts,
): CliUpgradeTypeVerdict {
  const capability = capabilityOf(eventType);
  // A type outside the closed list is not resolvable at all, so it is never a go-ahead.
  if (capability === undefined) return { eventType, answer: "unanswered", verdict: "ask-first" };
  const found = lookupCliUpgradeAnswer(policy, eventType, cli);
  if (!found) return { eventType, answer: "unanswered", verdict: "ask-first" };
  const { scope, answer } = found;
  if (answer.decision !== "auto" || capability === "none" || demonstratedCapability(eventType, facts, cli)) {
    return { eventType, answer: answer.decision, scope, verdict: answer.decision };
  }
  return { eventType, answer: "auto", scope, verdict: "ask", notice: "auto-not-available" };
}

/** Resolve one act. An act that matches no type is not a go-ahead: it is asked first. */
export function resolveCliUpgradeAct(
  policy: CliUpgradeAnswerRules,
  request: CliUpgradeActRequest,
  facts: CliUpgradeCapabilityFacts = {},
): CliUpgradeActVerdict {
  const types = [...new Set(request.eventTypes)].map((eventType) =>
    verdictForType(eventType, request.cli, policy, facts));
  const verdict = types.reduce<CliUpgradeVerdict>(
    (soFar, entry) => strictest(soFar, entry.verdict),
    types.length === 0 ? "ask-first" : "auto",
  );
  return { verdict, first: verdict === "ask-first", types };
}

/**
 * #771 Lot 1 (RULING R9-R10): capability catalogue and adapter contract.
 * Pure data plus exact lookup: no spawn, no PTY input, no session mutation.
 * Only the Lot 0 pairing (Claude Code 2.1.341) is supported; every other
 * host, version, target or effort refuses, with no fallback of any kind.
 */
import { GATEWAY_MODEL_IDS } from "../gateway-model-catalog/model-catalog.js";

export const SESSION_PROXY_HOST_CLIS = ["claude-code", "codex", "muse", "agy", "vibe"] as const;
export type SessionProxyHostCli = (typeof SESSION_PROXY_HOST_CLIS)[number];
export const SESSION_PROXY_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type SessionProxyEffort = (typeof SESSION_PROXY_EFFORTS)[number];
export type CompatibilityStatus = "supported" | "unsupported" | "unverified";
export type SessionProxyRefusalReason =
  | "unsupported_host_cli" | "unsupported_target" | "unverified_target" | "unsupported_effort";

/** R9 adapter contract: facts a lot 6/10 adapter must establish per exact
 * CLI version before any relaunch. Field values are slugs, not prose. */
export type CliAdapterContract = Readonly<{
  hostCli: SessionProxyHostCli; cliVersion: string;
  resumeMechanism: string; crossContextResume: string;
  gatewayProtocols: readonly string[]; gatewayAuth: string;
  remoteControlUnderGateway: string; connectorsUnderGateway: string;
  scheduleRestoration: string; safeTermination: CompatibilityStatus;
  readinessDetection: CompatibilityStatus; reversible: boolean;
}>;

export type TargetCapabilities = Readonly<{
  protocol: string; contextLimitTokens: number | null;
  streaming: CompatibilityStatus; toolCalls: CompatibilityStatus;
  structuredResponses: CompatibilityStatus; reasoningSemantics: string;
}>;

/** R10 catalogue key: host x version x requested model/effort x target model/effort. */
export type CompatibilityEntry = Readonly<{
  id: string; hostCli: SessionProxyHostCli; cliVersion: string;
  requestedModel: string; requestedEffort: string;
  targetModel: string; targetEffort: string;
  status: CompatibilityStatus; reason: string | null; target: TargetCapabilities;
}>;

export type SessionProxyTargetRequest = Readonly<{
  hostCli: string; cliVersion: string; requestedModel: string;
  requestedEffort: string; targetModel: string; targetEffort: string;
}>;
export type SessionProxyResolution =
  | Readonly<{ ok: true; status: "supported"; entry: CompatibilityEntry; adapter: CliAdapterContract }>
  | Readonly<{ ok: false; status: "unsupported" | "unverified"; reason: SessionProxyRefusalReason; detail: string }>;

// Lot 0 facts (Claude Code 2.1.341): Anthropic Messages over a bearer token;
// native Remote Control refused under a custom base URL; connectors disabled;
// a subscription conversation resumed behind the gateway forks to a new id
// only after both protected dialogs are confirmed by a human; CronCreate
// tasks are session-only. Context limit, streaming, structured responses,
// safe termination and readiness detection are not established: unverified/null.
const targetCaps = (reasoningSemantics: string, toolCalls: CompatibilityStatus): TargetCapabilities => Object.freeze({
  protocol: "anthropic-messages", contextLimitTokens: null,
  streaming: "unverified", toolCalls,
  structuredResponses: "unverified", reasoningSemantics,
});

const CLAUDE_CODE_2_1_341_ADAPTER: CliAdapterContract = Object.freeze({
  hostCli: "claude-code", cliVersion: "2.1.341",
  resumeMechanism: "resume-by-exact-conversation-id",
  crossContextResume: "human-confirmation-required-forks-to-new-conversation-id",
  gatewayProtocols: Object.freeze(["anthropic-messages"]), gatewayAuth: "bearer-token",
  remoteControlUnderGateway: "refused", connectorsUnderGateway: "disabled",
  scheduleRestoration: "unsupported-native-session-only", safeTermination: "unverified", readinessDetection: "unverified", reversible: false,
});

/** Established adapter contracts. Hosts without an entry (codex, muse, agy,
 * vibe) have no verified contract yet: they refuse until lots 10a-d. */
export const SESSION_PROXY_ADAPTERS: readonly CliAdapterContract[] =
  Object.freeze([CLAUDE_CODE_2_1_341_ADAPTER]);

export const SESSION_PROXY_CATALOGUE: readonly CompatibilityEntry[] = Object.freeze([
  Object.freeze({
    id: "claude-code@2.1.341:claude-opus-5-5/high->muse-ember-1.1/max",
    hostCli: "claude-code", cliVersion: "2.1.341",
    requestedModel: "claude-opus-5-5", requestedEffort: "high",
    targetModel: "muse-ember-1.1", targetEffort: "max",
    status: "supported", reason: null, target: targetCaps("request-effort-high-served-as-max", "supported"),
  }),
  Object.freeze({
    id: "claude-code@2.1.341:claude-opus-5-5/high->muse-ember-1.1/high",
    hostCli: "claude-code", cliVersion: "2.1.341",
    requestedModel: "claude-opus-5-5", requestedEffort: "high",
    targetModel: "muse-ember-1.1", targetEffort: "high",
    status: "unsupported", reason: "explicit-effort-mismatch-no-downgrade", target: targetCaps("target-effort-differs-from-catalogued-pairing", "unverified"),
  }),
  Object.freeze({
    id: "claude-code@2.1.341:claude-opus-5-5/max->muse-ember-1.1/max",
    hostCli: "claude-code", cliVersion: "2.1.341",
    requestedModel: "claude-opus-5-5", requestedEffort: "max",
    targetModel: "muse-ember-1.1", targetEffort: "max",
    status: "unverified", reason: "no-lot0-field-evidence-for-this-pairing", target: targetCaps("unverified-pairing-effort", "unverified"),
  }),
] as CompatibilityEntry[]);

const SEP = "\0";
const ADAPTER_BY_KEY = new Map(SESSION_PROXY_ADAPTERS.map((a) => [`${a.hostCli}${SEP}${a.cliVersion}`, a]));
const ENTRY_BY_KEY = new Map(SESSION_PROXY_CATALOGUE.map((e) =>
  [`${e.hostCli}${SEP}${e.cliVersion}${SEP}${e.requestedModel}${SEP}${e.requestedEffort}${SEP}${e.targetModel}${SEP}${e.targetEffort}`, e]));

/** Identity normalization only (trim + lowercase). No model alias, effort
 * suffix or nearest-version resolution is applied anywhere below. */
function norm(value: string): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function getSessionProxyAdapter(hostCli: string, cliVersion: string): CliAdapterContract | undefined {
  return ADAPTER_BY_KEY.get(`${norm(hostCli)}${SEP}${norm(cliVersion)}`);
}

/**
 * Exact-match resolution, fail closed, in this order: adapter contract for
 * the exact host+version, then the exact catalogue pairing, then stable
 * refusals (unknown effort vocabulary, unknown target id, otherwise
 * unverified). A refusal carries no entry, so no caller can fall back to a
 * substituted target from this result.
 */
export function resolveSessionProxyTarget(request: SessionProxyTargetRequest): SessionProxyResolution {
  const hostCli = norm(request?.hostCli), cliVersion = norm(request?.cliVersion);
  const requestedModel = norm(request?.requestedModel), requestedEffort = norm(request?.requestedEffort);
  const targetModel = norm(request?.targetModel), targetEffort = norm(request?.targetEffort);
  const adapter = ADAPTER_BY_KEY.get(`${hostCli}${SEP}${cliVersion}`);
  if (!adapter) {
    return { ok: false, status: "unsupported", reason: "unsupported_host_cli",
      detail: "no adapter contract for this host CLI and version" };
  }
  const key = `${hostCli}${SEP}${cliVersion}${SEP}${requestedModel}${SEP}${requestedEffort}${SEP}${targetModel}${SEP}${targetEffort}`;
  const entry = ENTRY_BY_KEY.get(key);
  if (entry?.status === "supported") return { ok: true, status: "supported", entry, adapter };
  if (entry) {
    return { ok: false, status: entry.status,
      reason: entry.status === "unsupported" ? "unsupported_target" : "unverified_target",
      detail: entry.reason ?? entry.id };
  }
  const efforts = SESSION_PROXY_EFFORTS as readonly string[];
  if (!efforts.includes(requestedEffort) || !efforts.includes(targetEffort)) {
    return { ok: false, status: "unsupported", reason: "unsupported_effort",
      detail: "effort is outside the catalogue effort vocabulary" };
  }
  if (!(GATEWAY_MODEL_IDS as readonly string[]).includes(targetModel)) {
    return { ok: false, status: "unsupported", reason: "unsupported_target",
      detail: "target model is not a known gateway model id" };
  }
  return { ok: false, status: "unverified", reason: "unverified_target",
    detail: "pairing is not listed in the compatibility catalogue" };
}

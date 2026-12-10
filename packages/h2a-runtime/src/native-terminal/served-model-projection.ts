/** Lot 11 served-model metadata projection (RULING session-proxy R18, Refs #773 #771).
 * Pure read-only projection: CLI identity stays separate from the inference
 * identity actually served. Requested/intended are never evidence of served;
 * only a fresh trusted observation for the current session+incarnation verifies. */

import { isKnownGatewayModel, resolveGatewayModelAlias } from "../gateway-model-catalog/model-catalog.js";

export type HostCliId = "claude-code" | "codex" | "muse" | "agy" | "vibe" | "unknown";
export type ServedRoute = "direct" | "gateway" | "unknown";
export type ServedModelProjectionReason =
  | "verified" | "no-observation" | "stale-observation"
  | "session-mismatch" | "unknown-target" | "invalid-observation";
export type ServedHeader = Readonly<{ provider: string; model: string; transport: string | null }>;

export type ServedModelIdentityInput = Readonly<{
  sessionId?: string | null; incarnation?: string | null; hostCli?: string | null;
  requestedModel?: string | null; route?: string | null;
  intendedModel?: string | null; intendedEffort?: string | null;
  incarnationStartedAt?: number | null;
}>;

/** Trusted inference metadata for one incarnation. `servedHeader` is the
 * gateway `x-sentropic-served` value set by llm-mesh (#765). */
export type ServedModelObservationInput = Readonly<{
  sessionId?: string | null; incarnation?: string | null; route?: string | null;
  servedModel?: string | null; servedEffort?: string | null;
  servedHeader?: string | null; observedAt?: number | null;
}>;

export type ServedModelProjection = Readonly<{
  sessionId: string | null; incarnation: string | null; hostCli: HostCliId;
  route: ServedRoute; requestedModel: string | null;
  servedModel: string | null; servedEffort: string | null;
  intendedModel: string | null; intendedEffort: string | null;
  servedKnown: boolean; reason: ServedModelProjectionReason;
}>;

const HOST_CLIS: readonly string[] = ["claude-code", "codex", "muse", "agy", "vibe"];
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ID_RE = /^\S+$/;

function asRecord(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>) : null;
}
function clean(value: unknown, re: RegExp, lower = false): string | null {
  if (typeof value !== "string") return null;
  const trimmed = lower ? value.trim().toLowerCase() : value.trim();
  return re.test(trimmed) ? trimmed : null;
}
const cleanId = (v: unknown): string | null => clean(v, ID_RE);
const cleanModel = (v: unknown): string | null => clean(v, MODEL_RE);
const cleanEffort = (v: unknown): string | null => clean(v, TOKEN_RE, true);
const routeOf = (v: unknown): ServedRoute => (v === "direct" || v === "gateway" ? v : "unknown");
function hostCliOf(value: unknown): HostCliId {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  return HOST_CLIS.includes(key) ? (key as HostCliId) : "unknown";
}
const finiteNumber = (v: unknown): number | null =>
  (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Strictly parse `provider=<p>; model=<m>; transport=<t>`; any other shape is null. */
export function parseServedHeader(value: unknown): ServedHeader | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const fields = new Map<string, string>();
  for (const part of value.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return null;
    const key = part.slice(0, eq).trim().toLowerCase();
    const field = part.slice(eq + 1).trim();
    if (key !== "provider" && key !== "model" && key !== "transport") return null;
    if (fields.has(key) || !TOKEN_RE.test(field)) return null;
    fields.set(key, field);
  }
  const provider = fields.get("provider");
  const model = fields.get("model");
  return provider && model ? { provider, model, transport: fields.get("transport") ?? null } : null;
}

/** Project served-model metadata for one session (R18), failing closed:
 * session mismatch, stale/missing incarnation correlation, malformed or
 * self-contradicting trusted metadata, and unknown gateway targets all
 * yield `servedModel: null` with the reason named, never a guessed model. */
export function projectServedModel(
  identityInput: ServedModelIdentityInput,
  observationInput?: ServedModelObservationInput | null,
): ServedModelProjection {
  const identity = asRecord(identityInput) ?? {};
  const base = {
    sessionId: cleanId(identity.sessionId), incarnation: cleanId(identity.incarnation),
    hostCli: hostCliOf(identity.hostCli), route: routeOf(identity.route),
    requestedModel: cleanModel(identity.requestedModel), servedModel: null, servedEffort: null,
    intendedModel: cleanModel(identity.intendedModel), intendedEffort: cleanEffort(identity.intendedEffort),
    servedKnown: false,
  } as const;
  const done = (route: ServedRoute, reason: ServedModelProjectionReason): ServedModelProjection =>
    ({ ...base, route, reason });
  if (observationInput === null || observationInput === undefined) return done(base.route, "no-observation");
  const observation = asRecord(observationInput);
  if (!observation) return done(base.route, "invalid-observation");
  const obsSession = cleanId(observation.sessionId);
  if (!base.sessionId || !obsSession || obsSession !== base.sessionId) return done(base.route, "session-mismatch");
  const startedAt = finiteNumber(identity.incarnationStartedAt);
  const observedAt = finiteNumber(observation.observedAt);
  const predates = startedAt !== null && observedAt !== null && observedAt < startedAt;
  const obsIncarnation = cleanId(observation.incarnation);
  if (!base.incarnation || !obsIncarnation || obsIncarnation !== base.incarnation || predates) {
    return done(base.route, "stale-observation");
  }
  const rawHeader = observation.servedHeader;
  const headerPresent = rawHeader !== null && rawHeader !== undefined;
  const header = headerPresent ? parseServedHeader(rawHeader) : null;
  const obsRoute = routeOf(observation.route);
  if (headerPresent && !header) return done(obsRoute === "unknown" ? base.route : obsRoute, "invalid-observation");
  const route: ServedRoute = header ? "gateway" : (obsRoute === "unknown" ? base.route : obsRoute);
  if (header && obsRoute === "direct") return done(route, "invalid-observation");
  const servedField = cleanModel(observation.servedModel);
  if (observation.servedModel !== null && observation.servedModel !== undefined && !servedField) {
    return done(route, "invalid-observation");
  }
  if (header && servedField && servedField !== header.model) return done(route, "invalid-observation");
  const candidate = header?.model ?? servedField;
  if (!candidate || candidate.toLowerCase() === "unknown") return done(route, "unknown-target");
  let servedModel: string;
  if (route === "gateway") {
    const canonical = isKnownGatewayModel(candidate) ? candidate : resolveGatewayModelAlias(candidate);
    if (!canonical) return done(route, "unknown-target");
    servedModel = canonical;
  } else if (route === "direct") {
    servedModel = candidate;
  } else {
    return done(route, "unknown-target");
  }
  return { ...base, route, servedModel, servedEffort: cleanEffort(observation.servedEffort), servedKnown: true, reason: "verified" };
}

import { randomBytes } from "node:crypto";
import { isProxy } from "node:util/types";
import { HUMAN_INTENT_SUPPORTED_PLATFORM as LINUX } from "./broker-peer.js";
import type { HumanIntentBrokerRefusalReason as BrokerRefusal } from "./broker-protocol.js";
import { computeHumanIntentOperationDigest as opDigest, parseHumanIntentOperation as parseOp,
  type HumanIntentOperationRecord as OpRec } from "./operation.js";
export const HUMAN_INTENT_CONFIRMATION_PROMPT_SCHEMA = "h2a.human-intent.owner-confirmation.v1" as const;
export const HUMAN_INTENT_LINUX_PROTECTED_CHANNEL = "linux-polkit-gui" as const;
export const HUMAN_INTENT_POLKIT_ACTION_ID = "io.sentropic.h2a.human-intent.authorize-launch" as const;
export const HUMAN_INTENT_DEFAULT_CONFIRMATION_TIMEOUT_MS = 60_000 as const;
export const HUMAN_INTENT_MIN_CONFIRMATION_TIMEOUT_MS = 1_000 as const;
export const HUMAN_INTENT_TRUST_ELIGIBILITY_NOTICE =
  "Eligible for human session class (launch confirmation does not approve trust mutations)" as const;
export const HUMAN_INTENT_REPLACEMENT_DISCLOSURE_TEXT =
  "WARNING: This launch replaces an existing live session incarnation." as const;
export const HUMAN_INTENT_CONFIRMATION_REFUSAL_REASONS = ["unsupported_platform", "confirmation_unavailable",
  "owner_denied", "broker_failure"] as const satisfies readonly BrokerRefusal[];
export const HUMAN_INTENT_CONFIRMATION_DENIAL_DETAILS = ["unsupported_platform", "insufficient_isolation",
  "unprotected_channel", "no_graphical_session", "pty_input_rejected", "cached_auth_rejected", "keyring_auth_rejected",
  "owner_denied", "confirmation_timeout", "stale_confirmation", "agent_unavailable", "binding_mismatch", "uid_mismatch",
  "invalid_request", "agent_error"] as const;
export type HumanIntentConfirmationRefusalReason = (typeof HUMAN_INTENT_CONFIRMATION_REFUSAL_REASONS)[number];
export type HumanIntentConfirmationDenialDetail = (typeof HUMAN_INTENT_CONFIRMATION_DENIAL_DETAILS)[number];
type Reason = HumanIntentConfirmationRefusalReason;
type Detail = HumanIntentConfirmationDenialDetail;
export type HumanIntentConfirmationDisplay = Pick<OpRec, "operation" | "sessionSlug" | "canonicalInstance"
  | "conversationId" | "launchId" | "effectiveCwd" | "replacementIntent"> & Readonly<{ target: string;
  repository: string; runtime: OpRec["runtimeProfile"]; host: OpRec["resolvedHost"]; trustEligibility: string;
  replacementDisclosure: string | null; summary: string }>;
export type HumanIntentConfirmationPrompt = Readonly<{ schema: typeof HUMAN_INTENT_CONFIRMATION_PROMPT_SCHEMA;
  actionId: typeof HUMAN_INTENT_POLKIT_ACTION_ID; channel: typeof HUMAN_INTENT_LINUX_PROTECTED_CHANNEL; challengeId:
  string; operationDigest: string; timeoutMs: number; requireFreshInteraction: true; allowCachedAuth: false;
  allowKeyringFallback: false; allowTerminalFallback: false; display: HumanIntentConfirmationDisplay }>;
export type HumanIntentOwnerConfirmationPolicy = Readonly<{ platform: string; brokerIsolated: boolean;
  brokerUid: number; ownerUid: number; authAuthorityUid: number; protectedUiIsolated: boolean; channel: string;
  graphicalSessionAvailable: boolean; timeoutMs: number }>;
export type HumanIntentConfirmationAgentResponse = Readonly<
  | { status: "confirmed"; challengeId: string; operationDigest: string; channel: string; protectedUi: boolean;
    independentOfTerminal: boolean; freshInteraction: boolean; usedCachedAuth: boolean; usedKeyring: boolean;
    authenticatedUid: number; confirmedAtMs: number }
  | { status: "denied" | "timed_out" | "unavailable"; challengeId: string; operationDigest: string }>;
export type HumanIntentOwnerConfirmationAgent = (prompt: HumanIntentConfirmationPrompt) => Promise<unknown> | unknown;
export type HumanIntentOwnerConfirmationDeps = Readonly<{ nowMs?: () => number; createChallengeId?: () => string }>;
export type HumanIntentOwnerConfirmationResult = Readonly< | { ok: true; confirmed: true; operationDigest: string;
  challengeId: string; channel: typeof HUMAN_INTENT_LINUX_PROTECTED_CHANNEL; authenticatedUid: number; confirmedAtMs:
  number; prompt: HumanIntentConfirmationPrompt } | { ok: false; confirmed: false; sessionClass: "background";
  reason: Reason; detail: Detail; operationDigest: string | null }>;
type Res = HumanIntentOwnerConfirmationResult;
const POL_KS = ("platform brokerIsolated brokerUid ownerUid authAuthorityUid protectedUiIsolated channel "
  + "graphicalSessionAvailable timeoutMs").split(" ");
const CONF_KS = ("status challengeId operationDigest channel protectedUi independentOfTerminal freshInteraction "
  + "usedCachedAuth usedKeyring authenticatedUid confirmedAtMs").split(" ");
const [TERM_KS, PTY_CH, KEYRING_CH, TERM_MAP] = [["status", "challengeId", "operationDigest"] as const,
  new Set(["pty", "tty", "stdin", "terminal", "native-terminal", "tmux-pane"]), new Set(["keyring", "secret-service",
  "keychain"]), { denied: ["owner_denied", "owner_denied"], timed_out: ["owner_denied", "confirmation_timeout"],
    unavailable: ["confirmation_unavailable", "agent_unavailable"] } as const] as const;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !isProxy(v)
  && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const own = (o: object, k: string, d = Object.getOwnPropertyDescriptor(o, k)) =>
  d !== undefined && Object.hasOwn(d, "value") && d.enumerable ? { v: d.value } : undefined;
const closed = (o: unknown, ks: readonly string[]) => isPlain(o) && Reflect.ownKeys(o).length === ks.length
  && ks.every((k) => own(o, k) !== undefined) ? ks.map((k) => own(o, k)!.v) : undefined;
const isStr = (v: unknown): v is string => typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isTmo = (v: unknown): v is number => isUint(v) && v >= 1_000 && v <= 60_000;
const isHex64 = (v: unknown): v is string => isStr(v) && /^[0-9a-f]{64}$/.test(v);
const fail = (reason: Reason, detail: Detail, operationDigest: string | null): Res =>
  Object.freeze({ ok: false, confirmed: false, sessionClass: "background", reason, detail, operationDigest });
const unavail = (d: Detail, dig: string): Res => fail("confirmation_unavailable", d, dig);
const bad = (d: Detail, dig: string | null): Res => fail("broker_failure", d, dig);
const chErr = (ch: string, dig: string): Res | undefined => PTY_CH.has(ch) ? unavail("pty_input_rejected", dig)
  : KEYRING_CH.has(ch) ? unavail("keyring_auth_rejected", dig)
  : ch !== HUMAN_INTENT_LINUX_PROTECTED_CHANNEL ? unavail("unprotected_channel", dig) : undefined;
const call = <T>(fn: () => Promise<T> | T) => Promise.resolve().then(fn)
  .then((v) => ({ ok: true as const, v }), () => ({ ok: false as const }));
const parsePolicy = (raw: unknown) => {
  const [plat, bIso, bUid, oUid, aUid, uiIso, ch, gui, tMs] = closed(raw, POL_KS) ?? [];
  return isStr(plat) && isBool(bIso) && isUint(bUid) && isUint(oUid) && isUint(aUid) && isBool(uiIso) && isStr(ch)
    && isBool(gui) && isTmo(tMs) ? { plat, bIso, bUid, oUid, aUid, uiIso, ch, gui, tMs } : undefined;
};
const parseDeps = (raw: unknown) => {
  const [dNow, dId] = [(): unknown => Date.now(), (): unknown => randomBytes(32).toString("hex")];
  const [n, c] = raw === undefined ? [dNow, dId] : isPlain(raw) && Reflect.ownKeys(raw)
    .every((k) => (k === "nowMs" || k === "createChallengeId") && own(raw, k))
    ? [own(raw, "nowMs")?.v, own(raw, "createChallengeId")?.v] : [null, null];
  return (n === undefined || typeof n === "function") && (c === undefined || typeof c === "function")
    ? { now: (n as (() => unknown) | undefined) ?? dNow, genId: (c as (() => unknown) | undefined) ?? dId } : undefined;
};
export function buildOwnerConfirmationPrompt(opRaw: unknown, challengeId: string,
  timeoutMs: number = HUMAN_INTENT_DEFAULT_CONFIRMATION_TIMEOUT_MS): HumanIntentConfirmationPrompt {
  const op = parseOp(opRaw);
  if (!op || !isHex64(challengeId) || !isTmo(timeoutMs)) throw new RangeError("invalid confirmation prompt input");
  const { operation, sessionSlug, canonicalInstance, conversationId, launchId, effectiveCwd, replacementIntent } = op;
  const target = `${sessionSlug} (${canonicalInstance}${conversationId ? `, conv ${conversationId}` : ""})`;
  const [repository, replacementDisclosure] = [op.repositoryBinding ?? "none",
    replacementIntent === "replace" ? HUMAN_INTENT_REPLACEMENT_DISCLOSURE_TEXT : null];
  const summary = [`Operation: ${operation}`, `Target: ${target}`, `Repository: ${repository} (${effectiveCwd})`,
    `Runtime: ${op.runtimeProfile}`, `Host: ${op.resolvedHost}`, `Trust: ${HUMAN_INTENT_TRUST_ELIGIBILITY_NOTICE}`,
    ...(replacementDisclosure ? [replacementDisclosure] : [])].join("\n");
  return Object.freeze({ schema: HUMAN_INTENT_CONFIRMATION_PROMPT_SCHEMA, actionId: HUMAN_INTENT_POLKIT_ACTION_ID,
    channel: HUMAN_INTENT_LINUX_PROTECTED_CHANNEL, challengeId, operationDigest: opDigest(op), timeoutMs,
    requireFreshInteraction: true, allowCachedAuth: false, allowKeyringFallback: false, allowTerminalFallback: false,
    display: Object.freeze({ operation, target, sessionSlug, canonicalInstance, conversationId, launchId, repository,
      effectiveCwd, runtime: op.runtimeProfile, host: op.resolvedHost,
      trustEligibility: HUMAN_INTENT_TRUST_ELIGIBILITY_NOTICE, replacementIntent, replacementDisclosure, summary }) });
}
export async function requestOwnerConfirmation(opRaw: unknown, polRaw: unknown, agent: unknown,
  deps?: unknown): Promise<Res> {
  const op = parseOp(opRaw);
  if (!op) return bad("invalid_request", null);
  const [dig, p, d] = [opDigest(op), parsePolicy(polRaw), parseDeps(deps)];
  if (!p || !d || typeof agent !== "function") return bad("invalid_request", dig);
  const pre = p.plat !== LINUX ? fail("unsupported_platform", "unsupported_platform", dig) : chErr(p.ch, dig)
    ?? (!p.bIso || !p.uiIso || p.bUid === p.oUid || p.aUid === p.oUid ? unavail("insufficient_isolation", dig)
      : !p.gui ? unavail("no_graphical_session", dig) : undefined);
  if (pre) return pre;
  const [reqAtR, cidR] = [await call(() => d.now()), await call(() => d.genId())];
  if (!reqAtR.ok || !isUint(reqAtR.v) || !cidR.ok || !isHex64(cidR.v)) return bad("invalid_request", dig);
  const prompt = buildOwnerConfirmationPrompt(op, cidR.v, p.tMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), p.tMs); });
  const raced = await Promise.race([deadline, call(() => (agent as HumanIntentOwnerConfirmationAgent)(prompt))]);
  if (timer !== undefined) clearTimeout(timer);
  if (raced === undefined) return fail("owner_denied", "confirmation_timeout", dig);
  const finAtR = await call(d.now);
  if (!raced.ok || !finAtR.ok || !isUint(finAtR.v) || !isPlain(raced.v)) return bad("agent_error", dig);
  const st = own(raced.v, "status")?.v;
  if (isStr(st) && Object.hasOwn(TERM_MAP, st)) {
    const [t, m] = [closed(raced.v, TERM_KS), TERM_MAP[st as keyof typeof TERM_MAP]];
    return !t || !isStr(t[1]) || !isStr(t[2]) ? bad("agent_error", dig) : t[1] !== prompt.challengeId || t[2] !== dig
      ? bad("binding_mismatch", dig) : fail(m[0], m[1], dig);
  }
  const c = st === "confirmed" ? closed(raced.v, CONF_KS) : undefined;
  if (!c || !isStr(c[1]) || !isStr(c[2]) || !isStr(c[3]) || !isBool(c[4]) || !isBool(c[5]) || !isBool(c[6])
    || !isBool(c[7]) || !isBool(c[8]) || !isUint(c[9]) || !isUint(c[10])) return bad("agent_error", dig);
  return c[1] !== prompt.challengeId || c[2] !== dig ? bad("binding_mismatch", dig)
    : !c[4] || !c[5] || PTY_CH.has(c[3]) ? unavail("pty_input_rejected", dig)
    : c[8] ? unavail("keyring_auth_rejected", dig) : chErr(c[3], dig)
    ?? (c[7] || !c[6] ? unavail("cached_auth_rejected", dig) : c[9] !== p.oUid ? bad("uid_mismatch", dig)
    : c[10] < reqAtR.v || finAtR.v < reqAtR.v || c[10] > finAtR.v ? unavail("stale_confirmation", dig)
    : finAtR.v - reqAtR.v > p.tMs ? fail("owner_denied", "confirmation_timeout", dig)
    : Object.freeze({ ok: true, confirmed: true, operationDigest: dig, challengeId: c[1],
      channel: HUMAN_INTENT_LINUX_PROTECTED_CHANNEL, authenticatedUid: c[9], confirmedAtMs: c[10], prompt }));
}

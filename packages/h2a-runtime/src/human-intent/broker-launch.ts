import { isProxy } from "node:util/types";
import { HUMAN_INTENT_SUPPORTED_PLATFORM as LINUX } from "./broker-peer.js";
import * as P from "./broker-protocol.js";
import { HUMAN_INTENT_GRANT_SCHEMA as GRANT_SCH, type HumanIntentAuthorizationGrant as Grant } from "./broker-state.js";
import * as E from "./eligibility.js";
import * as O from "./operation.js";
export const HUMAN_INTENT_LAUNCH_AUTH_SCHEMA = "h2a.human-intent.broker-launch.v1" as const;
export const HUMAN_INTENT_LAUNCH_REFUSAL_REASONS = ["unsupported_platform", "untrusted_peer", "child_veto",
  "background_veto", "digest_mismatch", "authorization_replayed",
  "broker_failure"] as const satisfies readonly P.HumanIntentBrokerRefusalReason[];
export const HUMAN_INTENT_LAUNCH_DENIAL_DETAILS = ["unsupported_platform", "insufficient_isolation", "invalid_input",
  "child_veto", "background_veto", "not_eligible", "eligibility_mismatch", "uid_mismatch", "authorization_expired",
  "authorization_replayed", "grant_refused", "target_changed", "resolution_failed", "invalid_resolved_operation",
  "launch_failed", "invalid_launch_result", "clock_regression", "store_error"] as const;
export type HumanIntentLaunchRefusalReason = (typeof HUMAN_INTENT_LAUNCH_REFUSAL_REASONS)[number];
export type HumanIntentLaunchDenialDetail = (typeof HUMAN_INTENT_LAUNCH_DENIAL_DETAILS)[number];
type R = HumanIntentLaunchRefusalReason;
type D = HumanIntentLaunchDenialDetail;
type Op = O.HumanIntentOperationRecord;
type OpF = O.HumanIntentOperationField;
export type HumanIntentBrokerLaunchPolicy = Readonly<{ platform: string; brokerIsolated: boolean; brokerUid: number;
  ownerUid: number }>;
export type HumanIntentBrokerLaunchRequest = Readonly<{ boundOperation: Op; nonce: string; ownerUid: number;
  eligibility: E.HumanIntentEligibilityInput }>;
export type HumanIntentLaunchExecutionRequest = Readonly<{ schema: typeof HUMAN_INTENT_LAUNCH_AUTH_SCHEMA; operation:
  Op; operationDigest: string; grant: Grant; ownerUid: number; consumedAtMs: number; sessionClass: "human" }>;
type LReq = HumanIntentLaunchExecutionRequest;
export type HumanIntentLaunchIncarnation = Readonly<{ pid: number; startTimeTicks: number; launchedAtMs: number }>;
export type HumanIntentLaunchExecutionResult = Readonly<({ ok: true } & HumanIntentLaunchIncarnation)
  | { ok: false; error?: string }>;
export type HumanIntentGrantConsumer = Readonly<{ consume: (input: unknown) => Promise<unknown> | unknown }>;
export type HumanIntentBrokerLaunchDeps = Readonly<{ store: HumanIntentGrantConsumer; resolveFinalOperation: () =>
  Promise<unknown> | unknown; launch: (req: LReq) => Promise<unknown> | unknown; monotonicNowMs?: () => number }>;
export type HumanIntentBindingVerificationResult = Readonly< | { ok: true; operation: Op; operationDigest: string }
  | { ok: false; reason: "digest_mismatch" | "broker_failure";
    detail: "target_changed" | "invalid_input" | "invalid_resolved_operation"; boundDigest: string | null;
    resolvedDigest: string | null; changedFields: readonly OpF[] }>;
export type HumanIntentBrokerLaunchResult = Readonly< | { ok: true; authorized: true; status: "authorized";
  sessionClass: "human"; grantBurned: true; operation: Op; operationDigest: string; grant: Grant; consumedAtMs: number;
  launch: HumanIntentLaunchIncarnation } | { ok: false; authorized: false; status: "expired";
  reason: "authorization_expired"; detail: "authorization_expired"; grantBurned: true; requiresNewConfirmation: true;
  operationDigest: string; expiredAtMs: number; changedFields: readonly [];
  response: P.HumanIntentBrokerExpiredResponse } | { ok: false; authorized: false; status: "refused"; reason: R;
  detail: D; grantBurned: boolean; requiresNewConfirmation: boolean; operationDigest: string | null;
  changedFields: readonly OpF[]; response: P.HumanIntentBrokerRefusedResponse }>;
type LRes = HumanIntentBrokerLaunchResult;
const [frz, EMPTY, BG, SCH, HEX, DIG, REF_SET, BURN_D, G_KS, REF_MAP] = [Object.freeze, Object.freeze([] as const),
  { ok: false, authorized: false, sessionClass: "background" } as const, HUMAN_INTENT_LAUNCH_AUTH_SCHEMA,
  /^[0-9a-f]{64}$/, /^sha256:[0-9a-f]{64}$/, new Set<string>(HUMAN_INTENT_LAUNCH_REFUSAL_REASONS),
  new Set<unknown>(["digest_mismatch", "uid_mismatch", "clock_regression", "corrupt_state"]),
  "schema bootId nonce operationDigest ownerUid issuedAtMs expiresAtMs",
  { authorization_replayed: "authorization_replayed", digest_mismatch: "target_changed",
    untrusted_peer: "uid_mismatch", unsupported_platform: "unsupported_platform" } as Record<string, D>] as const;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !isProxy(v)
  && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const own = (o: object, k: string, d = Object.getOwnPropertyDescriptor(o, k)) =>
  d && Object.hasOwn(d, "value") && d.enumerable ? { v: d.value } : undefined;
const closed = (o: unknown, s: string, ks = s.split(" ")) => isPlain(o) && Reflect.ownKeys(o).length === ks.length
  && ks.every((k) => own(o, k)) ? ks.map((k) => own(o, k)!.v) : [];
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isMon = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isRe = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);
const call = <T>(fn: () => Promise<T> | T) => Promise.resolve().then(fn)
  .then((v) => ({ ok: true as const, v }), () => ({ ok: false as const }));
const failElig = (e: E.HumanIntentDecision, dig: string, burn: boolean,
  v: E.HumanIntentVetoReason = e.vetoes.includes("child_veto") ? "child_veto" : "background_veto"): LRes =>
  (e.vetoed ? refuse(v, v, dig, burn) : bf("not_eligible", dig, burn));
const refuse = (reason: R, detail: D, dig: string | null, grantBurned: boolean, changedFields: readonly OpF[] = EMPTY)
  : LRes => frz({ ...BG, status: "refused", reason, detail, grantBurned, operationDigest: dig, changedFields,
  response: P.createBrokerRefusedResponse(reason, dig),
  requiresNewConfirmation: reason !== "untrusted_peer" && (grantBurned || reason === "authorization_replayed") });
const bf = (d: D, dig: string | null, burn: boolean): LRes => refuse("broker_failure", d, dig, burn);
const expired = (dig: string, expiredAtMs: number): LRes => frz({ ...BG, status: "expired",
  reason: "authorization_expired", detail: "authorization_expired", grantBurned: true, requiresNewConfirmation: true,
  operationDigest: dig, expiredAtMs, changedFields: EMPTY, response: P.createBrokerExpiredResponse(dig, expiredAtMs) });
const parseGrant = (raw: unknown, [s, b, n, d, u, i, e] = closed(raw, G_KS)): Grant | undefined => s === GRANT_SCH
  && isRe(b, HEX) && isRe(n, HEX) && isRe(d, DIG) && isUint(u) && isUint(i) && isUint(e) && e > i
  && e - i <= P.HUMAN_INTENT_MAX_AUTH_TTL_MS ? frz({ schema: s, bootId: b, nonce: n, operationDigest: d, ownerUid: u,
  issuedAtMs: i, expiresAtMs: e }) : undefined;
export function verifyFinalOperationBinding(bRaw: unknown, rRaw: unknown): HumanIntentBindingVerificationResult {
  const [bound, resolved] = [O.parseHumanIntentOperation(bRaw), O.parseHumanIntentOperation(rRaw)];
  const bDig = bound ? O.computeHumanIntentOperationDigest(bound) : null;
  if (!bound || !bDig || !resolved) return frz({ ok: false, reason: "broker_failure", boundDigest: bDig,
    detail: bound ? "invalid_resolved_operation" : "invalid_input", resolvedDigest: null, changedFields: EMPTY });
  const [rDig, ch] = [O.computeHumanIntentOperationDigest(resolved),
    O.HUMAN_INTENT_OPERATION_FIELDS.filter((f) => bound[f] !== resolved[f])];
  return rDig !== bDig || ch.length > 0 ? frz({ ok: false, reason: "digest_mismatch", detail: "target_changed",
    boundDigest: bDig, resolvedDigest: rDig, changedFields: frz(ch) })
    : frz({ ok: true, operation: resolved, operationDigest: rDig }); }
export async function authorizeBrokerLaunch(reqRaw: unknown, polRaw: unknown, depsRaw: unknown): Promise<LRes> {
  const [bRaw, nonce, reqUid, eligRaw] = closed(reqRaw, "boundOperation nonce ownerUid eligibility");
  const [plat, bIso, bUid, oUid] = closed(polRaw, "platform brokerIsolated brokerUid ownerUid");
  const dSec = closed(depsRaw, "store resolveFinalOperation launch monotonicNowMs");
  const [storeRaw, resolveFn, launchFn, mFnRaw] = dSec.length ? dSec
    : [...closed(depsRaw, "store resolveFinalOperation launch"), undefined];
  const [bound, cFn, mFn] = [O.parseHumanIntentOperation(bRaw), isPlain(storeRaw) ? own(storeRaw, "consume")?.v : null,
    (mFnRaw === undefined ? () => performance.now() : mFnRaw) as () => number];
  const dig = bound ? O.computeHumanIntentOperationDigest(bound) : null;
  if (!bound || !dig || !isRe(nonce, HEX) || !isUint(reqUid) || typeof plat !== "string" || typeof bIso !== "boolean"
    || !isUint(bUid) || !isUint(oUid) || typeof cFn !== "function" || typeof resolveFn !== "function"
    || typeof launchFn !== "function" || typeof mFn !== "function") return bf("invalid_input", dig, false);
  const pre = plat !== LINUX ? refuse("unsupported_platform", "unsupported_platform", dig, false)
    : !bIso || bUid === oUid ? bf("insufficient_isolation", dig, false)
    : reqUid !== oUid ? refuse("untrusted_peer", "uid_mismatch", null, false) : undefined;
  if (pre) return pre;
  const elig = E.evaluateHumanIntentEligibility(eligRaw);
  if (!elig.eligibleForAuthorization) return failElig(elig, dig, false);
  if (own(eligRaw as object, "operation")?.v !== bound.operation || own(eligRaw as object, "attachmentMode")
    ?.v !== bound.attachmentMode) return refuse("digest_mismatch", "eligibility_mismatch", dig, false);
  const cRes = await call(() => (cFn as (i: unknown) => unknown).call(storeRaw, { nonce, operationDigest: dig,
    ownerUid: reqUid }));
  if (!cRes.ok || !isPlain(cRes.v)) return bf("store_error", dig, false);
  const [st, cOk, r, expAt] = ["status", "ok", "reason", "expiredAtMs"].map((k) => own(cRes.v as object, k)?.v);
  if (st === "expired" || st === "refused") return st === "expired" && cOk === false && isUint(expAt)
    ? expired(dig, expAt) : st === "refused" && cOk === false && typeof r === "string" && REF_SET.has(r)
      ? refuse(r as R, REF_MAP[r] ?? "grant_refused", r === "untrusted_peer" ? null : dig,
        BURN_D.has(own(cRes.v, "detail")?.v)) : bf("store_error", dig, false);
  const [cAt, g] = st === "consumed" && cOk === true
    ? [own(cRes.v, "consumedAtMs")?.v, parseGrant(own(cRes.v, "grant")?.v)] : [undefined, undefined];
  if (!isUint(cAt) || !g || g.nonce !== nonce) return bf("store_error", dig, st === "consumed");
  const gErr = g.ownerUid !== reqUid ? refuse("untrusted_peer", "uid_mismatch", null, true) : g.operationDigest !==
    dig ? refuse("digest_mismatch", "target_changed", dig, true) : cAt < g.issuedAtMs ?
    bf("clock_regression", dig, true) : cAt >= g.expiresAtMs ? expired(dig, g.expiresAtMs) : undefined;
  if (gErr) return gErr;
  const [m0, rRes] = [await call(() => mFn()), await call(() => (resolveFn as () => unknown)())];
  const bind = rRes.ok ? verifyFinalOperationBinding(bound, rRes.v) : null;
  if (!bind?.ok) return bind ? refuse(bind.reason, bind.detail, dig, true, bind.changedFields)
    : bf("resolution_failed", dig, true);
  const [cls, m1] = [E.classifyHumanIntent({ ...(eligRaw as Record<string, unknown>), expectedOperationDigest: dig,
    authorization: { status: "authorized", operationDigest: g.operationDigest } }), await call(() => mFn())];
  if (cls.sessionClass !== "human") return failElig(cls, dig, true);
  if (m0.ok && m1.ok && isMon(m0.v) && isMon(m1.v) && m1.v - m0.v >= g.expiresAtMs - cAt)
    return expired(dig, g.expiresAtMs);
  if (!m0.ok || !m1.ok || !isMon(m0.v) || !isMon(m1.v) || m1.v < m0.v) return bf("clock_regression", dig, true);
  const lRes = await call(() => (launchFn as (req: LReq) => unknown)(frz({ schema: SCH, operation: bind.operation,
    operationDigest: dig, grant: g, ownerUid: reqUid, consumedAtMs: cAt, sessionClass: "human" })));
  if (!lRes.ok || (isPlain(lRes.v) && own(lRes.v, "ok")?.v === false)) return bf(!lRes.ok
    || Reflect.ownKeys(lRes.v as object).length === 1 || (Reflect.ownKeys(lRes.v as object).length === 2
    && typeof own(lRes.v as object, "error")?.v === "string") ? "launch_failed" : "invalid_launch_result", dig, true);
  const [lOk, pid, ticks, lAt] = closed(lRes.v, "ok pid startTimeTicks launchedAtMs");
  return lOk !== true || !isUint(pid) || pid <= 0 || !isUint(ticks) || !isUint(lAt) ? bf("invalid_launch_result",
    dig, true) : lAt < cAt ? bf("clock_regression", dig, true) : lAt >= g.expiresAtMs ? expired(dig,
    g.expiresAtMs) : frz({ ok: true, authorized: true, status: "authorized", sessionClass: "human",
    grantBurned: true, operation: bind.operation, operationDigest: bind.operationDigest, grant: g, consumedAtMs: cAt,
    launch: frz({ pid, startTimeTicks: ticks, launchedAtMs: lAt }) }); }

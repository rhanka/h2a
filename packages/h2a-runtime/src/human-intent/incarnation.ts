import * as C from "node:crypto";
import { isProxy } from "node:util/types";
import { HUMAN_INTENT_SUPPORTED_PLATFORM as LINUX } from "./broker-peer.js";
import { HUMAN_INTENT_DEFAULT_AUTH_TTL_MS as MAX_TTL, HUMAN_INTENT_GRANT_SCHEMA as G_SCH,
  type HumanIntentAuthorizationGrant as Grant } from "./broker-state.js";
import * as O from "./operation.js";
export const HUMAN_INTENT_RECEIPT_SCHEMA = "h2a.human-intent.launch-receipt.v1" as const;
export const HUMAN_INTENT_RECEIPT_SESSION_FIELDS = ["machineId", "repositoryBinding", "workspaceId",
  "canonicalInstance", "sessionSlug", "conversationId", "launchId", "pid"] as const;
export type HumanIntentReceiptSessionField = (typeof HUMAN_INTENT_RECEIPT_SESSION_FIELDS)[number];
type Op = O.HumanIntentOperationRecord;
type Sess = Pick<Op, Exclude<HumanIntentReceiptSessionField, "pid">>;
export type HumanIntentIncarnationPolicy = Readonly<{ platform: string; brokerIsolated: boolean; brokerUid: number;
  ownerUid: number }>;
export type HumanIntentProcessObservation = Readonly<{ alive: false } | { alive: true; pid: number; uid: number;
  startTimeTicks: number; kernelBootId: string; pidNamespaceId: string }>;
export type HumanIntentSigningKeyPair = Readonly<{ privateKeyPem: string; publicKeyPem: string }>;
export type HumanIntentIncarnationDeps = Readonly<{ nowMs?: () => number; observeProcess?: (pid: number) => unknown;
  signingKeyPair?: HumanIntentSigningKeyPair }>;
export type HumanIntentLaunchReceipt = Readonly<Sess & Pick<Op, "operation" | "runtimeProfile" | "resolvedHost"> & {
  schema: typeof HUMAN_INTENT_RECEIPT_SCHEMA; receiptId: string; brokerBootId: string; grantNonce: string;
  operationDigest: string; ownerUid: number; pid: number; startTimeTicks: number; kernelBootId: string;
  pidNamespaceId: string; launchedAtMs: number; issuedAtMs: number; signature: string }>;
export type HumanIntentRecordReceiptInput = Readonly<{ operation: Op; operationDigest: string; grant: Grant;
  consumedAtMs: number; launch: Readonly<{ pid: number; startTimeTicks: number; launchedAtMs: number }> }>;
export type HumanIntentReceiptVerifyQuery = Readonly<Sess & { receiptId: string; ownerUid: number; pid: number }>;
type R = HumanIntentLaunchReceipt;
const [frz, EMPTY, BG, DEAD, SCH, HEX, DIG, UUID, NUMS, S_F, D_KS, PAY_KS] = [Object.freeze, Object.freeze([] as const),
  { ok: false as const, sessionClass: "background" as const }, Object.freeze({ alive: false as const }),
  HUMAN_INTENT_RECEIPT_SCHEMA, /^[0-9a-f]{64}$/, /^sha256:[0-9a-f]{64}$/,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, /^\d{1,32}$/, HUMAN_INTENT_RECEIPT_SESSION_FIELDS,
  ["nowMs", "observeProcess", "signingKeyPair"], ["schema", "receiptId", "brokerBootId", "grantNonce",
    "operationDigest", "ownerUid", ...HUMAN_INTENT_RECEIPT_SESSION_FIELDS, "operation", "runtimeProfile",
    "resolvedHost", "startTimeTicks", "kernelBootId", "pidNamespaceId", "launchedAtMs", "issuedAtMs"]];
const [ok, isPlain, own, isU, isRe, isTok] = [<T extends object>(v: T) => frz({ ok: true as const, ...v }),
  (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !isProxy(v) && !Array.isArray(v)
    && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null), (o: object, k: string,
    d = Object.getOwnPropertyDescriptor(o, k)) => d && Object.hasOwn(d, "value") && d.enumerable ? { v: d.value }
    : undefined, (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0,
  (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v), (v: unknown, m = 256): v is string =>
    typeof v === "string" && v.length > 0 && v.length <= m && v.trim() === v && !/[\x00-\x1f\x7f]/.test(v)];
const [closed, isNT, isSess, mkId, sigBuf, isAuto] = [(o: unknown, ks: string | readonly string[], a = typeof ks ===
  "string" ? ks.split(" ") : ks) => isPlain(o) && Reflect.ownKeys(o).length === a.length && a.every((k) => own(o, k))
  ? a.map((k) => own(o, k)!.v) : [], (v: unknown, m = 256): v is string | null => v === null || isTok(v, m),
  (s: readonly unknown[]) => [s[0], s[2], s[3], s[4], s[6]].every((x) => isTok(x)) && isNT(s[1], 512) && isNT(s[5])
    && isU(s[7]) && s[7] > 0, (n: string) => C.createHash("sha256").update(`h2a.human-intent.receipt-id.v1:${n}`)
    .digest("hex"), (p: Record<string, unknown>) => Buffer.from(JSON.stringify([SCH, ...PAY_KS.map((k) => p[k])])),
  (e: string | null) => e === "process_exited" || e === "pid_reused" || e === "boot_mismatch"];
function safe<T>(fn: () => T): { ok: true; v: T } | { ok: false } {
  try {
    return { ok: true, v: fn() };
  } catch {
    return { ok: false };
  }
}
const parseObs = (r: unknown): HumanIntentProcessObservation | undefined => isPlain(r) && Reflect.ownKeys(r).length
  === 1 && own(r, "alive")?.v === false ? DEAD : (([a, p, u, s, b, n]) => a === true && isU(p) && p > 0 && isU(u)
  && isU(s) && isRe(b, UUID) && isRe(n, NUMS) ? frz({ alive: true, pid: p, uid: u, startTimeTicks: s, kernelBootId: b,
    pidNamespaceId: n }) : undefined)(closed(r, "alive pid uid startTimeTicks kernelBootId pidNamespaceId"));
const parseRcpt = (raw: unknown, v = closed(raw, [...PAY_KS, "signature"])) => !v.length || v[0] !== SCH || ![v[1],
  v[2], v[3]].every((x) => isRe(x, HEX)) || v[1] !== mkId(v[3] as string) || !isRe(v[4], DIG) || ![v[5], v[17], v[20],
  v[21]].every(isU) || (v[21] as number) < (v[20] as number) || !isSess(v.slice(6, 14)) || ![v[14], v[15], v[16]]
  .every((x) => isTok(x)) || !isRe(v[18], UUID) || !isRe(v[19], NUMS) || (v[14] === "resume" && (v[11] === null || v[7]
  === null)) || !isRe(v[22], /^[0-9a-f]{128}$/) ? undefined : (frz(Object.fromEntries([...PAY_KS, "signature"]
  .map((k, i) => [k, v[i]]))) as unknown as R);
export const verifyLaunchReceiptSignature = (raw: unknown, pubPem: unknown) => ((pk) => !pk?.ok || pk.v
  .asymmetricKeyType !== "ed25519" ? frz({ ok: false as const, detail: "invalid_keypair" }) : ((rc) => !rc ? frz({
  ok: false as const, detail: isPlain(raw) ? "corrupt_receipt" : "invalid_input" }) : ((v) => v.ok && v.v ? ok({
  receipt: rc }) : frz({ ok: false as const, detail: "invalid_signature" }))(safe(() => C.verify(null, sigBuf(rc), pk.v,
  Buffer.from(rc.signature, "hex")))))(parseRcpt(raw)))(typeof pubPem === "string" && pubPem ? safe(() =>
  C.createPublicKey(pubPem)) : null);
const parseKeys = (raw: unknown) => raw === undefined ? ((g) => ({ priv: g.privateKey, pub: g.publicKey, pubPem:
  g.publicKey.export({ type: "spki", format: "pem" }).toString() }))(C.generateKeyPairSync("ed25519")) : (([pr, pu]) =>
  typeof pr === "string" && typeof pu === "string" ? ((r) => (r.ok ? r.v : null))(safe(() => ((a, b, m) => a
    .asymmetricKeyType === "ed25519" && b.asymmetricKeyType === "ed25519" && C.verify(null, m, b, C.sign(null, m, a))
    ? { priv: a, pub: b, pubPem: pu } : null)(C.createPrivateKey(pr), C.createPublicKey(pu), Buffer.from(SCH))))
  : null)(closed(raw, "privateKeyPem publicKeyPem"));
export function openIncarnationStore(polRaw: unknown, depsRaw?: unknown) {
  const [[plat, bIso, bUid, oUid], [nowFn, obsFn, kpRaw], dOk] = [closed(polRaw, "platform brokerIsolated brokerUid "
    + "ownerUid"), isPlain(depsRaw) ? D_KS.map((k) => own(depsRaw, k)?.v) : [], depsRaw === undefined || (isPlain(
    depsRaw) && Reflect.ownKeys(depsRaw).every((k) => typeof k === "string" && D_KS.includes(k) && own(depsRaw, k)))];
  const bad = !dOk || typeof plat !== "string" || typeof bIso !== "boolean" || !isU(bUid) || !isU(oUid) || (nowFn !==
    undefined && typeof nowFn !== "function") || (obsFn !== undefined && typeof obsFn !== "function");
  const keys = !bad && plat === LINUX && bIso && bUid !== oUid ? parseKeys(kpRaw) : null;
  if (bad || plat !== LINUX || !bIso || bUid === oUid || !keys) return frz({ ...BG, reason: !bad && plat !== LINUX
    ? ("unsupported_platform" as const) : ("broker_failure" as const), detail: bad ? "invalid_input" : plat !== LINUX
    ? "unsupported_platform" : !bIso || bUid === oUid ? "insufficient_isolation" : "invalid_keypair" });
  const [active, revoked, getNow, getObs, fR, fV] = [new Map<string, R>(), new Map<string, { readonly reason: string;
    readonly revokedAtMs: number }>(), (nowFn as () => unknown) ?? (() => Date.now()), (obsFn as (p: number) => unknown)
    ?? (() => DEAD), (detail: string) => frz({ ...BG, status: "refused" as const, detail }), (detail: string, rev =
    false, mf: readonly HumanIntentReceiptSessionField[] = EMPTY) => frz({ ...BG, valid: false as const, status: rev
      ? ("revoked" as const) : ("refused" as const), detail, revoked: rev, mismatchedFields: mf })];
  const evalLive = (rc: R) => ((o) => !o || (o.alive && o.pid !== rc.pid) ? "process_observation_failed" : !o.alive
    ? "process_exited" : o.kernelBootId !== rc.kernelBootId ? "boot_mismatch" : o.pidNamespaceId !== rc.pidNamespaceId
    ? "pid_namespace_mismatch" : o.startTimeTicks !== rc.startTimeTicks || o.uid !== rc.ownerUid ? "pid_reused" : null)(
    ((r) => (r.ok ? parseObs(r.v) : undefined))(safe(() => getObs(rc.pid))));
  const doRev = (id: string, r: string) => ((ex) => ex ? ok({ reason: ex.reason, at: ex.revokedAtMs, dup: true }) : (
    (n) => n.ok && isU(n.v) ? (revoked.set(id, frz({ reason: r, revokedAtMs: n.v })), active.delete(id), ok({ reason: r,
      at: n.v, dup: false })) : { ok: false as const, err: "invalid_input" })(safe(getNow)))(revoked.get(id));
  const record = async (raw: unknown) => (([o, dig, g, cAt, l]) => {
    const [op, [gs, gb, gn, gd, u, i, e], [pid, t, la], nR] = [O.parseHumanIntentOperation(o), closed(g, "schema "
      + "bootId nonce operationDigest ownerUid issuedAtMs expiresAtMs"), closed(l, "pid startTimeTicks launchedAtMs"),
      safe(getNow)];
    const pre = !op || !isRe(dig, DIG) || gs !== G_SCH || ![gb, gn].every((x) => isRe(x, HEX)) || !isRe(gd, DIG)
      || ![u, i, e, cAt, t, la].every(isU) || (e as number) <= (i as number) || (e as number) - (i as number) > MAX_TTL
      || !isU(pid) || pid <= 0 ? "invalid_input" : dig !== O.computeHumanIntentOperationDigest(op) || gd !== dig
      ? "digest_mismatch" : u !== oUid ? "uid_mismatch" : (cAt as number) >= (e as number) || !nR.ok || !isU(nR.v)
      ? "invalid_input" : (cAt as number) < (i as number) || (la as number) < (cAt as number) || nR.v < (la as number)
      ? "clock_regression" : "";
    if (pre || !op || !nR.ok || !isU(nR.v)) return fR(pre || "invalid_input");
    const [id, obs] = [mkId(gn as string), ((r) => (r.ok ? parseObs(r.v) : undefined))(safe(() => getObs(pid)))];
    const oE = revoked.has(id) || active.has(id) ? "duplicate_receipt" : !obs || (obs.alive && obs.pid !== pid)
      ? "process_observation_failed" : !obs.alive ? "process_exited" : obs.startTimeTicks !== t || obs.uid !== oUid
      ? "pid_reused" : [...active.values()].some((r) => (r.pid === pid && r.startTimeTicks === t)
        || r.launchId === op.launchId) ? "duplicate_incarnation" : "";
    return oE || !obs?.alive ? fR(oE || "process_exited") : ((s: Record<string, unknown>) => ((rc) => (active.set(id,
      rc), ok({ status: "recorded" as const, sessionClass: "human" as const, receipt: rc })))(frz({ ...Object
      .fromEntries(PAY_KS.map((k) => [k, s[k]])), signature: C.sign(null, sigBuf(s), keys.priv).toString("hex") }) as
      unknown as R))({ ...op, schema: SCH, receiptId: id, brokerBootId: gb, grantNonce: gn, operationDigest: dig,
      ownerUid: oUid, pid, startTimeTicks: t, kernelBootId: obs.kernelBootId, pidNamespaceId: obs.pidNamespaceId,
      launchedAtMs: la, issuedAtMs: nR.v });
  })(closed(raw, "operation operationDigest grant consumedAtMs launch"));
  const verify = async (raw: unknown) => (([id, u, ...sv]) => ((okQ, sId) => ((rc) => !rc ? fV(!okQ ? "invalid_input"
    : u !== oUid ? "uid_mismatch" : revoked.has(sId) ? "receipt_revoked" : "missing_receipt", okQ && u === oUid
    && revoked.has(sId)) : ((sOk, le) => !sOk || rc.ownerUid !== u ? fV(sOk ? "uid_mismatch" : "invalid_signature")
    : le ? (isAuto(le) ? ((w) => (w.ok ? fV(le, true) : fV(w.err)))(doRev(sId, le)) : fV(le)) : ((mf) => mf.length
      ? fV("session_mismatch", false, frz(mf)) : ok({ valid: true as const, status: "valid" as const, sessionClass:
        "human" as const, receipt: rc }))(S_F.filter((f, i) => rc[f] !== sv[i])))(C.verify(null, sigBuf(rc), keys.pub,
    Buffer.from(rc.signature, "hex")), evalLive(rc)))(okQ && u === oUid && !revoked.has(sId) ? active.get(sId)
    : undefined))(isRe(id, HEX) && isU(u) && isSess(sv), id as string))(closed(raw, ["receiptId", "ownerUid", ...S_F]));
  const revoke = async (raw: unknown) => (([id, r]) => !isRe(id, HEX) || typeof r !== "string" || !["process_exited",
    "explicit_revocation", "broker_shutdown"].includes(r) ? fR("invalid_input") : !revoked.has(id) && !active.has(id)
    ? fR("missing_receipt") : ((w) => w.ok ? ok({ status: "revoked" as const, receiptId: id, reason: w.reason,
      revokedAtMs: w.at, alreadyRevoked: w.dup }) : fR(w.err))(doRev(id, r)))(closed(raw, "receiptId reason"));
  const reconcile = async () => (([es, rIds]) => ((err) => err ? fR(err) : ok({ checkedCount: es.length, revokedCount:
    rIds.length, revokedReceiptIds: frz(rIds) }))(es.reduce<string | undefined>((a, [id, rc]) => a ?? ((le) => (
    isAuto(le) ? ((w) => (w.ok ? (rIds.push(id), undefined) : w.err))(doRev(id, le!)) : undefined))(evalLive(rc)),
    undefined)))([[...active.entries()], [] as string[]] as const);
  return ok({ store: frz({ publicKeyPem: keys.pubPem, record, verify, revoke, reconcile }) });
}

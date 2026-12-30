import { randomBytes } from "node:crypto"; import * as fs from "node:fs"; import { isProxy } from "node:util/types";
import { HUMAN_INTENT_SUPPORTED_PLATFORM as LINUX } from "./broker-peer.js";
import * as P from "./broker-protocol.js";
export const HUMAN_INTENT_GRANT_SCHEMA = "h2a.human-intent.broker-grant.v1" as const;
export const HUMAN_INTENT_STATE_DIR_MODE = 0o700 as const; export const HUMAN_INTENT_STATE_FILE_MODE = 0o600 as const;
export const HUMAN_INTENT_DEFAULT_AUTH_TTL_MS = P.HUMAN_INTENT_MAX_AUTH_TTL_MS;
export const HUMAN_INTENT_STATE_REFUSAL_REASONS = ["unsupported_platform", "authorization_replayed",
  "digest_mismatch", "untrusted_peer", "broker_failure"] as const satisfies readonly P.HumanIntentBrokerRefusalReason[];
export const HUMAN_INTENT_STATE_DENIAL_DETAILS = ["unsupported_platform", "insufficient_isolation",
  "insecure_state_root", "insecure_permissions", "insecure_ownership", "symlink_rejected", "invalid_input",
  "duplicate_nonce", "already_consumed", "unknown_nonce", "invalidated_by_restart", "authorization_expired",
  "digest_mismatch", "uid_mismatch", "clock_regression", "corrupt_state", "state_io_error"] as const;
export type HumanIntentStateRefusalReason = (typeof HUMAN_INTENT_STATE_REFUSAL_REASONS)[number];
export type HumanIntentStateDenialDetail = (typeof HUMAN_INTENT_STATE_DENIAL_DETAILS)[number];
type R = HumanIntentStateRefusalReason; type D = HumanIntentStateDenialDetail;
export type HumanIntentBrokerStatePolicy = Readonly<{ platform: string; brokerIsolated: boolean; brokerUid: number;
  ownerUid: number; stateRoot: string; ttlMs: number }>;
export type HumanIntentBrokerStateDeps = Readonly<{ nowMs?: () => number; monotonicNowMs?: () => number;
  createNonce?: () => string; createBootId?: () => string }>;
export type HumanIntentAuthorizationGrant = Readonly<{ schema: typeof HUMAN_INTENT_GRANT_SCHEMA; bootId: string;
  nonce: string; operationDigest: string; ownerUid: number; issuedAtMs: number; expiresAtMs: number }>;
type RefOp = Readonly<{ ok: false; status: "refused"; sessionClass: "background"; reason: R; detail: D;
  response: P.HumanIntentBrokerRefusedResponse }>; export type HumanIntentBrokerIssueResult = RefOp | Readonly<{
  ok: true; status: "issued"; grant: HumanIntentAuthorizationGrant; response: P.HumanIntentBrokerApprovedResponse }>;
export type HumanIntentBrokerConsumeResult = RefOp | Readonly<{ ok: true; status: "consumed";
  grant: HumanIntentAuthorizationGrant; consumedAtMs: number }> | Readonly<{ ok: false; status: "expired";
  sessionClass: "background"; reason: "authorization_expired"; detail: "authorization_expired"; expiredAtMs: number;
  response: P.HumanIntentBrokerExpiredResponse }>;
export type HumanIntentBrokerStateStore = Readonly<{ bootId: string; stateRoot: string; invalidatedPendingCount: number;
  issue: (i: unknown) => Promise<HumanIntentBrokerIssueResult>;
  consume: (i: unknown) => Promise<HumanIntentBrokerConsumeResult> }>;
export type HumanIntentBrokerStateOpenResult = Readonly<{ ok: true; store: HumanIntentBrokerStateStore }
  | { ok: false; sessionClass: "background"; reason: R; detail: D }>;
const [frz, mkA, mkE, mkR, ls, rd, wr, sy, SCH, BG, MAX, RST, REP, EXP, DM, UP, DN, HEX, HJ, DIG, R_RE, O_R, O_W, P_KS,
  G_KS, D_N, D_H, D_M, SIE, INV] = [Object.freeze, P.createBrokerApprovedResponse, P.createBrokerExpiredResponse,
  P.createBrokerRefusedResponse, fs.lstatSync, fs.readFileSync, fs.writeSync, fs.fsyncSync, HUMAN_INTENT_GRANT_SCHEMA,
  { ok: false, sessionClass: "background" } as const, P.HUMAN_INTENT_MAX_AUTH_TTL_MS, "invalidated_by_restart" as const,
  "authorization_replayed" as const, "authorization_expired" as const, "digest_mismatch" as const,
  "untrusted_peer" as const, "duplicate_nonce" as const, /^[0-9a-f]{64}$/, /^[0-9a-f]{64}\.json$/,
  /^sha256:[0-9a-f]{64}$/, /^(?!\/(?:var\/)?tmp(?:\/|$))(?:\/[^/\x00-\x1f\x7f]+)+$/,
  fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY
    | fs.constants.O_NOFOLLOW, "platform brokerIsolated brokerUid ownerUid stateRoot ttlMs",
  "schema bootId nonce operationDigest ownerUid issuedAtMs expiresAtMs", (): unknown => Date.now(),
  (): unknown => randomBytes(32).toString("hex"), (): unknown => performance.now(), "state_io_error" as const,
  "invalid_input" as const] as const;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !isProxy(v)
  && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const own = (o: object, k: string, d = Object.getOwnPropertyDescriptor(o, k)) =>
  d && Object.hasOwn(d, "value") && d.enumerable ? { v: d.value } : undefined;
const closed = (o: unknown, s: string, ks = s.split(" ")) => isPlain(o) && Reflect.ownKeys(o).length === ks.length
  && ks.every((k) => own(o, k)) ? ks.map((k) => own(o, k)!.v) : [];
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isMono = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isRe = (v: unknown, re: RegExp): v is string => typeof v === "string" && re.test(v);
function safe<T>(fn: () => T): { ok: true; v: T } | { ok: false; code?: string } {
  try { return { ok: true, v: fn() }; } catch (e) {
    return { ok: false, ...(e instanceof Error && "code" in e && typeof e.code === "string" ? { code: e.code } : {}) };
  } } const [jp, fo] = [(t: string) => safe(() => JSON.parse(t)),
  (detail: D, reason: R = "broker_failure") => frz({ ...BG, reason, detail } as const)] as const;
const fOp = (detail: D, dig: string | null, reason: R = "broker_failure"): RefOp =>
  frz({ ...BG, status: "refused", reason, detail, response: mkR(reason, dig) });
const sErr = (s: fs.Stats, u: number, d: boolean, lnk = false): D | undefined => s.isSymbolicLink()
  ? "symlink_rejected" : d && !s.isDirectory() ? "insecure_state_root" : !d && (!s.isFile()
  || (lnk ? s.nlink > 2 : s.nlink !== 1) || s.size > 4096) ? "corrupt_state" : s.uid !== u
  ? "insecure_ownership" : (s.mode & 0o7777) !== (d ? 0o700 : 0o600) ? "insecure_permissions" : undefined;
const checkDir = (d: string, u: number, mk: boolean): D | undefined => (([, st, rp]) => !st.ok ? "insecure_state_root"
  : sErr(st.v, u, true) ?? (rp.ok && rp.v === d ? undefined : "symlink_rejected"))([mk && !safe(() => ls(d)).ok
  && safe(() => fs.mkdirSync(d, { mode: 0o700 })), safe(() => ls(d)), safe(() => fs.realpathSync(d))] as const);
const rwFile = (p:string,u:number,d?:string,lnk=false) => { const fd = safe(() => fs.openSync(p, d==null ? O_R : O_W, 0o600));
  if (!fd.ok) return { ok: false as const, code: fd.code, err: (fd.code === "EEXIST" ? DN
    : fd.code === "ELOOP" ? "symlink_rejected" : SIE) as D };
  const err = ((s) => !s.ok ? (SIE as D) : sErr(s.v, u, false, lnk))(safe(() => fs.fstatSync(fd.v)));
  const res = err ? null : safe(() => d == null ? rd(fd.v, "utf8") : `${wr(fd.v, d)}${sy(fd.v)}`);
  if ([safe(() => fs.closeSync(fd.v)), d != null && (err || !res?.ok)][1]) safe(() => fs.unlinkSync(p));
  return !err && res?.ok ? { ok: true as const, v: res.v } : { ok: false as const, err: err ?? (SIE as D) };
}; const parseDeps = (r: unknown, ks = ["nowMs", "createNonce", "createBootId", "monotonicNowMs"]) => r === undefined
  ? [D_N, D_H, D_H, D_M] : isPlain(r) && Reflect.ownKeys(r).every((k) => typeof k === "string" && ks.includes(k)
  && own(r, k)) && ks.every((k) => own(r, k)?.v === undefined || typeof own(r, k)!.v === "function")
  ? ks.map((k, i) => (own(r, k)?.v as () => unknown) ?? [D_N, D_H, D_H, D_M][i]) : null;
export function openBrokerStateStore(polRaw: unknown, depsRaw?: unknown): HumanIntentBrokerStateOpenResult {
  const [[plat, bIso, bUid, oUid, rt, ttl], deps] = [closed(polRaw, P_KS), parseDeps(depsRaw)];
  if (!deps || typeof plat !== "string" || typeof bIso !== "boolean" || !isUint(bUid) || !isUint(oUid)
    || typeof rt !== "string" || !isUint(ttl) || ttl < 1 || ttl > MAX) return fo(INV);
  if (plat !== LINUX) return fo("unsupported_platform", "unsupported_platform");
  if (!bIso || bUid === oUid || rt.length > 4096 || !R_RE.test(rt) || /\/\.{1,2}(\/|$)/.test(rt))
    return fo(!bIso || bUid === oUid ? "insufficient_isolation" : "insecure_state_root");
  const verify = (c: boolean) => checkDir(rt, bUid, c) ?? checkDir(pDir, bUid, c) ?? checkDir(cDir, bUid, c);
  const [pDir, cDir] = [`${rt}/pending`, `${rt}/consumed`]; const [iErr, bR] = [verify(true), safe(deps[2]!)];
  const [bootId, es] = !iErr && bR.ok && isRe(bR.v, HEX) ? [bR.v, safe(() => fs.readdirSync(pDir))] : ["", null];
  if (!es?.ok) return fo(iErr ?? (bootId ? SIE : INV)); const monoIssued = new Map<string, number>();
  const sweepOne = (f: string): D | undefined => {
    const [st, cst] = [safe(() => ls(`${pDir}/${f}`)), safe(() => ls(`${cDir}/${f}`, { throwIfNoEntry: false }))];
    const pE = !st.ok ? SIE : !HJ.test(f) ? "corrupt_state" : sErr(st.v, bUid, false, true);
    if (pE || !st.ok) return pE ?? SIE;
    const unP = (): D | undefined => safe(() => fs.unlinkSync(`${pDir}/${f}`)).ok ? undefined : SIE;
    const mkT = () => rwFile(`${cDir}/${f}`, bUid, JSON.stringify({ outcome: RST, bootId }));
    if (!cst.ok) return SIE; if (cst.v && cst.v.dev === st.v.dev && cst.v.ino === st.v.ino) return unP();
    if (cst.v) { const rd2 = rwFile(`${cDir}/${f}`, bUid); if (!rd2.ok) return rd2.err;
      if (((p) => p.ok && isPlain(p.v) && own(p.v, "outcome")?.v === RST)(jp(rd2.v))) return unP();
      if (!safe(() => fs.unlinkSync(`${cDir}/${f}`)).ok) return SIE; }
    return ((w) => w.ok || w.err === DN ? unP() : w.err)(mkT()); };
  const sw = es.v.reduce<D | undefined>((a, f) => a ?? sweepOne(f), undefined);
  if (sw) return fo(sw); const issue = async (raw: unknown): Promise<HumanIntentBrokerIssueResult> => {
    const [dig, uid] = closed(raw, "operationDigest ownerUid");
    const dE = isRe(dig, DIG) && isUint(uid) ? verify(false) : INV;
    if (!isRe(dig, DIG) || !isUint(uid) || dE || uid !== oUid)
      return fOp(dE ?? "uid_mismatch", isRe(dig, DIG) ? dig : null, dE ? "broker_failure" : UP);
    const [nR, kR, mR] = [safe(deps[0]!), safe(deps[1]!), safe(deps[3]!)];
    if (!nR.ok || !isUint(nR.v) || !kR.ok || !isRe(kR.v, HEX) || !mR.ok || !isMono(mR.v))
    return fOp(INV, dig); const [ex, g] = [safe(() => ls(`${cDir}/${kR.v}.json`, {throwIfNoEntry: false})),
      frz({schema: SCH,bootId,nonce: kR.v,operationDigest: dig,ownerUid: uid,issuedAtMs: nR.v,expiresAtMs:nR.v+ttl})];
    const w = !ex.ok || ex.v ? null : rwFile(`${pDir}/${kR.v}.json`, bUid, JSON.stringify(g));
    return !w?.ok ? fOp(w ? w.err : ex.ok ? DN : SIE, dig)
      : (monoIssued.set(kR.v,mR.v), frz({ok:true,status:"issued",grant:g,response:mkA(dig,kR.v,nR.v,nR.v+ttl)}));
  }; const consume = async (raw: unknown): Promise<HumanIntentBrokerConsumeResult> => {
    const [nc, dig, uid] = closed(raw, "nonce operationDigest ownerUid");
    const dE = isRe(nc, HEX) && isRe(dig, DIG) && isUint(uid) ? verify(false) : INV;
    if (!isRe(nc, HEX) || !isRe(dig, DIG) || !isUint(uid) || dE) return fOp(dE!, isRe(dig, DIG) ? dig : null);
    const [f, lk] = [`${nc}.json`, safe(() => fs.linkSync(`${pDir}/${nc}.json`, `${cDir}/${nc}.json`))];
    if (!lk.ok) return ((t) => !t?.ok ? (t && "code" in t && t.code === "ENOENT" ? fOp("unknown_nonce", dig, REP)
      : fOp(t ? t.err : "state_io_error", dig)) : fOp(((p) => p.ok && isPlain(p.v) && own(p.v, "outcome")?.v === RST)(
      jp(t.v)) ? RST : "already_consumed", dig, REP))(lk.code === "ENOENT" || lk.code === "EEXIST"
      ? rwFile(`${cDir}/${f}`, bUid, undefined, true) : null);
    const [unlk, read] = [safe(() => fs.unlinkSync(`${pDir}/${f}`)), rwFile(`${cDir}/${f}`, bUid)];
    const [s, b, n, d, u, i, e] = unlk.ok && read.ok ? ((r) => (r.ok ? closed(r.v, G_KS) : []))(jp(read.v)) : [];
    const g = s === SCH && isRe(b, HEX) && n === nc && isRe(d, DIG) && isUint(u) && isUint(i) && isUint(e) && e > i
      && e - i <= MAX ? frz({ schema: s, bootId: b, nonce: n, operationDigest: d, ownerUid: u, issuedAtMs: i,
        expiresAtMs: e }) : undefined; const [m0, mR, nR] = [monoIssued.get(nc), safe(deps[3]!), safe(deps[0]!)];
    monoIssued.delete(nc); const el = m0 !== undefined && mR.ok && isMono(mR.v) ? mR.v - m0 : undefined;
    const [past, regr] = [el !== undefined ? g !== undefined && el >= g.expiresAtMs - g.issuedAtMs
      : g !== undefined && nR.ok && isUint(nR.v) && nR.v >= g.expiresAtMs,
      el !== undefined ? el < 0 : g !== undefined && nR.ok && isUint(nR.v) && nR.v < g.issuedAtMs];
    return !unlk.ok ? fOp(SIE, dig) : !read.ok ? fOp(read.err, dig) : !g ? fOp("corrupt_state", dig)
      : g.bootId !== bootId ? fOp(RST, dig, REP) : g.ownerUid !== uid || uid !== oUid ? fOp("uid_mismatch", null, UP)
      : g.operationDigest !== dig ? fOp(DM, dig, DM) : !nR.ok || !isUint(nR.v) || (m0 !== undefined && el === undefined)
        ? fOp(INV, dig) : regr ? fOp("clock_regression", dig) : past
        ? frz({ ...BG, status: "expired", reason: EXP, detail: EXP, expiredAtMs: g.expiresAtMs,
          response: mkE(dig, g.expiresAtMs) }) : frz({ok: true,status: "consumed",grant: g,consumedAtMs: nR.v}); };
  return frz({ok: true,store: frz({bootId,stateRoot: rt,invalidatedPendingCount: es.v.length,issue,consume})}); }

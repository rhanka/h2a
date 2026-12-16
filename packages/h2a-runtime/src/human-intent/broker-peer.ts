import { isProxy } from "node:util/types";
import { createBrokerRefusedResponse as refuse, parseBrokerRequest as parseReq, parseBrokerResponse as parseResp,
  serializeBrokerResponse as serResp, type HumanIntentBrokerRefusalReason as Refusal,
  type HumanIntentBrokerRequest as Req, type HumanIntentBrokerResponse as Resp } from "./broker-protocol.js";
export const HUMAN_INTENT_SUPPORTED_PLATFORM = "linux" as const;
export const HUMAN_INTENT_DEFAULT_MAX_ANCESTRY_DEPTH = 64 as const;
export const HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES = 65_536 as const;
export const HUMAN_INTENT_MANAGED_ROLES = ["none", "child", "background"] as const;
export type HumanIntentManagedRole = (typeof HUMAN_INTENT_MANAGED_ROLES)[number];
export type HumanIntentPeerCredentials = Readonly<{ pid: number; uid: number; gid: number }>;
export type HumanIntentProcessInfo = HumanIntentPeerCredentials & Readonly<{ ppid: number; startTimeTicks: number;
  executablePath: string; cgroupPath: string; hasControllingTty: boolean; managedRole: HumanIntentManagedRole }>;
export type HumanIntentProcessReader = (pid: number) => HumanIntentProcessInfo | null | undefined;
export type HumanIntentPeerPolicy = Readonly<{ platform: string; brokerIsolated: boolean; brokerUid: number;
  allowedOwnerUid: number; allowedOwnerGid: number | null; allowedExecutables: readonly string[];
  childCgroupPrefixes: readonly string[]; backgroundCgroupPrefixes: readonly string[]; maxAncestryDepth: number;
  maxFrameBytes: number }>;
export type HumanIntentVerifiedPeer = HumanIntentPeerCredentials & Readonly<{ startTimeTicks: number;
  executablePath: string; cgroupPath: string; ancestryPids: readonly number[] }>;
type VPeer = HumanIntentVerifiedPeer;
export type HumanIntentPeerVerificationResult = Readonly<
  | { ok: true; peer: VPeer; provenanceChild: false; provenanceBackground: false }
  | { ok: false; reason: Refusal; provenanceChild: boolean; provenanceBackground: boolean }>;
export type HumanIntentBrokerPeerChannel = Readonly<{ peerCredentials: unknown; readProcess: (p: number) => unknown }>;
export type HumanIntentVerifiedRequestHandler = (request: Req, peer: VPeer) => Promise<Resp> | Resp;
export type HumanIntentHandledPeerResult = Readonly<{ response: Resp; frame: string; peer: VPeer | null }>;
export type HumanIntentFrameDecodeResult =
  | Readonly<{ ok: true; value: unknown }> | Readonly<{ ok: false; reason: "malformed_message" }>;
type PeerRes = HumanIntentPeerVerificationResult;
const PROC_KS = "pid ppid uid gid startTimeTicks executablePath cgroupPath hasControllingTty managedRole".split(" ");
const POL_KS = ("platform brokerIsolated brokerUid allowedOwnerUid allowedOwnerGid allowedExecutables "
  + "childCgroupPrefixes backgroundCgroupPrefixes maxAncestryDepth maxFrameBytes").split(" ");
const [UTF8, F_FAIL, REQ_PASS] = [new TextDecoder("utf-8", { fatal: true }),
  Object.freeze({ ok: false as const, reason: "malformed_message" as const }),
  new Set(["unknown_version", "caller_supplied_approval", "digest_mismatch"])] as const;
const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !isProxy(v)
  && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const own = (o: object, k: string, d = Object.getOwnPropertyDescriptor(o, k)) =>
  d !== undefined && Object.hasOwn(d, "value") && d.enumerable ? { v: d.value } : undefined;
const closed = (o: unknown, ks: readonly string[]) => isPlain(o) && Reflect.ownKeys(o).length === ks.length
  && ks.every((k) => own(o, k) !== undefined) ? ks.map((k) => own(o, k)!.v) : undefined;
const isUint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isLim = (v: unknown): v is number => isUint(v) && v >= 256 && v <= 1_048_576;
const isAbs = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4096
  && v.startsWith("/") && !/[\x00-\x1f\x7f]|\/\/|\/\.{1,2}(\/|$)/.test(v) && (v === "/" || !v.endsWith("/"));
const isExe = (v: unknown): v is string => isAbs(v) && v !== "/" && !v.endsWith(" (deleted)");
const isPaths = (v: unknown, req: boolean): v is readonly string[] => typeof v === "object" && v !== null && !isProxy(v)
  && Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype && Reflect.ownKeys(v).length === v.length + 1
  && (!req || v.length > 0) && Array.from({ length: v.length }, (_, i) => i).every((i) => isExe(own(v, String(i))?.v));
const hasCg = (cg: string, ps: readonly string[]) => ps.some((p) => cg === p || cg.startsWith(`${p}/`));
function safe<T>(fn: () => T): { readonly ok: true; readonly v: T } | { readonly ok: false } {
  try {
    return { ok: true, v: fn() };
  } catch {
    return { ok: false };
  }
}
const pFail = (reason: Refusal, child = false, bg = false): PeerRes =>
  Object.freeze({ ok: false, reason, provenanceChild: child, provenanceBackground: bg });
const parseProc = (raw: unknown, exp: number): HumanIntentProcessInfo | undefined => {
  const [pid, ppid, uid, gid, start, exe, cg, tty, role] = closed(raw, PROC_KS) ?? [];
  return pid === exp && isUint(ppid) && (exp === 1 ? ppid === 0 : ppid > 0 && ppid !== exp) && isUint(uid)
    && isUint(gid) && isUint(start) && isExe(exe) && isAbs(cg) && typeof tty === "boolean"
    && typeof role === "string" && (HUMAN_INTENT_MANAGED_ROLES as readonly string[]).includes(role)
    ? { pid, ppid, uid, gid, startTimeTicks: start, executablePath: exe, cgroupPath: cg, hasControllingTty: tty,
      managedRole: role as HumanIntentManagedRole } : undefined;
};
const parsePolicy = (raw: unknown): HumanIntentPeerPolicy | undefined => {
  const [plat, iso, bUid, oUid, oGid, exes, cCg, bCg, depth, maxB] = closed(raw, POL_KS) ?? [];
  return typeof plat === "string" && typeof iso === "boolean" && isUint(bUid) && isUint(oUid)
    && (oGid === null || isUint(oGid)) && isPaths(exes, true) && isPaths(cCg, false) && isPaths(bCg, false)
    && isUint(depth) && depth > 0 && depth <= 256 && isLim(maxB)
    ? { platform: plat, brokerIsolated: iso, brokerUid: bUid, allowedOwnerUid: oUid, allowedOwnerGid: oGid,
      allowedExecutables: [...exes], childCgroupPrefixes: [...cCg], backgroundCgroupPrefixes: [...bCg],
      maxAncestryDepth: depth, maxFrameBytes: maxB } : undefined;
};
export function encodeBrokerFrame(json: string, maxBytes: number = HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES): string {
  if (!isLim(maxBytes) || typeof json !== "string" || json.length === 0 || /[\r\n\0]/.test(json)
    || Buffer.byteLength(json, "utf8") + 1 > maxBytes) throw new RangeError("invalid frame");
  return `${json}\n`;
}
export function decodeBrokerFrame(frame: unknown,
  maxBytes: number = HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES): HumanIntentFrameDecodeResult {
  const run = safe(() => {
    if (!isLim(maxBytes) || (typeof frame === "object" && frame !== null && isProxy(frame))) return undefined;
    const u8 = frame instanceof Uint8Array && frame.byteLength <= maxBytes ? UTF8.decode(frame) : undefined;
    const text = typeof frame === "string" && Buffer.byteLength(frame, "utf8") <= maxBytes ? frame : u8 ?? "";
    const body = text.endsWith("\n") && text.length > 1 ? text.slice(0, -1) : "";
    return body && !/[\r\n\0]/.test(body) ? JSON.parse(body) : undefined;
  });
  return run.ok && run.v !== undefined ? Object.freeze({ ok: true as const, value: run.v }) : F_FAIL;
}
export function verifyBrokerPeer(credentials: unknown, readProcess: unknown, policy: unknown): PeerRes {
  const pol = parsePolicy(policy);
  if (!pol || typeof readProcess !== "function") return pFail("broker_failure");
  if (pol.platform !== HUMAN_INTENT_SUPPORTED_PLATFORM) return pFail("unsupported_platform");
  const [pid, uid, gid] = closed(credentials, ["pid", "uid", "gid"]) ?? [];
  if (!pol.brokerIsolated || !isUint(pid) || pid <= 0 || !isUint(uid) || !isUint(gid) || uid === pol.brokerUid
    || uid !== pol.allowedOwnerUid || (pol.allowedOwnerGid !== null && gid !== pol.allowedOwnerGid))
    return pFail("untrusted_peer");
  const [seen, lineage, reader] = [new Set<number>(), [] as number[], readProcess as HumanIntentProcessReader];
  let [curPid, prev, child, bg, self]: [number, number | null, boolean, boolean, HumanIntentProcessInfo | undefined] =
    [pid, null, false, false, undefined];
  while (lineage.length < pol.maxAncestryDepth) {
    if (seen.has(curPid)) return pFail("untrusted_peer", child, bg);
    seen.add(curPid);
    const r = safe(() => reader(curPid));
    if (!r.ok) return pFail("broker_failure", child, bg);
    const proc = parseProc(r.v, curPid);
    if (!proc || (prev !== null && proc.startTimeTicks > prev)) return pFail("untrusted_peer", child, bg);
    if (!self && (proc.uid !== uid || proc.gid !== gid || !pol.allowedExecutables.includes(proc.executablePath)))
      return pFail("untrusted_peer");
    self = self ?? proc;
    child = child || proc.managedRole === "child" || hasCg(proc.cgroupPath, pol.childCgroupPrefixes);
    bg = bg || (!lineage.length && !proc.hasControllingTty) || proc.managedRole === "background"
      || hasCg(proc.cgroupPath, pol.backgroundCgroupPrefixes);
    lineage.push(curPid);
    if (curPid === 1) break;
    [prev, curPid] = [proc.startTimeTicks, proc.ppid];
  }
  if (!self || lineage[lineage.length - 1] !== 1) return pFail("untrusted_peer", child, bg);
  if (child || bg) return pFail(child ? "child_veto" : "background_veto", child, bg);
  const peer = Object.freeze({ pid, uid, gid, startTimeTicks: self.startTimeTicks, executablePath: self.executablePath,
    cgroupPath: self.cgroupPath, ancestryPids: Object.freeze(lineage) });
  return Object.freeze({ ok: true, peer, provenanceChild: false, provenanceBackground: false });
}
export async function handleBrokerPeerRequest(rawFrame: unknown, channel: unknown, policy: unknown,
  onVerifiedRequest: unknown): Promise<HumanIntentHandledPeerResult> {
  const [pol, ch] = [parsePolicy(policy), closed(channel, ["peerCredentials", "readProcess"])];
  const maxB = pol ? pol.maxFrameBytes : HUMAN_INTENT_DEFAULT_MAX_FRAME_BYTES;
  const out = (response: Resp, peer: VPeer | null = null) =>
    Object.freeze({ response, frame: encodeBrokerFrame(serResp(response), maxB), peer });
  if (!pol || !ch || typeof onVerifiedRequest !== "function") return out(refuse("broker_failure", null));
  const peerRes = verifyBrokerPeer(ch[0], ch[1], pol);
  if (!peerRes.ok && peerRes.reason !== "child_veto" && peerRes.reason !== "background_veto")
    return out(refuse(peerRes.reason, null));
  const parsed = ((d) => (d.ok ? parseReq(d.value) : undefined))(decodeBrokerFrame(rawFrame, maxB));
  if (!peerRes.ok) return out(refuse(peerRes.reason, parsed?.ok ? parsed.value.operationDigest : null));
  if (!parsed?.ok)
    return out(refuse(parsed && REQ_PASS.has(parsed.reason) ? parsed.reason as Refusal : "malformed_request", null));
  const checked = await Promise.resolve().then(() => (onVerifiedRequest as HumanIntentVerifiedRequestHandler)
    (parsed.value, peerRes.peer)).then((v) => parseResp(v, parsed.value.operationDigest), () => undefined);
  const enc = checked?.ok ? safe(() => out(checked.value, peerRes.peer)) : undefined;
  return enc?.ok ? enc.v : out(refuse("broker_failure", parsed.value.operationDigest));
}

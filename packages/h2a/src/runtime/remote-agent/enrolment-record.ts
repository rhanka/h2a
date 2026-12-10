/**
 * E1 (RULING remote-enrol §4, §9): closed local enrolment record and parser.
 * Pure validation only: no persistence (E2), keyring access (E3), network or
 * CLI verb. Unknown field, version, timestamp, scope or endpoint drift refuses.
 */
import { isIsoUtc24Timestamp } from "./trunk-authority.js";
import { isWireNodeId } from "./wire-ids.js";
export const REMOTE_ENROLMENT_SCHEMA = "h2a.remote.enrolment/v1" as const;
export const REMOTE_ENROLMENT_USAGES = ["sessions.observe", "sessions.operate", "artifacts.publish"] as const;
export type RemoteEnrolmentUsage = (typeof REMOTE_ENROLMENT_USAGES)[number];
export const REMOTE_ENROLMENT_LOCAL_STATES = ["active", "disabled", "revocation-pending", "revoked"] as const;
export type RemoteEnrolmentLocalState = (typeof REMOTE_ENROLMENT_LOCAL_STATES)[number];
export type RemoteEnrolmentWorkspaceScope =
  | { readonly kind: "none" }
  | { readonly kind: "workspaces"; readonly workspaceIds: readonly string[] };
export interface RemoteEnrolmentRecord {
  readonly schema: typeof REMOTE_ENROLMENT_SCHEMA;
  readonly endpoint: string;
  readonly siteOrigin: string;
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly userId: string;
  readonly nodeId: string;
  readonly publicKey: string;
  readonly fingerprint: string;
  readonly keyRef: string;
  readonly usages: readonly RemoteEnrolmentUsage[];
  readonly workspaceScope: RemoteEnrolmentWorkspaceScope;
  readonly approvedAt: string;
  readonly hardExpiresAt: string;
  readonly lastRefreshedAt: string | null;
  readonly refreshExpiresAt: string | null;
  readonly linkAuthExpiresAt: string | null;
  readonly localState: RemoteEnrolmentLocalState;
}
export type RemoteEnrolmentRecordRefusal = "not-an-object" | "missing-field" | "unknown-field" | "unknown-version"
  | "invalid-field" | "invalid-timestamp" | "invalid-timestamp-order" | "invalid-scope" | "endpoint-mismatch";
export type RemoteEnrolmentRecordParseResult =
  | { readonly ok: true; readonly record: RemoteEnrolmentRecord }
  | { readonly ok: false; readonly reason: RemoteEnrolmentRecordRefusal; readonly field?: string };
export interface RemoteEnrolmentRecordParseOptions {
  readonly expectedEndpoint?: string;
}
const FIELDS = ["schema", "endpoint", "siteOrigin", "meshId", "tenantId", "enrolmentRef", "userId", "nodeId", "publicKey", "fingerprint",
  "keyRef", "usages", "workspaceScope", "approvedAt", "hardExpiresAt", "lastRefreshedAt", "refreshExpiresAt", "linkAuthExpiresAt", "localState"] as const;
const TIER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TOKEN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const WSS_ENDPOINT = /^wss:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?\/[A-Za-z0-9._~\-/]*$/;
const FINGERPRINT = /^[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$/;
const USAGE_SET: ReadonlySet<string> = new Set<string>(REMOTE_ENROLMENT_USAGES);
const LOCAL_STATE_SET: ReadonlySet<string> = new Set<string>(REMOTE_ENROLMENT_LOCAL_STATES);
type Refusal = Extract<RemoteEnrolmentRecordParseResult, { readonly ok: false }>;
const refuse = (reason: RemoteEnrolmentRecordRefusal, field?: string): Refusal =>
  field === undefined ? { ok: false, reason } : { ok: false, reason, field };
const isTimestamp = (v: unknown): v is string =>
  isIsoUtc24Timestamp(v) && new Date(Date.parse(v)).toISOString() === v;
const isTimestampOrNull = (v: unknown): v is string | null => v === null || isTimestamp(v);
function isSiteOrigin(v: unknown): v is string {
  if (typeof v !== "string") return false;
  let url: URL;
  try { url = new URL(v); } catch { return false; }
  return url.protocol === "https:" && url.username === "" && url.password === "" && url.origin === v;
}
function isPublicKey(v: unknown): v is string {
  if (typeof v !== "string" || v.length < 1 || v.length > 2048 || v.includes("PRIVATE KEY")) return false;
  for (let i = 0; i < v.length; i += 1) {
    const c = v.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) return false;
  }
  return true;
}
function parseUsages(v: unknown): readonly RemoteEnrolmentUsage[] | null {
  if (!Array.isArray(v) || v.length < 1 || v.length > REMOTE_ENROLMENT_USAGES.length) return null;
  const seen = new Set<string>();
  for (const u of v) {
    if (typeof u !== "string" || !USAGE_SET.has(u) || seen.has(u)) return null;
    seen.add(u);
  }
  return Object.freeze([...v] as RemoteEnrolmentUsage[]);
}
function parseWorkspaceScope(v: unknown): RemoteEnrolmentWorkspaceScope | null {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const keys = Object.keys(r);
  if (r["kind"] === "none") return keys.length === 1 && keys[0] === "kind" ? Object.freeze({ kind: "none" } as const) : null;
  if (r["kind"] !== "workspaces" || keys.length !== 2 || !keys.includes("workspaceIds")) return null;
  const ids = r["workspaceIds"];
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 64) return null;
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id !== "string" || !TIER_ID.test(id) || seen.has(id)) return null;
    seen.add(id);
  }
  return Object.freeze({ kind: "workspaces", workspaceIds: Object.freeze([...ids]) });
}
export function parseRemoteEnrolmentRecord(input: unknown, options: RemoteEnrolmentRecordParseOptions = {}): RemoteEnrolmentRecordParseResult {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return refuse("not-an-object");
  const r = input as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!(FIELDS as readonly string[]).includes(k)) return refuse("unknown-field", k);
  for (const f of FIELDS) if (!(f in r)) return refuse("missing-field", f);
  if (r["schema"] !== REMOTE_ENROLMENT_SCHEMA) return refuse("unknown-version", "schema");
  if (typeof r["endpoint"] !== "string" || !WSS_ENDPOINT.test(r["endpoint"])) return refuse("invalid-field", "endpoint");
  if (options.expectedEndpoint !== undefined && options.expectedEndpoint !== r["endpoint"]) return refuse("endpoint-mismatch", "endpoint");
  if (!isSiteOrigin(r["siteOrigin"])) return refuse("invalid-field", "siteOrigin");
  for (const f of ["meshId", "tenantId"] as const) if (typeof r[f] !== "string" || !TIER_ID.test(r[f])) return refuse("invalid-field", f);
  for (const f of ["enrolmentRef", "userId", "keyRef"] as const) if (typeof r[f] !== "string" || !TOKEN_ID.test(r[f])) return refuse("invalid-field", f);
  if (typeof r["nodeId"] !== "string" || !isWireNodeId(r["nodeId"])) return refuse("invalid-field", "nodeId");
  if (!isPublicKey(r["publicKey"])) return refuse("invalid-field", "publicKey");
  if (typeof r["fingerprint"] !== "string" || !FINGERPRINT.test(r["fingerprint"])) return refuse("invalid-field", "fingerprint");
  const usages = parseUsages(r["usages"]);
  if (usages === null) return refuse("invalid-scope", "usages");
  const workspaceScope = parseWorkspaceScope(r["workspaceScope"]);
  if (workspaceScope === null) return refuse("invalid-scope", "workspaceScope");
  if (typeof r["localState"] !== "string" || !LOCAL_STATE_SET.has(r["localState"])) return refuse("invalid-field", "localState");
  if (!isTimestamp(r["approvedAt"])) return refuse("invalid-timestamp", "approvedAt");
  if (!isTimestamp(r["hardExpiresAt"])) return refuse("invalid-timestamp", "hardExpiresAt");
  for (const f of ["lastRefreshedAt", "refreshExpiresAt", "linkAuthExpiresAt"] as const) if (!isTimestampOrNull(r[f])) return refuse("invalid-timestamp", f);
  const ms = (f: string): number => Date.parse(r[f] as string);
  if (!(ms("approvedAt") < ms("hardExpiresAt"))) return refuse("invalid-timestamp-order", "hardExpiresAt");
  if (r["lastRefreshedAt"] !== null && (ms("lastRefreshedAt") < ms("approvedAt") || ms("lastRefreshedAt") >= ms("hardExpiresAt"))) return refuse("invalid-timestamp-order", "lastRefreshedAt");
  if (r["refreshExpiresAt"] !== null && (ms("refreshExpiresAt") <= ms("approvedAt") || ms("refreshExpiresAt") > ms("hardExpiresAt"))) return refuse("invalid-timestamp-order", "refreshExpiresAt");
  if (r["linkAuthExpiresAt"] !== null && (ms("linkAuthExpiresAt") <= ms("approvedAt") || ms("linkAuthExpiresAt") > ms("hardExpiresAt"))) return refuse("invalid-timestamp-order", "linkAuthExpiresAt");
  const record: RemoteEnrolmentRecord = {
    schema: REMOTE_ENROLMENT_SCHEMA, endpoint: r["endpoint"] as string, siteOrigin: r["siteOrigin"] as string,
    meshId: r["meshId"] as string, tenantId: r["tenantId"] as string, enrolmentRef: r["enrolmentRef"] as string,
    userId: r["userId"] as string, nodeId: r["nodeId"] as string, publicKey: r["publicKey"] as string,
    fingerprint: r["fingerprint"] as string, keyRef: r["keyRef"] as string, usages, workspaceScope,
    approvedAt: r["approvedAt"] as string, hardExpiresAt: r["hardExpiresAt"] as string,
    lastRefreshedAt: r["lastRefreshedAt"] as string | null, refreshExpiresAt: r["refreshExpiresAt"] as string | null,
    linkAuthExpiresAt: r["linkAuthExpiresAt"] as string | null, localState: r["localState"] as RemoteEnrolmentLocalState
  };
  return { ok: true, record: Object.freeze(record) };
}

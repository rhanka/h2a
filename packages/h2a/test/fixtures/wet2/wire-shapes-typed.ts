// LH-W22 increment 2: typed witness for the WET-2.2 wire shapes. This file is
// never executed; `remote-agent-lh00.test.js` type-checks it against the built
// declarations, so a missing field or vocabulary entry fails the suite.
import type {
  ControlState,
  EnrolLifecycleRecord,
  TrunkAuthPayload,
  TrunkAuthRecord,
  TrunkClientMeta,
  TrunkErrorRecord,
  TrunkLinkRecord,
  TrunkReadyRecord
} from "../../../dist/runtime/remote-agent/types.js";
import { CLIENT_META_FIELD_MAX_BYTES } from "../../../dist/runtime/remote-agent/types.js";

const fieldMax: 32 = CLIENT_META_FIELD_MAX_BYTES;

const stepUp: ControlState = "refused-step-up-required";

const meta: TrunkClientMeta = { clientVersion: "h2a/0.0.0", platform: "linux", arch: "x64" };
const authMeta: TrunkAuthRecord["clientMeta"] = meta;
const payloadMeta: NonNullable<TrunkAuthPayload["clientMeta"]> = meta;

const lifecycle: Pick<
  TrunkReadyRecord,
  "linkAuthExpiresAt" | "refreshExpiresAt" | "hardExpiresAt" | "stepUpRequired"
> = {
  linkAuthExpiresAt: "2026-12-05T00:00:00.000Z",
  refreshExpiresAt: "2026-12-18T00:00:00.000Z",
  hardExpiresAt: "2027-03-04T00:00:00.000Z",
  stepUpRequired: false
};
const warningDays: TrunkReadyRecord["expiryWarningDays"] = undefined;

const lifecycleKinds: readonly EnrolLifecycleRecord["kind"][] = [
  "expiry-warning",
  "step-up-required",
  "step-up-cleared",
  "hard-expired"
];
// @ts-expect-error `reenrol-required` is not a WET-2.2 lifecycle kind.
const retiredKind: EnrolLifecycleRecord["kind"] = "reenrol-required";
const lifecycleDays: EnrolLifecycleRecord["daysRemaining"] = 7;
const lifecycleReason: EnrolLifecycleRecord["reason"] = undefined;

type RevokedRecord = Extract<TrunkLinkRecord, { readonly t: "revoked" }>;
const revokeReasons: readonly RevokedRecord["reason"][] = ["proven-custody", "revoked"];
// @ts-expect-error free-form revocation reasons are gone in WET-2.2.
const retiredReason: RevokedRecord["reason"] = "admin-revoked";

type PingRecord = Extract<TrunkLinkRecord, { readonly t: "ping" }>;
type PongRecord = Extract<TrunkLinkRecord, { readonly t: "pong" }>;
const pingProbe: PingRecord["probeId"] = "AAAAAAAAAAAAAAAAAAAAAA";
const pongProbe: PongRecord["probeId"] = undefined;

type LinkErrRecord = Extract<TrunkLinkRecord, { readonly t: "err" }>;
const linkErrTime: LinkErrRecord["serverTime"] = "2026-12-04T00:00:00.000Z";
const errTime: TrunkErrorRecord["serverTime"] = undefined;
const errRetry: TrunkErrorRecord["retryAfterMs"] = 1000;

void [
  fieldMax, stepUp, authMeta, payloadMeta, lifecycle, warningDays, lifecycleKinds, retiredKind,
  lifecycleDays, lifecycleReason, revokeReasons, retiredReason, pingProbe, pongProbe, linkErrTime,
  errTime, errRetry
];

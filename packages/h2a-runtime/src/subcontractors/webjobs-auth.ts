/**
 * Identity, canonical envelope and grants for the web-job CLI seam (QA-3,
 * r3 §1.2). One SPKI DER is the single source of truth: `agentUuid` and `keyId`
 * both derive from it, so a key rotation changes both and an enrolled public key
 * maps back to its instance without ever writing an instance name to the journal.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { realpathSync } from "node:fs";

import type { WebjobGrantScope } from "./webjobs-schema.js";

export interface WebjobSigner { agentUuid: string; keyId: string; privateKeyPem: string }
export interface Enrollment { instance: string; publicKeys: readonly string[] }
export interface WebjobEnvelopeV1 {
  v: 1; root: string; subverb: string; instance: string; agentUuid: string; keyId: string; args: Record<string, unknown>;
}
export interface WebjobSignedRequestV1 { payload: WebjobEnvelopeV1; signatureBase64: string }

const sha256 = (input: string) => createHash("sha256").update(input, "utf8").digest();
const hex = (input: string) => sha256(input).toString("hex");
/** `operatorKeyId`: `sha256` over the raw SPKI DER bytes, exactly as grants.ts computes it. */
const keyIdOf = (spki: string) => createHash("sha256").update(Buffer.from(spki, "hex")).digest("hex");

/**
 * Canonical SPKI DER as hex. A private key is reduced to its public half, so an
 * enrolled `publicKeyPem` and the signer's `privateKeyPem` agree byte for byte.
 * `export` returns a `Uint8Array`, whose own `toString` ignores an encoding, so
 * the bytes are wrapped in a `Buffer` before hex encoding.
 */
export function spkiDerHex(pem: string): string {
  return Buffer.from(createPublicKey(pem).export({ type: "spki", format: "der" })).toString("hex");
}

/**
 * QA-3: `agentUuid` is RFC 4122 v4-shaped over the SPKI. `keyId` is the grants'
 * own identifier (`operatorKeyId`, i.e. the full `sha256(SPKI DER)`), not a
 * web-job-local digest: the increment-6 door and the increment-5 lock must name
 * the same key, or a forged `reporterKeyId` could satisfy another instance's grant.
 */
export function deriveWebjobSigner(pem: string): WebjobSigner {
  const spki = spkiDerHex(pem);
  const digest = hex(`h2a:webjob-agent:v1:${spki}`);
  const variant = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16);
  const agentUuid = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
  return { agentUuid, keyId: keyIdOf(spki), privateKeyPem: pem };
}

/** The `(agentUuid, keyId)` pair enrolment derives for one instance, keyId alone. */
export function enrolledKeyIds(enrollments: readonly Enrollment[]): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const enrollment of enrollments)
    for (const pem of enrollment.publicKeys) {
      const signer = deriveWebjobSigner(pem);
      map.set(signer.agentUuid, signer.keyId);
    }
  return map;
}

/** Read-time `agentUuid` -> `instance` map; the journal never stores an instance name. */
export function enrollmentMap(enrollments: readonly Enrollment[]): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const enrollment of enrollments)
    for (const pem of enrollment.publicKeys) map.set(deriveWebjobSigner(pem).agentUuid, enrollment.instance);
  return map;
}

/** RFC 8785 JCS: recursive lexicographic key sort, `undefined` dropped, non-finite rejected. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.map(entry => canonicalJson(entry === undefined ? null : entry)).join(",")}]`;
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    const body = Object.keys(source).filter(key => source[key] !== undefined).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(source[key])}`);
    return `{${body.join(",")}}`;
  }
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
  return JSON.stringify(value);
}

/** Ed25519 signs the raw message (`null` digest); every other key type hashes first. */
const digestFor = (pem: string) =>
  (pem.includes("PRIVATE KEY") ? createPrivateKey(pem) : createPublicKey(pem)).asymmetricKeyType === "ed25519" ? null : "sha256";

/** Sign `canonicalJson(payload)` with the caller's key; the root is bound as `realpath`. */
export function signWebjobRequest(input: { root: string; subverb: string; instance: string; signer: WebjobSigner;
  args: Record<string, unknown> }): WebjobSignedRequestV1 {
  const payload: WebjobEnvelopeV1 = { v: 1, root: realpathSync(input.root), subverb: input.subverb,
    instance: input.instance, agentUuid: input.signer.agentUuid, keyId: input.signer.keyId, args: input.args };
  const { privateKeyPem } = input.signer;
  const signature = sign(digestFor(privateKeyPem), Buffer.from(canonicalJson(payload), "utf8"), privateKeyPem);
  return { payload, signatureBase64: signature.toString("base64") };
}

/** Verify the base64 signature over the canonical payload with the enrolled public key. */
export function verifyWebjobRequest(request: WebjobSignedRequestV1, publicKeyPem: string): boolean {
  try {
    const message = Buffer.from(canonicalJson(request.payload), "utf8");
    return verify(digestFor(publicKeyPem), message, publicKeyPem, Buffer.from(request.signatureBase64, "base64"));
  } catch { return false; }
}

/** Self-report binds `webjob.report`; a proxy runner binds the target conductor. */
export const webjobGrantScope = (reporterUuid: string, targetConductorUuid: string): WebjobGrantScope =>
  targetConductorUuid === reporterUuid ? "webjob.report" : `webjob.report:${targetConductorUuid}`;

/**
 * `required` undefined means a non-registration call on an existing job, which
 * any active `webjob.report*` grant admits. A registration must hold the exact
 * scope it would record, so a proxy run cannot borrow the plain self scope.
 */
export const grantAllows = (granted: readonly string[], required: string | undefined): boolean =>
  required === undefined ? granted.some(scope => scope.startsWith("webjob.report"))
    : granted.includes(required);

/**
 * One grant as the door must judge it (AD-1 §5): the capability it names, the
 * `(agentUuid, keyId)` it binds, and whether it is still ACTIVE — inside its
 * window and not revoked. Revocation is keyed by the grant's own `id`, so a
 * `REVOKE` event retires exactly one grant.
 */
export interface WebjobGrant { id: string; capability: string; startsAt: string; expiresAt: string;
  bind: { agentUuid: string; keyId: string } }
export interface WebjobGrantFacts extends WebjobGrant { active: true }

/** Which grants the operator journal records, and which of them a `REVOKE` retired. */
export interface WebjobGrantSource { revoked: ReadonlySet<string>; grants: readonly WebjobGrant[] }

/**
 * The active, unrevoked grants (AD-1 §5). `startsAt`/`expiresAt` are half-open
 * exactly as `authorizeHarnessOperation` reads them (`startsAt <= at < expiresAt`),
 * so a grant that has not begun and one that expired both confer nothing. `atMs`
 * is the caller's clock, the same instant the writer stamps its event with.
 */
export const activeGrantScopes = (source: WebjobGrantSource, atMs: number): WebjobGrantFacts[] =>
  source.grants.filter(grant => !source.revoked.has(grant.id) &&
    Date.parse(grant.startsAt) <= atMs && atMs < Date.parse(grant.expiresAt))
    .map(grant => ({ ...grant, active: true as const }));

/**
 * The three regimes of QA-3 §3 (AD-1 §6), judged over the active grants of one
 * `(agentUuid, keyId)`:
 *
 * - a registration must hold the exact scope it would record (`required`);
 * - a mutation on a KNOWN key must hold the scope that key's record carries;
 * - any other mutation needs at least one active `webjob.report*` grant, so an
 *   ungranted caller is refused `77` before the writer can answer `65` and teach
 *   it which keys exist.
 */
export const webjobGrantAllows = (active: readonly WebjobGrantFacts[], required: string | undefined): boolean =>
  grantAllows(active.map(grant => grant.capability), required);

/** One signed operator event, as the journal reader returns it (structurally). */
export interface WebjobGrantEvent { readonly kind: string; readonly id?: unknown; readonly capability?: unknown;
  readonly holder?: { readonly agentUuid?: unknown; readonly keyId?: unknown } | undefined;
  readonly startsAt?: unknown; readonly expiresAt?: unknown }

/**
 * AD-1 §3/§6, the grant gate, in one place so CLI, sweep and pane cannot judge a
 * caller differently. `read` is the operator journal reader, called with
 * `grants.lock` already held by the caller.
 *
 * The journal is read HERE and a journal that does not verify fails CLOSED, never
 * open: a corrupt line, an unverifiable signature or an absent owner pin all
 * answer `false`, and a caller that cannot be authorized is refused `77`.
 *
 * §6 then applies the three regimes to the grants that bind THIS `(agentUuid,
 * keyId)` and are active at `atMs`: a registration must hold the exact scope it
 * would record, a mutation on a known job must hold the scope that job's record
 * carries, and anything else needs at least one active `webjob.report*`.
 */
export function webjobGrantAdmits(input: { read: () => readonly WebjobGrantEvent[]; agentUuid: string; keyId: string;
  required: string | undefined; atMs: number }): boolean {
  let events: readonly WebjobGrantEvent[];
  try { events = input.read(); } catch { return false; }
  const revoked = new Set(events.filter(event => event.kind === "REVOKE").map(event => String(event.id)));
  const grants = events.filter(event => event.kind === "GRANT" && typeof event.startsAt === "string" &&
    typeof event.expiresAt === "string" && typeof event.capability === "string")
    .map(event => ({ id: String(event.id), capability: String(event.capability), startsAt: event.startsAt as string,
      expiresAt: event.expiresAt as string,
      bind: { agentUuid: String(event.holder?.agentUuid), keyId: String(event.holder?.keyId) } }));
  const active = activeGrantScopes({ revoked, grants }, input.atMs)
    .filter(grant => grant.bind.agentUuid === input.agentUuid && grant.bind.keyId === input.keyId);
  return webjobGrantAllows(active, input.required);
}

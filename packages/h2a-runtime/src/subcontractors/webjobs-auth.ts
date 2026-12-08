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

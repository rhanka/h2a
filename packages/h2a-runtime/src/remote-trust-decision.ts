import { createPublicKey, verify } from "node:crypto";

import { canonicalJson } from "./remote-action-contract.js";
import type { PinnedKey } from "./remote-action-trust.js";

const PURPOSE = "h2a.remote-trust.decision.v1";
const HEX_256 = /^[0-9a-f]{64}$/;

/** Immutable broker inputs. The request deadline already includes the policy cap. */
export interface PendingRemoteTrust {
  requestDigest: string;
  challenge: string;
  audience: string;
  createdAt: number;
  expiresAt: number;
}

export interface RemoteOwnerPin extends PinnedKey {
  validFrom: number;
  validUntil: number;
}

interface Approval {
  purpose: typeof PURPOSE;
  alg: "Ed25519";
  ownerId: string;
  kid: string;
  decision: "approve";
  requestDigest: string;
  challenge: string;
  audience: string;
  issuedAt: number;
  expiresAt: number;
}

type Result =
  | { ok: true; evidence: Approval }
  | { ok: false; reason: "invalid_record" | "invalid_pin" | "invalid_lifetime" | "invalid_signature" };

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[!-~]+$/.test(value);
}

/**
 * Verify evidence only. The broker supplies the pending request, enrolled owner
 * pin and trusted clock. It remains responsible for replay state and consumption.
 * Sign UTF-8 canonical JSON including the purpose, omitting only the signature.
 */
export function verifyRemoteTrustDecision(
  wire: unknown,
  pending: PendingRemoteTrust,
  pin: RemoteOwnerPin,
  nowMs: number,
): Result {
  const invalid = { ok: false, reason: "invalid_record" } as const;
  if (typeof wire !== "string") return invalid;
  try {
    const { issuedAt, signature } = JSON.parse(wire);
    const { createdAt, expiresAt, requestDigest, challenge, audience } = pending;
    if (
      !identifier(audience) || !identifier(pin.issuer) || !identifier(pin.kid) ||
      typeof requestDigest !== "string" || !HEX_256.test(requestDigest) ||
      typeof challenge !== "string" || !HEX_256.test(challenge) ||
      typeof signature !== "string" || signature.length !== 86
    ) return invalid;

    if (
      pin.revoked !== false || pin.fixtureOnly !== false || pin.audience !== audience ||
      !Array.isArray(pin.purposes) || !pin.purposes.includes(PURPOSE)
    ) return { ok: false, reason: "invalid_pin" };

    // Exact epoch milliseconds, no skew allowance. Signing never resets the five-minute window.
    if (
      ![createdAt, issuedAt, expiresAt, nowMs, pin.validFrom, pin.validUntil].every(Number.isSafeInteger) ||
      createdAt < 0 || issuedAt < createdAt || issuedAt > nowMs || nowMs >= expiresAt ||
      expiresAt - createdAt > 300_000 || issuedAt < pin.validFrom || expiresAt > pin.validUntil
    ) return { ok: false, reason: "invalid_lifetime" };

    // Reconstruct from broker bindings. Exact wire equality also rejects duplicate
    // keys, unknown fields, noncanonical encodings and decisions other than approval.
    const evidence: Approval = {
      purpose: PURPOSE,
      alg: "Ed25519",
      ownerId: pin.issuer,
      kid: pin.kid,
      decision: "approve",
      requestDigest,
      challenge,
      audience,
      issuedAt,
      expiresAt,
    };
    if (wire !== canonicalJson({ ...evidence, signature })) return invalid;
    const bytes = Buffer.from(signature, "base64url");
    if (bytes.length !== 64 || bytes.toString("base64url") !== signature) return invalid;

    const key = createPublicKey({
      key: Buffer.from(pin.publicKeySpkiBase64, "base64"),
      format: "der",
      type: "spki",
    });
    if (
      key.asymmetricKeyType !== "ed25519" ||
      key.export({ format: "der", type: "spki" }).toString("base64") !== pin.publicKeySpkiBase64
    ) return { ok: false, reason: "invalid_pin" };
    if (!verify(null, Buffer.from(canonicalJson(evidence)), key, bytes)) {
      return { ok: false, reason: "invalid_signature" };
    }
    return { ok: true, evidence };
  } catch {
    return invalid;
  }
}

/**
 * In-memory fake trunk endpoint and enrolment verifier (LH-00 / LH-06 / LH-07).
 *
 * TEST-ONLY: lives under test/helpers, outside dist/, and is never re-exported
 * from the package root. Both fakes refuse unless the LH-00 flag is on AND
 * the test harness explicitly sealed them in with `H2A_TEST_FAKES=1` AND the
 * fixture contract version matches the pinned WET-2 text hash — the production
 * flag alone can never open them.
 */

import { createPublicKey } from "node:crypto";
import { clientFamilyOf } from "../../dist/runtime/remote-agent/client-meta.js";
import { isRemoteControlEnabled, REMOTE_CONTROL_DISABLED_REASON } from "../../dist/runtime/remote-agent/flag.js";
import {
  TRUNK_PROTOCOL_VERSION,
  canonicalTrunkJson,
  isTrunkClientMeta,
  verifyTrunkAuthPayload
} from "../../dist/runtime/remote-agent/types.js";

const TEST_FAKES_ENV = "H2A_TEST_FAKES";
const FAKES_SEALED_REASON = "fakes-sealed";
const WET2_HASH_MISMATCH_REASON = "wet2-hash-mismatch";
// WET-2.2 clause 12: one assurance policy for every usage, and a new 2FA
// ceremony bound to the request. A recent site login is never a proof.
const REQUIRED_ACR = "urn:sentropic:loa:passkey-fresh";
const REQUIRED_AMR = ["hwk", "user", "mfa"];
const REMOTE_CLIENT = "remote";
const STEP_UP_PURPOSE_ENROL_APPROVE = "enrol-approve";
const MAX_STEP_UP_PROOF_AGE_MS = 5 * 60 * 1000;

const DAY_MS = 24 * 60 * 60_000;
/** WET-2.2 clauses 25 and 26: lifecycle defaults of the simulated site. */
export const ENROLMENT_LIFECYCLE_DEFAULTS = Object.freeze({
  refreshIntervalMs: DAY_MS,
  refreshWindowMs: 14 * DAY_MS,
  maxEnrolmentAgeMs: 90 * DAY_MS
});

/**
 * SHA-256 of the UTF-8 bytes of SPEC_EVOL_REMOTE_FASTLANE.md (r16, contract
 * WET-2.2) from the section 6 heading (`## 6. `) inclusive through the section 7
 * heading (`## 7. `) exclusive. LF rule: line endings are normalized to LF
 * before hashing, so a CRLF checkout of the pinned text yields the same value.
 */
export const WET2_CONTRACT_VERSION = "WET-2.2";
export const WET2_TEXT_HASH =
  "ce2eaa14f27d667fe14ae171f4ab9ca02880addc531237d3d64b1b1f21cde3ba";

export const FIXTURE_CONTRACT_METADATA = Object.freeze({
  contractVersion: WET2_CONTRACT_VERSION,
  wet2TextHash: WET2_TEXT_HASH
});

export const FIXTURE_METADATA = FIXTURE_CONTRACT_METADATA;

export function assertFixtureContractVersion(metadata) {
  const actual = metadata?.wet2TextHash;
  if (actual !== WET2_TEXT_HASH) {
    return {
      ok: false,
      reason: WET2_HASH_MISMATCH_REASON,
      expected: WET2_TEXT_HASH,
      actual
    };
  }
  return { ok: true, wet2TextHash: WET2_TEXT_HASH };
}

function assertSealed(env, wet2TextHash = WET2_TEXT_HASH) {
  if (!isRemoteControlEnabled(env)) return { ok: false, reason: REMOTE_CONTROL_DISABLED_REASON };
  if (env[TEST_FAKES_ENV] !== "1") return { ok: false, reason: FAKES_SEALED_REASON };
  if (wet2TextHash !== WET2_TEXT_HASH) return { ok: false, reason: WET2_HASH_MISMATCH_REASON };
  return { ok: true };
}

function toPublicKey(publicKeyPem) {
  return typeof publicKeyPem === "string" ? createPublicKey(publicKeyPem) : publicKeyPem;
}

function publicKeyPemOf(key) {
  return key.export({ type: "spki", format: "pem" }).trim();
}

export class FakeTrunkEndpoint {
  #tenantId;
  #endpoint;
  #meshId;
  #env;
  #wet2TextHash;
  #keys = new Map();
  #challenges = new Map();
  #links = new Map();
  #liveGenByScope = new Map();
  #generation = 0;

  constructor(options) {
    this.#tenantId = options.tenantId;
    this.#endpoint = options.endpoint;
    this.#meshId = options.meshId;
    this.#env = options.env ?? process.env;
    this.#wet2TextHash = options.wet2TextHash ?? WET2_TEXT_HASH;
  }

  metadata() {
    return Object.freeze({
      contractVersion: WET2_CONTRACT_VERSION,
      wet2TextHash: this.#wet2TextHash
    });
  }

  wet2TextHash() {
    return this.#wet2TextHash;
  }

  /**
   * Lifecycle fields are optional. With `approvedAt`, the hard deadline
   * defaults to +90 d and the refresh window to +14 d; the deadlines are only
   * evaluated by `openLink` when its caller supplies `now`.
   */
  registerFixtureKey(input) {
    const publicKey = toPublicKey(input.publicKeyPem);
    const approvedAt = input.approvedAt;
    const hardExpiresAt = input.hardExpiresAt
      ?? (approvedAt !== undefined ? approvedAt + ENROLMENT_LIFECYCLE_DEFAULTS.maxEnrolmentAgeMs : undefined);
    const refreshDefault = approvedAt !== undefined ? approvedAt + ENROLMENT_LIFECYCLE_DEFAULTS.refreshWindowMs : undefined;
    const refreshExpiresAt = input.refreshExpiresAt
      ?? (refreshDefault !== undefined && hardExpiresAt !== undefined ? Math.min(refreshDefault, hardExpiresAt) : refreshDefault);
    this.#keys.set(input.enrolmentRef, {
      nodeId: input.nodeId,
      publicKey,
      enrolmentRef: input.enrolmentRef,
      userId: input.userId ?? "owner",
      fingerprint: input.fingerprint ?? "fixture-fingerprint",
      revoked: Boolean(input.revoked),
      notProvisioned: Boolean(input.notProvisioned),
      approvedAt,
      hardExpiresAt,
      refreshExpiresAt,
      refreshIntervalMs: input.refreshIntervalMs ?? ENROLMENT_LIFECYCLE_DEFAULTS.refreshIntervalMs,
      usages: input.usages
    });
  }

  revokeEnrolment(enrolmentRef) {
    const fixture = this.#keys.get(enrolmentRef);
    if (fixture) fixture.revoked = true;
  }

  issueChallenge(challenge) {
    if (challenge.meshId !== this.#meshId) return { ok: false, reason: "mesh-mismatch" };
    if (challenge.tenantId !== this.#tenantId) return { ok: false, reason: "tenant-mismatch" };
    if (challenge.endpoint !== this.#endpoint) return { ok: false, reason: "endpoint-mismatch" };
    this.#challenges.set(challenge.nonce, { challenge, used: false });
    return { ok: true, challenge };
  }

  openLink(input) {
    const sealed = assertSealed(this.#env, this.#wet2TextHash);
    if (!sealed.ok) return sealed;
    const stored = this.#challenges.get(input.payload.nonce);
    if (!stored) return { ok: false, reason: "unknown-challenge" };
    if (stored.used) return { ok: false, reason: "challenge-replayed" };
    // The presented challenge must be the issued one, field for field: a
    // challenge relayed to another tenant, mesh or endpoint never opens.
    const expected = stored.challenge;
    const given = input.challenge;
    if (
      given.nonce !== expected.nonce ||
      given.meshId !== expected.meshId ||
      given.tenantId !== expected.tenantId ||
      given.endpoint !== expected.endpoint ||
      given.serverTime !== expected.serverTime ||
      given.nodeId !== expected.nodeId ||
      given.enrolmentRef !== expected.enrolmentRef
    ) {
      return { ok: false, reason: "challenge-mismatch" };
    }
    if (input.payload.meshId !== this.#meshId) return { ok: false, reason: "mesh-mismatch" };
    if (input.payload.tenantId !== this.#tenantId) return { ok: false, reason: "tenant-mismatch" };
    if (input.payload.endpoint !== this.#endpoint) return { ok: false, reason: "endpoint-mismatch" };
    if (input.payload.serverTime !== expected.serverTime) return { ok: false, reason: "challenge-mismatch" };
    if (input.payload.nodeId !== expected.nodeId || input.payload.enrolmentRef !== expected.enrolmentRef) {
      return { ok: false, reason: "identity-mismatch" };
    }
    const fixture = this.#keys.get(input.payload.enrolmentRef);
    if (!fixture) return { ok: false, reason: "unknown-enrolment" };
    if (fixture.notProvisioned) return { ok: false, reason: "not-provisioned" };
    if (fixture.revoked) return { ok: false, reason: "enrolment-revoked" };
    if (fixture.nodeId !== input.payload.nodeId) return { ok: false, reason: "identity-mismatch" };
    // Hard deadline first, then the refresh window (WET-2.2 clauses 17 and 26).
    if (input.now !== undefined) {
      if (fixture.hardExpiresAt !== undefined && input.now >= fixture.hardExpiresAt) {
        return { ok: false, reason: "enrolment-hard-expired" };
      }
      if (fixture.refreshExpiresAt !== undefined && input.now >= fixture.refreshExpiresAt) {
        return { ok: false, reason: "enrolment-refresh-expired" };
      }
    }
    if (!verifyTrunkAuthPayload(input.payload, input.signature, fixture.publicKey)) {
      return { ok: false, reason: "invalid-signature" };
    }
    stored.used = true;
    // A verified handshake refreshes the lease, never past the hard deadline.
    let lease;
    if (input.now !== undefined) {
      const ceiling = fixture.hardExpiresAt ?? Number.POSITIVE_INFINITY;
      fixture.lastRefreshedAt = input.now;
      fixture.refreshExpiresAt = Math.min(input.now + ENROLMENT_LIFECYCLE_DEFAULTS.refreshWindowMs, ceiling);
      fixture.linkAuthExpiresAt = Math.min(input.now + fixture.refreshIntervalMs, ceiling);
      lease = {
        linkAuthExpiresAt: fixture.linkAuthExpiresAt,
        refreshExpiresAt: fixture.refreshExpiresAt,
        ...(fixture.hardExpiresAt !== undefined ? { hardExpiresAt: fixture.hardExpiresAt } : {})
      };
    }
    const scopeKey = `${this.#meshId}|${this.#tenantId}|${fixture.userId}|${input.payload.nodeId}|${input.payload.enrolmentRef}`;
    let supersededGeneration;
    const previousGen = this.#liveGenByScope.get(scopeKey);
    if (previousGen !== undefined && this.#links.has(previousGen)) {
      const prevLink = this.#links.get(previousGen);
      this.#links.delete(previousGen);
      supersededGeneration = previousGen;
      if (typeof prevLink.onSuperseded === "function") {
        prevLink.onSuperseded(previousGen);
      }
    }
    this.#generation += 1;
    this.#links.set(this.#generation, {
      linkGeneration: this.#generation,
      scopeKey,
      userId: fixture.userId,
      nodeId: input.payload.nodeId,
      enrolmentRef: input.payload.enrolmentRef,
      onSuperseded: input.onSuperseded
    });
    this.#liveGenByScope.set(scopeKey, this.#generation);
    return {
      ok: true,
      linkGeneration: this.#generation,
      ...(supersededGeneration !== undefined ? { supersededGeneration } : {}),
      ...(lease !== undefined ? { lease } : {})
    };
  }

  closeLink(linkGeneration) {
    const existing = this.#links.get(linkGeneration);
    if (!existing) return false;
    this.#links.delete(linkGeneration);
    if (this.#liveGenByScope.get(existing.scopeKey) === linkGeneration) {
      this.#liveGenByScope.delete(existing.scopeKey);
    }
    return true;
  }

  liveLinkCount() {
    return this.#links.size;
  }
}

export class FakeEnrolmentVerifier {
  #tenantId;
  #endpoint;
  #meshId;
  #env;
  #wet2TextHash;
  #nodes = new Map();
  #consumedNonces = new Set();
  #verified = new Set();
  #consumedStepUpJtis = new Set();
  #nextCeremony = 1;

  constructor(options) {
    this.#tenantId = options.tenantId;
    this.#endpoint = options.endpoint;
    this.#meshId = options.meshId;
    this.#env = options.env ?? process.env;
    this.#wet2TextHash = options.wet2TextHash ?? WET2_TEXT_HASH;
  }

  metadata() {
    return Object.freeze({
      contractVersion: WET2_CONTRACT_VERSION,
      wet2TextHash: this.#wet2TextHash
    });
  }

  wet2TextHash() {
    return this.#wet2TextHash;
  }

  registerNode(input) {
    const publicKey = toPublicKey(input.publicKeyPem);
    const publicKeyPem = publicKeyPemOf(publicKey);
    this.#nodes.set(input.nodeId, {
      publicKey,
      publicKeyPem,
      fingerprint: input.fingerprint,
      revoked: false,
      approved: false,
      ceremonyRef: undefined
    });
  }

  verifyRequest(input) {
    const sealed = assertSealed(this.#env, this.#wet2TextHash);
    if (!sealed.ok) return sealed;
    const node = this.#nodes.get(input.payload.nodeId);
    if (!node) return { ok: false, reason: "unknown-node" };
    if (node.revoked) return { ok: false, reason: "node-revoked" };
    if (this.#meshId !== undefined && input.payload.meshId !== this.#meshId) return { ok: false, reason: "mesh-mismatch" };
    if (input.payload.tenantId !== this.#tenantId) return { ok: false, reason: "tenant-mismatch" };
    if (input.payload.endpoint !== this.#endpoint) return { ok: false, reason: "endpoint-mismatch" };
    let presentedPem;
    try {
      presentedPem = publicKeyPemOf(toPublicKey(input.payload.publicKeyPem));
    } catch {
      return { ok: false, reason: "key-mismatch" };
    }
    if (presentedPem !== node.publicKeyPem) return { ok: false, reason: "key-mismatch" };
    if (this.#consumedNonces.has(input.payload.nonce)) return { ok: false, reason: "nonce-replayed" };
    // WET-2.2 clause 9: the signed request carries the bounded client tuple.
    if (!isTrunkClientMeta(input.payload.clientMeta)) return { ok: false, reason: "client-meta-invalid" };
    const clientMeta = {
      clientVersion: input.payload.clientMeta.clientVersion,
      platform: input.payload.clientMeta.platform,
      arch: input.payload.clientMeta.arch
    };
    const payloadRecord = {
      nodeId: input.payload.nodeId,
      publicKeyPem: input.payload.publicKeyPem,
      deviceName: input.payload.deviceName,
      nonce: input.payload.nonce,
      meshId: input.payload.meshId,
      tenantId: input.payload.tenantId,
      endpoint: input.payload.endpoint,
      clientMeta
    };
    if (!verifyTrunkAuthPayload(payloadRecord, input.signature, node.publicKey)) {
      return { ok: false, reason: "invalid-signature" };
    }
    this.#consumedNonces.add(input.payload.nonce);
    this.#verified.add(input.payload.nodeId);
    // Clause 10: every request opens its own ceremony, and the site shows the
    // client tuple as (clientFamily, platform, arch) before any approval.
    node.ceremonyRef = `cer-${this.#nextCeremony++}`;
    return {
      ok: true,
      ceremonyRef: node.ceremonyRef,
      client: {
        clientFamily: clientFamilyOf(clientMeta.clientVersion),
        platform: clientMeta.platform,
        arch: clientMeta.arch
      }
    };
  }

  approve(input) {
    const sealed = assertSealed(this.#env, this.#wet2TextHash);
    if (!sealed.ok) return sealed;
    const node = this.#nodes.get(input.nodeId);
    if (!node) return { ok: false, reason: "unknown-node" };
    if (node.revoked) return { ok: false, reason: "node-revoked" };
    // Proof of possession first: `approve` without a prior successful
    // `verifyRequest` for this node is refused.
    if (!this.#verified.has(input.nodeId)) return { ok: false, reason: "not-verified" };
    // WET-2.2 clause 12: a new 2FA ceremony bound to this request. The proof
    // of an initial site login is no step-up proof at all.
    const now = input.now ?? Date.now();
    const proof = input.stepUpProof;
    if (!proof || proof.purpose !== STEP_UP_PURPOSE_ENROL_APPROVE) {
      return { ok: false, reason: "step-up-required" };
    }
    if (typeof proof.targetId !== "string" || proof.targetId !== node.ceremonyRef) {
      return { ok: false, reason: "step-up-target-mismatch" };
    }
    const proofAgeMs = now - proof.issuedAt;
    if (!Number.isFinite(proofAgeMs) || proofAgeMs < 0 || proofAgeMs > MAX_STEP_UP_PROOF_AGE_MS) {
      return { ok: false, reason: "step-up-proof-expired" };
    }
    if (typeof proof.jti !== "string" || proof.jti.length === 0) {
      return { ok: false, reason: "step-up-required" };
    }
    if (this.#consumedStepUpJtis.has(proof.jti)) {
      return { ok: false, reason: "step-up-already-consumed" };
    }
    if (input.usages.some((usage) => usage.startsWith("sessions.")) && input.approval.client !== REMOTE_CLIENT) {
      return { ok: false, reason: "client-mismatch" };
    }
    // The assurance policy holds for every usage, observation included.
    if (input.approval.acr !== REQUIRED_ACR) return { ok: false, reason: "assurance-insufficient" };
    for (const factor of REQUIRED_AMR) {
      if (!input.approval.amr.includes(factor)) return { ok: false, reason: "assurance-insufficient" };
    }
    // The jti is spent with the approval itself, never by a refusal.
    this.#consumedStepUpJtis.add(proof.jti);
    node.approved = true;
    return { ok: true };
  }

  isLive(nodeId) {
    const node = this.#nodes.get(nodeId);
    return node !== undefined && node.approved && !node.revoked;
  }

  revoke(input) {
    const node = this.#nodes.get(input.nodeId);
    if (node) node.revoked = true;
  }

  tenantId() {
    return this.#tenantId;
  }

  endpoint() {
    return this.#endpoint;
  }

  meshId() {
    return this.#meshId;
  }
}

import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { expect, test } from "vitest";

import { canonicalJson } from "./remote-action-contract.js";
import { verifyRemoteTrustDecision } from "./remote-trust-decision.js";

test("REMOTE_TRUST_REJECTS_AGENT_YES_AND_ACCEPTS_ONLY_PINNED_OWNER_FOR_PENDING_DIGEST", () => {
  const owner = generateKeyPairSync("ed25519");
  const agent = generateKeyPairSync("ed25519");
  const spki = (key: KeyObject) => key.export({ format: "der", type: "spki" }).toString("base64");
  const purpose = "h2a.remote-trust.decision.v1";
  const createdAt = 1_800_000_000_000;
  const expiresAt = createdAt + 300_000;
  const nowMs = createdAt + 1000;
  const pin = {
    issuer: "owner-example", kid: "phone-example", audience: "installation-example",
    publicKeySpkiBase64: spki(owner.publicKey), purposes: [purpose],
    revoked: false, fixtureOnly: false, validFrom: createdAt, validUntil: expiresAt,
  };
  const digest = (session: string, worktree: string) =>
    createHash("sha256").update(canonicalJson({ session, worktree })).digest("hex");
  const pending = {
    requestDigest: digest("session-a", "tree-a"), challenge: randomBytes(32).toString("hex"),
    audience: pin.audience, createdAt, expiresAt,
  };
  const body = {
    purpose, alg: "Ed25519", ownerId: pin.issuer, kid: pin.kid, decision: "approve",
    requestDigest: pending.requestDigest, challenge: pending.challenge, audience: pending.audience,
    issuedAt: nowMs, expiresAt,
  };
  function signed(changes = {}, key = owner.privateKey) {
    const record = { ...body, ...changes };
    const signature = sign(null, Buffer.from(canonicalJson(record)), key).toString("base64url");
    return canonicalJson({ ...record, signature });
  }
  const approval = signed();
  const verify = (wire: unknown, at = nowMs, request = pending, key = pin) =>
    verifyRemoteTrustDecision(wire, request, key, at);

  expect(verify(approval)).toEqual({ ok: true, evidence: body });
  const refuses = (...args: Parameters<typeof verify>) => expect(verify(...args)).toMatchObject({ ok: false });

  refuses("YES");
  refuses(canonicalJson({ tool: "AskUserQuestion", answer: "YES" }));
  refuses(signed({ purpose: "drive.instruction", decision: "cosign" }));
  refuses(signed({ purpose: "permission-response" }));
  refuses(signed({ decision: "deny" }));
  refuses(signed({ decision: "revoke" }));
  refuses(signed({ extra: true }));
  refuses(signed({ publicKeySpkiBase64: spki(agent.publicKey) }, agent.privateKey));
  refuses(signed({}, agent.privateKey));
  refuses(signed({ kid: "other-phone" }));
  refuses(signed({ ownerId: "other-owner" }));
  refuses(signed({ alg: "EdDSA" }));
  refuses(approval, nowMs, pending, { ...pin, revoked: true });
  refuses(approval, nowMs, pending, { ...pin, fixtureOnly: true });
  refuses(approval, nowMs, pending, { ...pin, purposes: ["permission-response"] });
  refuses(approval, nowMs, pending, { ...pin, audience: "other-installation" });
  refuses(approval, nowMs, pending, { ...pin, publicKeySpkiBase64: "invalid" });
  refuses(approval, nowMs, pending, { ...pin, publicKeySpkiBase64: pin.publicKeySpkiBase64 + "!" });
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  expect(verify(approval, nowMs, pending, { ...pin, publicKeySpkiBase64: spki(ec.publicKey) }))
    .toEqual({ ok: false, reason: "invalid_pin" });

  refuses(signed({ requestDigest: digest("session-b", "tree-a") }));
  refuses(signed({ requestDigest: digest("session-a", "tree-b") }));
  refuses(signed({ audience: "other-installation" }));
  refuses(signed({ challenge: randomBytes(32).toString("hex") }));
  refuses(signed({ expiresAt: expiresAt - 1 }));
  refuses(signed({ issuedAt: createdAt - 1 }));
  refuses(signed({ issuedAt: nowMs + 1 }));
  expect(verify(approval, expiresAt - 1).ok).toBe(true);
  refuses(approval, expiresAt);
  refuses(approval, expiresAt + 1);
  refuses(approval, NaN);
  refuses(approval, nowMs, pending, { ...pin, validFrom: nowMs + 1 });
  refuses(approval, nowMs, pending, { ...pin, validUntil: expiresAt - 1 });
  refuses(approval, nowMs, { ...pending, createdAt: createdAt - 1 }, { ...pin, validFrom: createdAt - 1 });

  refuses(null);
  refuses(JSON.parse(approval));
  refuses(approval + " ");
  refuses(approval.replace("{", '{"decision":"deny",'));
  refuses(approval.replace('"signature":"', '"signature":" '));
  refuses(approval.replace(String(nowMs), String(nowMs - 1)));
  for (const invalid of [{ challenge: "00" }, { requestDigest: "invalid" }]) {
    refuses(signed(invalid), nowMs, { ...pending, ...invalid });
  }
});

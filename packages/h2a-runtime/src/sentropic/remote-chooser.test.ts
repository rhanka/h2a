// Remote V6 increment 02 Chooser (design §1 Account flow and P, §4 row 02).
// RED: silent preprod. GREEN: explicit qualification only.
// Fictitious hosts and keys only.
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import { chooseRemoteCluster, type RemoteProfileCandidate } from "./remote-chooser.js";
import { verifyRemoteProfile, type RemoteClientProfile } from "./remote-profile.js";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const keys = generateKeyPairSync("ed25519");
const publicKey = (keys.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");

function doc(host: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    profile: "enterprise",
    clusterId: host.split(".")[1] ?? host,
    meshId: "mesh-acme",
    tenantId: "tenant-acme",
    publicOrigin: `https://${host}`,
    issuer: `https://id.${host}`,
    trunkUrl: `wss://${host}/trunk/v1`,
    revision: 3,
    expiresAt: "2027-01-19T00:00:00.000Z",
    subjectClaim: "sub",
    oauthClientId: "h2a-remote",
    audience: `https://${host}`,
    scopes: ["openid", "offline_access"],
    ...overrides,
  };
}
function candidate(value: Record<string, unknown>): RemoteProfileCandidate {
  const bytes = Buffer.from(JSON.stringify(value));
  return { bytes, trust: { kind: "signed", publicKey, signature: sign(null, bytes, keys.privateKey).toString("base64") } };
}
const verified = (c: RemoteProfileCandidate): RemoteClientProfile => verifyRemoteProfile(c.bytes, c.trust, { now: NOW });

const production = candidate(doc("remote.sentropic.example", { profile: "production", clusterId: "sentropic-prod" }));
const company = candidate(doc("remote.acme.example:8443", { clusterId: "acme-cluster-1" }));
const qualification = candidate(doc("remote.preprod.sentropic.example", {
  profile: "qualification", clusterId: "sentropic-qual", meshId: "mesh-preprod",
}));

describe("Remote V6 chooser — RED: silent preprod", () => {
  it("never selects a qualification cluster when nothing was chosen, even when it is the only offer", () => {
    expect(chooseRemoteCluster([qualification], { now: NOW })).toEqual({ kind: "menu", offers: [] });
  });

  it("offers only production and company clusters, and picks none by itself", () => {
    expect(chooseRemoteCluster([qualification, production, company], { now: NOW }))
      .toEqual({ kind: "menu", offers: [verified(production), verified(company)] });
  });

  it("refuses a qualification cluster named without the explicit qualification choice", () => {
    expect(() => chooseRemoteCluster([production, qualification], { now: NOW, choice: { clusterId: "sentropic-qual" } }))
      .toThrow(/explicit qualification/u);
  });

  it("refuses qualification requested for a production or company cluster", () => {
    for (const clusterId of ["sentropic-prod", "acme-cluster-1"]) {
      expect(() => chooseRemoteCluster([production, company], { now: NOW, choice: { clusterId, qualification: true } }))
        .toThrow(/not a qualification cluster/u);
    }
  });

  it("refuses an upgrade that turns a bound production cluster into qualification", () => {
    const upgraded = candidate(doc("remote.sentropic.example", { profile: "qualification", clusterId: "sentropic-prod", revision: 4 }));
    expect(() => chooseRemoteCluster([upgraded], { now: NOW, bound: verified(production) })).toThrow(/profile refused/u);
    expect(() => chooseRemoteCluster([upgraded], { now: NOW, bound: verified(production), choice: { clusterId: "sentropic-prod", qualification: true } }))
      .toThrow(/profile refused/u);
  });

  it("never retargets a binding and never falls back when the bound cluster is missing", () => {
    const bound = verified(company);
    expect(() => chooseRemoteCluster([company, qualification], { now: NOW, bound, choice: { clusterId: "sentropic-qual", qualification: true } }))
      .toThrow(/never retargeted/u);
    expect(() => chooseRemoteCluster([qualification, production], { now: NOW, bound })).toThrow(/no verified profile/u);
  });

  it("drops a preprod host that does not carry the qualification profile, so it cannot be chosen", () => {
    const disguised = candidate(doc("remote.preprod.acme.example", { clusterId: "acme-preprod" }));
    expect(chooseRemoteCluster([disguised], { now: NOW })).toEqual({ kind: "menu", offers: [] });
    expect(() => chooseRemoteCluster([disguised], { now: NOW, choice: { clusterId: "acme-preprod" } })).toThrow(/no verified profile/u);
  });

  it("refuses two verified profiles for the same cluster and malformed input", () => {
    const twin = candidate(doc("remote.acme.example:8443", { clusterId: "acme-cluster-1", revision: 5 }));
    expect(() => chooseRemoteCluster([company, twin], { now: NOW })).toThrow(/same cluster/u);
    expect(() => chooseRemoteCluster([company], { now: NOW, choice: { clusterId: "acme-cluster-1", qualification: "yes" as unknown as boolean } }))
      .toThrow(/malformed choice/u);
    expect(() => chooseRemoteCluster("x" as unknown as RemoteProfileCandidate[], { now: NOW })).toThrow(/candidates/u);
  });
});

describe("Remote V6 chooser — GREEN: explicit qualification only", () => {
  it("selects a qualification cluster only on an explicit qualification choice", () => {
    expect(chooseRemoteCluster([production, qualification], { now: NOW, choice: { clusterId: "sentropic-qual", qualification: true } }))
      .toEqual({ kind: "chosen", profile: verified(qualification) });
  });

  it("selects verified production or an unrelated company cluster by explicit choice", () => {
    expect(chooseRemoteCluster([production, company], { now: NOW, choice: { clusterId: "acme-cluster-1" } }))
      .toEqual({ kind: "chosen", profile: verified(company) });
    expect(chooseRemoteCluster([production, company], { now: NOW, choice: { clusterId: "sentropic-prod", qualification: false } }))
      .toEqual({ kind: "chosen", profile: verified(production) });
  });

  it("reuses the bound cluster at its newer revision without a new choice", () => {
    const next = candidate(doc("remote.acme.example:8443", { clusterId: "acme-cluster-1", revision: 4, scopes: ["openid"] }));
    expect(chooseRemoteCluster([production, next], { now: NOW, bound: verified(company) }))
      .toEqual({ kind: "chosen", profile: verified(next) });
  });

  it("does not offer forged or expired profiles", () => {
    const forged = { ...company, bytes: Buffer.from(JSON.stringify(doc("remote.evil.example", { clusterId: "evil" }))) };
    const expired = candidate(doc("remote.old.example", { clusterId: "old", expiresAt: "2026-12-01T00:00:00.000Z" }));
    expect(chooseRemoteCluster([forged, expired, production], { now: NOW })).toEqual({ kind: "menu", offers: [verified(production)] });
  });
});

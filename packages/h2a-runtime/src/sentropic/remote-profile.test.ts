// Remote V6 increment 01 Profile (design §2 Profile, §4 row 01).
// RED: stale or forged pins are refused. GREEN: unrelated trusted hosts work.
// Fictitious hosts and keys only.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import { verifyRemoteProfile, type RemoteClientProfile, type RemoteProfileTrust } from "./remote-profile.js";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");

function profile(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    profile: "enterprise",
    clusterId: "acme-cluster-1",
    meshId: "mesh-acme",
    tenantId: "tenant-acme",
    publicOrigin: "https://remote.acme.example:8443",
    issuer: "https://id.acme.example/realms/main",
    trunkUrl: "wss://remote.acme.example:8443/trunk/v1",
    revision: 3,
    expiresAt: "2027-01-19T00:00:00.000Z",
    subjectClaim: "sub",
    oauthClientId: "h2a-remote",
    audience: "https://remote.acme.example:8443",
    scopes: ["openid", "offline_access", "remote:enrol"],
    ...overrides,
  };
}
const text = (value: unknown) => JSON.stringify(value);
const pinned = (bytes: string): RemoteProfileTrust => ({ kind: "pinned", sha256: createHash("sha256").update(bytes).digest("hex") });

const keys = generateKeyPairSync("ed25519");
const rawPublicKey = (keys.publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("base64");
const signed = (bytes: string): RemoteProfileTrust => ({
  kind: "signed", publicKey: rawPublicKey, signature: sign(null, Buffer.from(bytes), keys.privateKey).toString("base64"),
});

function refuses(bytes: string, trust: RemoteProfileTrust, previous?: RemoteClientProfile): void {
  expect(() => verifyRemoteProfile(bytes, trust, { now: NOW, previous })).toThrow(/profile/iu);
}

describe("verifyRemoteProfile — stale or forged pins (RED)", () => {
  it("refuses a profile whose bytes do not match the independent pin", () => {
    const bytes = text(profile());
    refuses(bytes, pinned(text(profile({ revision: 4 }))));
    refuses(bytes, { kind: "pinned", sha256: "zz" });
  });

  it("refuses a forged signature, a foreign key and a malformed key", () => {
    const bytes = text(profile());
    const other = generateKeyPairSync("ed25519");
    refuses(bytes, { ...signed(bytes), signature: sign(null, Buffer.from(bytes), other.privateKey).toString("base64") });
    refuses(text(profile({ revision: 9 })), signed(bytes));
    refuses(bytes, { ...signed(bytes), publicKey: "AAAA" });
  });

  it("refuses a WSS pin that drifts from the public origin host, port or path", () => {
    for (const trunkUrl of [
      "wss://remote.acme.example/trunk/v1",
      "wss://evil.example:8443/trunk/v1",
      "wss://remote.acme.example:8443/trunk/v2",
      "ws://remote.acme.example:8443/trunk/v1",
      "wss://remote.acme.example:8443/trunk/v1?x=1",
    ]) {
      const bytes = text(profile({ trunkUrl }));
      refuses(bytes, pinned(bytes));
    }
  });

  it("refuses an expired profile and a revision older than the accepted one", () => {
    const expired = text(profile({ expiresAt: "2026-12-19T12:00:00.000Z" }));
    refuses(expired, pinned(expired));
    const current = verifyRemoteProfile(text(profile()), pinned(text(profile())), { now: NOW });
    const older = text(profile({ revision: 2 }));
    refuses(older, pinned(older), current);
  });

  it("never retargets: identity drift from the accepted profile is refused", () => {
    const current = verifyRemoteProfile(text(profile()), pinned(text(profile())), { now: NOW });
    for (const drift of [
      { clusterId: "acme-cluster-2" }, { meshId: "mesh-other" }, { tenantId: "tenant-other" }, { profile: "production" },
      { publicOrigin: "https://other.example", trunkUrl: "wss://other.example/trunk/v1", audience: "https://other.example" },
      { issuer: "https://id.other.example" },
    ]) {
      const bytes = text(profile({ revision: 4, ...drift }));
      refuses(bytes, pinned(bytes), current);
    }
  });

  it("requires qualification when the mesh, Remote host or issuer carries a preprod marker", () => {
    for (const marker of [
      { meshId: "mesh-preprod" },
      { publicOrigin: "https://preprod.remote.example", trunkUrl: "wss://preprod.remote.example/trunk/v1" },
      { issuer: "https://preprod.id.example" },
    ]) {
      const production = text(profile({ profile: "production", ...marker }));
      refuses(production, pinned(production));
      const qualification = text(profile({ profile: "qualification", ...marker }));
      expect(verifyRemoteProfile(qualification, pinned(qualification), { now: NOW }).profile).toBe("qualification");
    }
  });

  it("refuses malformed fields, unknown keys and non-bare origins", () => {
    for (const bad of [
      { profile: "preprod" }, { version: 2 }, { revision: -1 }, { revision: 1.5 }, { expiresAt: "tomorrow" },
      { publicOrigin: "https://remote.acme.example:8443/" }, { publicOrigin: "http://remote.acme.example:8443" },
      { issuer: "http://id.acme.example" }, { scopes: [] }, { scopes: ["a b"] }, { oauthClientId: "" },
      { subjectClaim: "" }, { audience: "not a url" }, { extra: true }, { tenantId: 7 },
    ]) {
      const bytes = text(profile(bad));
      refuses(bytes, pinned(bytes));
    }
    refuses("not json", pinned("not json"));
  });
});

describe("verifyRemoteProfile — unrelated trusted hosts work (GREEN)", () => {
  it("accepts a company cluster on an unrelated host through an independent pin", () => {
    const bytes = text(profile());
    const accepted = verifyRemoteProfile(bytes, pinned(bytes), { now: NOW });
    expect(accepted).toMatchObject({ clusterId: "acme-cluster-1", trunkUrl: "wss://remote.acme.example:8443/trunk/v1" });
  });

  it("accepts a signed profile on another unrelated host with the default port", () => {
    const bytes = text(profile({
      profile: "production", publicOrigin: "https://remote.globex.example", trunkUrl: "wss://remote.globex.example/trunk/v1",
      issuer: "https://login.globex.example", audience: "https://remote.globex.example",
    }));
    expect(verifyRemoteProfile(bytes, signed(bytes), { now: NOW }).publicOrigin).toBe("https://remote.globex.example");
  });

  it("accepts a newer revision of the same accepted profile", () => {
    const current = verifyRemoteProfile(text(profile()), pinned(text(profile())), { now: NOW });
    const next = text(profile({ revision: 4, scopes: ["openid"] }));
    expect(verifyRemoteProfile(next, pinned(next), { now: NOW, previous: current }).revision).toBe(4);
  });
});

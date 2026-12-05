import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import {
  REMOTE_CONTROL_ENV,
  REMOTE_CONTROL_DISABLED_REASON,
  REMOTE_CONTROL_DISABLED_MESSAGE,
  isRemoteControlEnabled,
  assertRemoteControlEnabled,
  canonicalTrunkJson,
  signTrunkAuthPayload,
  verifyTrunkAuthPayload,
  projectCatalogueRow,
  isTrunkRecord,
  containsForbiddenLocalField,
  resolveFleetValve,
  classifyLaunchHost,
  buildFleetInventory,
  buildFleetInventoryFromRoot
} from "../dist/runtime/remote-agent/index.js";

import {
  FakeTrunkEndpoint,
  FakeEnrolmentVerifier,
  WET2_TEXT_HASH,
  FIXTURE_CONTRACT_METADATA,
  assertFixtureContractVersion
} from "./helpers/remote-trunk-fakes.js";
import {
  CatalogueSliceStager,
  PINNED_WET2_TEXT_HASH,
  createSimulatedTrunkContractProvider,
  provisionalWireRow
} from "./helpers/remote-trunk-peer.js";

// LH-00 contract fakes and flag. Every case runs under a temporary store root
// and a temporary runtime directory derived from TMPDIR; no live state, no
// real account and no network are ever touched.

function makeFixtureDirs() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "lh00-"));
  const storeRoot = join(base, "store");
  const runtimeDir = join(base, "runtime");
  mkdirSync(storeRoot, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  return { base, storeRoot, runtimeDir };
}

function cleanupDirs(dirs) {
  for (const dir of [dirs.base]) rmSync(dir, { recursive: true, force: true });
}

function fixtureKeys(label) {
  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  void label;
  return { privateKeyPem: pair.privateKey, publicKeyPem: pair.publicKey };
}

function fixtureSession(sessionId, launchContext) {
  return {
    sessionId,
    instance: `claude:${sessionId}:abcdef123456`,
    host: "claude",
    name: `session-${sessionId}`,
    startedAt: "2026-11-16T10:00:00.000Z",
    heartbeatAt: "2026-11-16T10:00:30.000Z",
    state: "live",
    interests: { scopes: [], negotiations: [] },
    subscribedTopics: [],
    workStatus: "working",
    ...(launchContext === undefined ? {} : { launchContext })
  };
}

const MESH = "mesh-fixture";
const TENANT = "tenant-fixture";
const ENDPOINT = "https://remote.example/trunk/v1";
const NODE = "node-fixture-1";
const REF = "enr-fixture-1";
const VERSIONS = [1];
const SERVER_TIME = 1700000000000;
const TEST_ENV = { H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1" };
const FIXTURE_NOW = Date.parse("2026-11-16T10:01:00.000Z");
// WET-2.2 clause 17: the tenth signed field. Fictitious client tuple.
const CLIENT_META = Object.freeze({ clientVersion: "h2a/0.98.11", platform: "linux", arch: "x64" });
const PASSKEY_FRESH = "urn:sentropic:loa:passkey-fresh";
const STEP_UP_PROOF_MAX_AGE_MS = 5 * 60_000;

function challengeFor(nonce) {
  return { nonce, meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, serverTime: SERVER_TIME, nodeId: NODE, enrolmentRef: REF };
}

function payloadFor(nonce) {
  return { nonce, meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, serverTime: SERVER_TIME, nodeId: NODE, enrolmentRef: REF, protocolVersions: VERSIONS, clientMeta: CLIENT_META, clientTime: 1700000000000 };
}

test("flag is off by default and only 1 enables it", () => {
  const dirs = makeFixtureDirs();
  try {
    assert.equal(REMOTE_CONTROL_ENV, "H2A_REMOTE_CONTROL");
    assert.equal(isRemoteControlEnabled({}), false);
    assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: "0" }), false);
    assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: "true" }), false);
    assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: "" }), false);
    assert.equal(isRemoteControlEnabled({ H2A_REMOTE_CONTROL: "1" }), true);
    assert.doesNotThrow(() => assertRemoteControlEnabled({ H2A_REMOTE_CONTROL: "1" }));
    assert.throws(
      () => assertRemoteControlEnabled({}),
      (err) => err instanceof Error && err.message.includes("site-side approval")
    );
    assert.equal(REMOTE_CONTROL_DISABLED_REASON, "remote-control-disabled");
    assert.ok(REMOTE_CONTROL_DISABLED_MESSAGE.includes("site-side approval"));
    for (const p of [dirs.storeRoot, dirs.runtimeDir]) {
      assert.ok(resolve(p).startsWith(resolve(process.env.TMPDIR)));
    }
  } finally {
    cleanupDirs(dirs);
  }
});

test("flag off refuses link without creating one", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("flagoff");
    const payload = payloadFor("nonce-flagoff");
    const challenge = challengeFor("nonce-flagoff");
    const signature = signTrunkAuthPayload(payload, keys.privateKeyPem);
    const trunk = new FakeTrunkEndpoint({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: {} });
    trunk.registerFixtureKey({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, enrolmentRef: REF });
    const issued = trunk.issueChallenge(challenge);
    assert.equal(issued.ok, true);
    const refused = trunk.openLink({ challenge: issued.challenge, payload, signature });
    assert.deepEqual({ ok: refused.ok, reason: refused.reason }, { ok: false, reason: "remote-control-disabled" });
    assert.equal(trunk.liveLinkCount(), 0);
    assert.ok(!existsSync(join(dirs.storeRoot, "link.json")));
  } finally {
    cleanupDirs(dirs);
  }
});

test("production flag alone never opens the trunk fake", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("sealed");
    const payload = payloadFor("nonce-sealed");
    const signature = signTrunkAuthPayload(payload, keys.privateKeyPem);
    const trunk = new FakeTrunkEndpoint({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: { H2A_REMOTE_CONTROL: "1" } });
    trunk.registerFixtureKey({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, enrolmentRef: REF });
    const issued = trunk.issueChallenge(challengeFor("nonce-sealed"));
    assert.equal(issued.ok, true);
    const refused = trunk.openLink({ challenge: issued.challenge, payload, signature });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "fakes-sealed");
    assert.equal(trunk.liveLinkCount(), 0);
    // The enrolment fake is sealed the same way.
    const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, env: { H2A_REMOTE_CONTROL: "1" } });
    verifier.registerNode({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, fingerprint: "fp" });
    const enrolPayload = { nodeId: NODE, publicKeyPem: keys.publicKeyPem, deviceName: "dev", nonce: "n-sealed", meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT };
    const enrolSig = signTrunkAuthPayload(enrolPayload, keys.privateKeyPem);
    assert.deepEqual(verifier.verifyRequest({ payload: enrolPayload, signature: enrolSig }), { ok: false, reason: "fakes-sealed" });
  } finally {
    cleanupDirs(dirs);
  }
});

test("fake handshake accepts fixture signature and refuses wrong key", () => {
  const dirs = makeFixtureDirs();
  try {
    const good = fixtureKeys("good");
    const bad = fixtureKeys("bad");
    const trunk = new FakeTrunkEndpoint({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: TEST_ENV });
    trunk.registerFixtureKey({ nodeId: NODE, publicKeyPem: good.publicKeyPem, enrolmentRef: REF });
    const payload = payloadFor("nonce-good");
    const signature = signTrunkAuthPayload(payload, good.privateKeyPem);
    assert.equal(verifyTrunkAuthPayload(payload, signature, good.publicKeyPem), true);
    assert.equal(verifyTrunkAuthPayload(payload, signature, bad.publicKeyPem), false);
    assert.equal(canonicalTrunkJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
    const issued = trunk.issueChallenge(challengeFor("nonce-good"));
    assert.equal(issued.ok, true);
    const opened = trunk.openLink({ challenge: issued.challenge, payload, signature });
    assert.equal(opened.ok, true);
    assert.equal(trunk.liveLinkCount(), 1);
    const replay = trunk.openLink({ challenge: issued.challenge, payload, signature });
    assert.equal(replay.ok, false);
    assert.equal(replay.reason, "challenge-replayed");
    // WET-2.2 clause 17: `clientTime` is a signed diagnostic. A client clock
    // one hour ahead or behind still opens; replaying its nonce still fails.
    for (const [label, skewMs] of [["ahead", 3_600_000], ["behind", -3_600_000]]) {
      const nonce = `nonce-skew-${label}`;
      const skewed = { ...payloadFor(nonce), clientTime: SERVER_TIME + skewMs };
      const skewedSig = signTrunkAuthPayload(skewed, good.privateKeyPem);
      const issuedSkew = trunk.issueChallenge(challengeFor(nonce));
      assert.equal(issuedSkew.ok, true);
      const openedSkew = trunk.openLink({ challenge: issuedSkew.challenge, payload: skewed, signature: skewedSig, now: SERVER_TIME });
      assert.equal(openedSkew.ok, true, `client clock one hour ${label} must open`);
      const replaySkew = trunk.openLink({ challenge: issuedSkew.challenge, payload: skewed, signature: skewedSig, now: SERVER_TIME });
      assert.deepEqual({ ok: replaySkew.ok, reason: replaySkew.reason }, { ok: false, reason: "challenge-replayed" });
    }
    const wrongKeySig = signTrunkAuthPayload(payloadFor("nonce-wrong"), bad.privateKeyPem);
    const issuedWrong = trunk.issueChallenge(challengeFor("nonce-wrong"));
    assert.equal(issuedWrong.ok, true);
    const wrong = trunk.openLink({ challenge: issuedWrong.challenge, payload: payloadFor("nonce-wrong"), signature: wrongKeySig });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.reason, "invalid-signature");
    const wrongTenant = trunk.issueChallenge({ ...challengeFor("nonce-tenant"), tenantId: "other-tenant" });
    assert.equal(wrongTenant.ok, false);
    assert.equal(wrongTenant.reason, "tenant-mismatch");
    const wrongMesh = trunk.issueChallenge({ ...challengeFor("nonce-mesh"), meshId: "other-mesh" });
    assert.equal(wrongMesh.ok, false);
    assert.equal(wrongMesh.reason, "mesh-mismatch");
  } finally {
    cleanupDirs(dirs);
  }
});

test("fake trunk endpoint names the two expiry refusals and refreshes the lease on a verified handshake", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("lifecycle");
    const DAY = 24 * 60 * 60_000;
    const trunk = new FakeTrunkEndpoint({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: TEST_ENV });
    trunk.registerFixtureKey({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, enrolmentRef: REF, approvedAt: SERVER_TIME });
    const open = (nonce, now) => {
      const issued = trunk.issueChallenge(challengeFor(nonce));
      const payload = payloadFor(nonce);
      return trunk.openLink({ challenge: issued.challenge, payload, signature: signTrunkAuthPayload(payload, keys.privateKeyPem), now });
    };
    // Defaults: 24 h lease, 14 d refresh window, 90 d lifetime from approval.
    const first = open("nonce-life-1", SERVER_TIME + DAY);
    assert.equal(first.ok, true);
    assert.deepEqual(first.lease, {
      linkAuthExpiresAt: SERVER_TIME + 2 * DAY,
      refreshExpiresAt: SERVER_TIME + 15 * DAY,
      hardExpiresAt: SERVER_TIME + 90 * DAY
    });
    // Offline past the refresh window, before the hard deadline.
    const lapsed = open("nonce-life-2", SERVER_TIME + 15 * DAY);
    assert.deepEqual({ ok: lapsed.ok, reason: lapsed.reason }, { ok: false, reason: "enrolment-refresh-expired" });
    // Past the hard deadline: that refusal comes first.
    const expired = open("nonce-life-3", SERVER_TIME + 90 * DAY);
    assert.deepEqual({ ok: expired.ok, reason: expired.reason }, { ok: false, reason: "enrolment-hard-expired" });

    // Near the hard deadline the lease and the window are capped by it.
    const capped = new FakeTrunkEndpoint({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: TEST_ENV });
    capped.registerFixtureKey({
      nodeId: NODE, publicKeyPem: keys.publicKeyPem, enrolmentRef: REF,
      approvedAt: SERVER_TIME, refreshExpiresAt: SERVER_TIME + 90 * DAY
    });
    const issued = capped.issueChallenge(challengeFor("nonce-life-4"));
    const payload = payloadFor("nonce-life-4");
    const late = capped.openLink({
      challenge: issued.challenge, payload, signature: signTrunkAuthPayload(payload, keys.privateKeyPem),
      now: SERVER_TIME + 90 * DAY - 60_000
    });
    assert.equal(late.ok, true);
    assert.deepEqual(late.lease, {
      linkAuthExpiresAt: SERVER_TIME + 90 * DAY,
      refreshExpiresAt: SERVER_TIME + 90 * DAY,
      hardExpiresAt: SERVER_TIME + 90 * DAY
    });
  } finally {
    cleanupDirs(dirs);
  }
});

test("cross-tenant challenge replay is refused", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("cross-tenant");
    const trunk = new FakeTrunkEndpoint({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: TEST_ENV });
    trunk.registerFixtureKey({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, enrolmentRef: REF });
    const issued = trunk.issueChallenge(challengeFor("nonce-cross"));
    assert.equal(issued.ok, true);
    const foreignPayload = { ...payloadFor("nonce-cross"), tenantId: "other-tenant" };
    const foreignSig = signTrunkAuthPayload(foreignPayload, keys.privateKeyPem);
    const foreign = trunk.openLink({ challenge: issued.challenge, payload: foreignPayload, signature: foreignSig });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.reason, "tenant-mismatch");
    // A tampered challenge presented with a valid payload never opens.
    const tampered = { ...challengeFor("nonce-cross"), serverTime: SERVER_TIME + 1 };
    const payload = payloadFor("nonce-cross");
    const sig = signTrunkAuthPayload(payload, keys.privateKeyPem);
    const refused = trunk.openLink({ challenge: tampered, payload, signature: sig });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "challenge-mismatch");
    assert.equal(trunk.liveLinkCount(), 0);
  } finally {
    cleanupDirs(dirs);
  }
});

test("canonicalTrunkJson omits undefined and rejects non-finite numbers", () => {
  assert.equal(canonicalTrunkJson({ b: undefined, a: 1 }), '{"a":1}');
  assert.throws(() => canonicalTrunkJson({ a: Number.NaN }), /canonicalize: non-finite/);
  assert.throws(() => canonicalTrunkJson({ a: Number.POSITIVE_INFINITY }), /canonicalize: non-finite/);
});

test("fake enrolment verifier checks possession and assurance", () => {
  const dirs = makeFixtureDirs();
  try {
    const good = fixtureKeys("enrol-good");
    const bad = fixtureKeys("enrol-bad");
    const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, env: TEST_ENV });
    verifier.registerNode({ nodeId: NODE, publicKeyPem: good.publicKeyPem, fingerprint: "fixture-fingerprint-1" });
    const payload = { nodeId: NODE, publicKeyPem: good.publicKeyPem, deviceName: "fixture-device", nonce: "nonce-enrol-1", meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clientMeta: CLIENT_META };
    // WET-2.2 clause 9: a request without the signed client tuple is refused.
    const { clientMeta: _withoutTuple, ...bare } = payload;
    assert.deepEqual(
      verifier.verifyRequest({ payload: bare, signature: signTrunkAuthPayload(bare, good.privateKeyPem) }),
      { ok: false, reason: "client-meta-invalid" }
    );
    const oversized = { ...payload, clientMeta: { ...CLIENT_META, arch: "x".repeat(33) } };
    assert.deepEqual(
      verifier.verifyRequest({ payload: oversized, signature: signTrunkAuthPayload(oversized, good.privateKeyPem) }),
      { ok: false, reason: "client-meta-invalid" }
    );
    // The tuple is inside the signed bytes: swapping it after signing never verifies.
    const goodSig = signTrunkAuthPayload(payload, good.privateKeyPem);
    const swapped = { ...payload, clientMeta: { ...CLIENT_META, platform: "darwin" } };
    assert.deepEqual(verifier.verifyRequest({ payload: swapped, signature: goodSig }), { ok: false, reason: "invalid-signature" });
    const verified = verifier.verifyRequest({ payload, signature: goodSig });
    assert.equal(verified.ok, true);
    // Clause 10: the site shows the client tuple (clientFamily, platform, arch).
    assert.deepEqual(verified.client, { clientFamily: "h2a/0", platform: "linux", arch: "x64" });
    assert.equal(typeof verified.ceremonyRef, "string");
    assert.ok(verified.ceremonyRef.length > 0);
    const proofFor = (jti) => ({ purpose: "enrol-approve", targetId: verified.ceremonyRef, jti, issuedAt: SERVER_TIME });
    const badPayload = { ...payload, nonce: "nonce-enrol-2" };
    const badSig = signTrunkAuthPayload(badPayload, bad.privateKeyPem);
    const badResult = verifier.verifyRequest({ payload: badPayload, signature: badSig });
    assert.equal(badResult.ok, false);
    assert.equal(badResult.reason, "invalid-signature");
    const refused = verifier.approve({ nodeId: NODE, approval: { client: "remote", acr: "phr", amr: ["user"], authTime: SERVER_TIME }, stepUpProof: proofFor("jti-weak"), usages: ["sessions.operate"], now: SERVER_TIME });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "assurance-insufficient");
    const approved = verifier.approve({ nodeId: NODE, approval: { client: "remote", acr: PASSKEY_FRESH, amr: ["hwk", "user", "mfa"], authTime: SERVER_TIME }, stepUpProof: proofFor("jti-good"), usages: ["sessions.operate"], now: SERVER_TIME });
    assert.equal(approved.ok, true);
    assert.equal(verifier.isLive(NODE), true);
    verifier.revoke({ nodeId: NODE });
    assert.equal(verifier.isLive(NODE), false);
  } finally {
    cleanupDirs(dirs);
  }
});

test("enrolment fake refuses when the flag is off", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("enrol-flagoff");
    const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, env: {} });
    verifier.registerNode({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, fingerprint: "fp" });
    const payload = { nodeId: NODE, publicKeyPem: keys.publicKeyPem, deviceName: "dev", nonce: "n-flagoff", meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT };
    const sig = signTrunkAuthPayload(payload, keys.privateKeyPem);
    assert.deepEqual(verifier.verifyRequest({ payload, signature: sig }), { ok: false, reason: "remote-control-disabled" });
    const approved = verifier.approve({ nodeId: NODE, approval: { client: "remote", acr: "urn:sentropic:loa:passkey-fresh", amr: ["hwk", "user", "mfa"], authTime: SERVER_TIME }, usages: ["sessions.operate"], now: SERVER_TIME });
    assert.deepEqual(approved, { ok: false, reason: "remote-control-disabled" });
  } finally {
    cleanupDirs(dirs);
  }
});

test("enrolment approve requires prior proof of possession", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("enrol-possession");
    const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, env: TEST_ENV });
    verifier.registerNode({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, fingerprint: "fp" });
    const approval = { client: "remote", acr: "urn:sentropic:loa:passkey-fresh", amr: ["hwk", "user", "mfa"], authTime: SERVER_TIME };
    const refused = verifier.approve({ nodeId: NODE, approval, usages: ["sessions.operate"], now: SERVER_TIME });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "not-verified");
    assert.equal(verifier.isLive(NODE), false);
  } finally {
    cleanupDirs(dirs);
  }
});

test("enrolment nonce is consumed after one successful verify", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("enrol-nonce");
    const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, env: TEST_ENV });
    verifier.registerNode({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, fingerprint: "fp" });
    const payload = { nodeId: NODE, publicKeyPem: keys.publicKeyPem, deviceName: "dev", nonce: "n-once", meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clientMeta: CLIENT_META };
    const sig = signTrunkAuthPayload(payload, keys.privateKeyPem);
    assert.equal(verifier.verifyRequest({ payload, signature: sig }).ok, true);
    assert.deepEqual(verifier.verifyRequest({ payload, signature: sig }), { ok: false, reason: "nonce-replayed" });
  } finally {
    cleanupDirs(dirs);
  }
});

test("enrolment binds tenant, endpoint and presented key", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("enrol-bind");
    const other = fixtureKeys("enrol-bind-other");
    const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, env: TEST_ENV });
    verifier.registerNode({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, fingerprint: "fp" });
    const base = { nodeId: NODE, publicKeyPem: keys.publicKeyPem, deviceName: "dev", nonce: "n-bind", meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clientMeta: CLIENT_META };
    const keyMismatchSig = signTrunkAuthPayload({ ...base, publicKeyPem: other.publicKeyPem }, keys.privateKeyPem);
    assert.deepEqual(
      verifier.verifyRequest({ payload: { ...base, publicKeyPem: other.publicKeyPem }, signature: keyMismatchSig }),
      { ok: false, reason: "key-mismatch" }
    );
    const tenantPayload = { ...base, nonce: "n-bind-tenant", tenantId: "other-tenant" };
    assert.deepEqual(
      verifier.verifyRequest({ payload: tenantPayload, signature: signTrunkAuthPayload(tenantPayload, keys.privateKeyPem) }),
      { ok: false, reason: "tenant-mismatch" }
    );
    const endpointPayload = { ...base, nonce: "n-bind-endpoint", endpoint: "https://other.example/trunk/v1" };
    assert.deepEqual(
      verifier.verifyRequest({ payload: endpointPayload, signature: signTrunkAuthPayload(endpointPayload, keys.privateKeyPem) }),
      { ok: false, reason: "endpoint-mismatch" }
    );
  } finally {
    cleanupDirs(dirs);
  }
});

test("enrolment approve demands a single-use step-up proof bound to the ceremony, for every usage", () => {
  const dirs = makeFixtureDirs();
  try {
    const keys = fixtureKeys("enrol-step-up");
    const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, env: TEST_ENV });
    verifier.registerNode({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, fingerprint: "fp" });
    const openCeremony = (nonce) => {
      const payload = { nodeId: NODE, publicKeyPem: keys.publicKeyPem, deviceName: "dev", nonce, meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clientMeta: CLIENT_META };
      return verifier.verifyRequest({ payload, signature: signTrunkAuthPayload(payload, keys.privateKeyPem) });
    };
    const first = openCeremony("n-step-up-1");
    assert.equal(first.ok, true);
    const approval = { client: "remote", acr: PASSKEY_FRESH, amr: ["hwk", "user", "mfa"], authTime: SERVER_TIME };
    const proof = (overrides = {}) => ({ purpose: "enrol-approve", targetId: first.ceremonyRef, jti: "jti-1", issuedAt: SERVER_TIME, ...overrides });
    const attempt = (extra = {}) => verifier.approve({ nodeId: NODE, approval, usages: ["sessions.operate"], now: SERVER_TIME, ...extra });

    // A recent site session is no approval (WET-2.2 clause 12): the proof is mandatory.
    assert.deepEqual(attempt(), { ok: false, reason: "step-up-required" });
    // The initial site login never stands in for an enrolment approval.
    assert.deepEqual(attempt({ stepUpProof: proof({ purpose: "site-login" }) }), { ok: false, reason: "step-up-required" });
    // A proof minted for another ceremony.
    assert.deepEqual(attempt({ stepUpProof: proof({ targetId: "cer-of-another-request" }) }), { ok: false, reason: "step-up-target-mismatch" });
    // Older than maxStepUpProofAge (5 minutes).
    assert.deepEqual(
      attempt({ stepUpProof: proof(), now: SERVER_TIME + STEP_UP_PROOF_MAX_AGE_MS + 1 }),
      { ok: false, reason: "step-up-proof-expired" }
    );
    // passkey-fresh and amr ⊇ {hwk, user, mfa} are required for every usage, observation included.
    assert.deepEqual(
      attempt({ approval: { ...approval, acr: "phr" }, stepUpProof: proof(), usages: ["sessions.observe"] }),
      { ok: false, reason: "assurance-insufficient" }
    );
    assert.deepEqual(
      attempt({ approval: { ...approval, amr: ["hwk", "user"] }, stepUpProof: proof(), usages: ["sessions.observe"] }),
      { ok: false, reason: "assurance-insufficient" }
    );
    // `sessions.*` is grantable only from the remote client.
    assert.deepEqual(
      attempt({ approval: { ...approval, client: "other" }, stepUpProof: proof() }),
      { ok: false, reason: "client-mismatch" }
    );
    assert.equal(verifier.isLive(NODE), false, "a refusal neither approves nor spends the proof");

    // Accepted at exactly five minutes; the jti is then spent.
    assert.deepEqual(attempt({ stepUpProof: proof(), now: SERVER_TIME + STEP_UP_PROOF_MAX_AGE_MS }), { ok: true });
    assert.equal(verifier.isLive(NODE), true);
    const second = openCeremony("n-step-up-2");
    assert.equal(second.ok, true);
    assert.notEqual(second.ceremonyRef, first.ceremonyRef, "every request opens its own ceremony");
    assert.deepEqual(
      attempt({ stepUpProof: proof({ targetId: second.ceremonyRef }) }),
      { ok: false, reason: "step-up-already-consumed" }
    );
    // A fresh jti still bound to the first ceremony does not approve the second.
    assert.deepEqual(attempt({ stepUpProof: proof({ jti: "jti-2" }) }), { ok: false, reason: "step-up-target-mismatch" });
    assert.deepEqual(attempt({ stepUpProof: proof({ jti: "jti-2", targetId: second.ceremonyRef }) }), { ok: true });
  } finally {
    cleanupDirs(dirs);
  }
});

test("WET-2.2 client tuple: one source for clientMeta and a deterministic clientFamily", async () => {
  const { clientFamilyOf, currentClientMeta } = await import("../dist/runtime/remote-agent/client-meta.js");
  assert.equal(clientFamilyOf("h2a/0.98.11"), "h2a/0");
  assert.equal(clientFamilyOf("h2a/1.0.0-rc.1"), "h2a/1");
  assert.equal(clientFamilyOf("h2a"), "h2a");
  const meta = currentClientMeta();
  assert.deepEqual(Object.keys(meta).sort(), ["arch", "clientVersion", "platform"]);
  assert.equal(isTrunkRecord(authRecord(meta)), true, "the wire validator accepts the three fields");
  for (const [field, value] of Object.entries(meta)) {
    assert.match(value, /^[A-Za-z0-9._/+-]{1,32}$/, `${field} stays inside the emitted alphabet`);
  }
  const pkg = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8"));
  assert.equal(meta.clientVersion, `h2a/${pkg.version}`.slice(0, 32));
  assert.equal(meta.platform, process.platform);
  assert.equal(meta.arch, process.arch);
  assert.deepEqual(currentClientMeta(), meta, "two calls yield the same tuple");
});

test("catalogue snapshot round-trips through projector types", () => {
  const dirs = makeFixtureDirs();
  try {
    const native = fixtureSession("sess-native", { cwd: "/hostile/home/secret", command: "hostile-command", nativePty: { session: "h2a-x" } });
    const tmuxed = fixtureSession("sess-tmux", { cwd: "/hostile/home", command: "hostile", tmux: { session: "h2a-y", pane: "%1" } });
    const unknown = fixtureSession("sess-unknown", { cwd: "/hostile", command: "hostile" });
    const rows = [native, tmuxed, unknown].map((s) => projectCatalogueRow(s));
    const nativeRow = rows.find((r) => r.sessionId === "sess-native");
    assert.equal(nativeRow.hostKind, "native");
    assert.equal(nativeRow.operable, true);
    const tmuxRow = rows.find((r) => r.sessionId === "sess-tmux");
    assert.equal(tmuxRow.hostKind, "tmux");
    assert.equal(tmuxRow.operable, false);

    const provider = createSimulatedTrunkContractProvider();
    const stager = new CatalogueSliceStager({ expectedNodeId: "node-lh00" });
    let cursor = null;
    let catSeq = 1;
    let seq = 1;
    const wireTexts = [];
    for (;;) {
      const prepared = provider.prepareNextCatalogueRecord({
        mode: "snapshot",
        nodeId: "node-lh00",
        snapId: "snap-lh00",
        rows,
        truncatedRows: 0,
        cursor,
        nextCatSeq: catSeq,
        nextSeq: seq
      });
      if (!prepared) break;
      const frame = provider.encodeFrame(prepared.record);
      const decoded = provider.decodeFrame(frame);
      assert.equal(decoded.ok, true);
      assert.equal(isTrunkRecord(decoded.record), true);
      assert.equal(containsForbiddenLocalField(decoded.record), false);
      wireTexts.push(canonicalTrunkJson(decoded.record));
      const res = stager.ingest(decoded.record, decoded.encodedBodyBytes);
      assert.equal(res.ok, true);
      catSeq += 1;
      seq += 1;
      if (!prepared.nextCursor) break;
      cursor = prepared.nextCursor;
    }
    const wireCombined = wireTexts.join("\n");
    assert.ok(!wireCombined.includes("/hostile"));
    assert.ok(!wireCombined.includes("hostile-command"));
    const slice = stager.getSlice();
    assert.equal(slice.rows.length, 3);
    assert.equal(slice.rows.find((r) => r.sid === "sess-native").terminalHost, "native");
    assert.equal(slice.rows.find((r) => r.sid === "sess-native").operable, true);
    assert.equal(slice.rows.find((r) => r.sid === "sess-tmux").terminalHost, "tmux");
    assert.equal(slice.rows.find((r) => r.sid === "sess-tmux").operable, false);
    const manual = projectCatalogueRow(native);
    assert.equal(manual.hostKind, "native");
    assert.ok(!JSON.stringify(manual).includes("hostile"));
  } finally {
    cleanupDirs(dirs);
  }
});

test("catalogue parse rejects keys outside the whitelist", () => {
  const dirs = makeFixtureDirs();
  try {
    const native = fixtureSession("sess-wl", { cwd: "/x", command: "y", nativePty: { session: "h2a-w" } });
    const row = projectCatalogueRow(native);
    const wire = provisionalWireRow(row);
    const ALLOWED_WIRE_KEYS = new Set([
      "sid", "instanceId", "instanceStatus", "cliHost", "name", "workspaceLabel",
      "startedAt", "heartbeatAt", "workStatus", "terminalHost", "operable", "excluded"
    ]);
    for (const k of Object.keys(wire)) {
      assert.ok(ALLOWED_WIRE_KEYS.has(k), `provisional wire row emitted unexpected key ${k}`);
    }
    const serialized = canonicalTrunkJson(wire);
    for (const hostile of ["path", "env", "endpoints", "pid", "commandLine", "coordinates", "fileEndpoint", "extra"]) {
      assert.equal(serialized.includes(`"${hostile}":`), false);
    }
    assert.equal(isTrunkRecord({ v: 1, t: "cat.snapshot", ch: 1, s: 1, at: 1, rows: [wire] }), false);
    assert.equal(
      isTrunkRecord({ v: 1, t: "cat.snapshot.part", ch: 1, s: 1, catSeq: 1, nodeId: "node-1", snapId: "snap-1", part: 0, rows: [wire] }),
      true
    );
    assert.equal(
      isTrunkRecord({ v: 1, t: "cat.snapshot.part", ch: 1, s: 1, catSeq: 1, nodeId: "node-1", snapId: "snap-1", part: 0, rows: ["not-an-object"] }),
      false
    );
  } finally {
    cleanupDirs(dirs);
  }
});

test("inventory reports native, tmux and unknown shares from fixtures", () => {
  const dirs = makeFixtureDirs();
  try {
    const native1 = fixtureSession("inv-native-1", { cwd: "/tmp/f", command: "x", nativePty: { session: "h2a-a" } });
    const native2 = fixtureSession("inv-native-2", { cwd: "/tmp/f", command: "x", nativePty: { session: "h2a-b" } });
    const tmuxed = fixtureSession("inv-tmux-1", { cwd: "/tmp/f", command: "x", tmux: { session: "h2a-c", pane: "%2" } });
    const unknown = fixtureSession("inv-unknown-1", { cwd: "/tmp/f", command: "x" });
    const registryOnly = { id: "reg-1", instance: "claude:reg-only:abcdef123456", roles: [], scopes: [], capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: "2026-11-16T10:00:00.000Z" };
    const inventory = buildFleetInventory({ sessions: [native1, native2, tmuxed, unknown], registrations: [registryOnly], env: {} });
    assert.equal(inventory.total, 5);
    assert.equal(inventory.native, 2);
    assert.equal(inventory.tmux, 1);
    assert.equal(inventory.unknown, 2);
    assert.equal(inventory.fleetValve, "native");
    assert.equal(inventory.defaultHostForNew, "native");
    assert.equal(inventory.presenceCoverage.withPresence, 4);
    assert.equal(inventory.presenceCoverage.withoutPresence, 1);
    assert.ok(Math.abs(inventory.shares.native - 0.4) < 1e-9);
    assert.ok(Math.abs(inventory.shares.tmux - 0.2) < 1e-9);
    assert.ok(Math.abs(inventory.shares.unknown - 0.4) < 1e-9);
    const tmuxValve = buildFleetInventory({ sessions: [native1], registrations: [], env: { H2A_SESSION_HOST: "TMUX" } });
    assert.equal(tmuxValve.fleetValve, "tmux");
    assert.equal(tmuxValve.defaultHostForNew, "tmux");
    assert.equal(resolveFleetValve({}), "native");
    assert.equal(resolveFleetValve({ H2A_SESSION_HOST: "tmux" }), "tmux");
    assert.equal(classifyLaunchHost({ cwd: "/x", command: "y", nativePty: { session: "s" } }), "native");
    assert.equal(classifyLaunchHost({ cwd: "/x", command: "y", tmux: { session: "s", pane: "%1" } }), "tmux");
    assert.equal(classifyLaunchHost({ cwd: "/x", command: "y" }), "unknown");
    assert.equal(classifyLaunchHost(undefined), "unknown");
  } finally {
    cleanupDirs(dirs);
  }
});

test("inventory dedupes registry journal history per instance", () => {
  const dirs = makeFixtureDirs();
  try {
    const native = fixtureSession("inv-dedupe", { cwd: "/tmp/f", command: "x", nativePty: { session: "h2a-d" } });
    const repeated = Array.from({ length: 30 }, (_, i) => ({
      id: `reg-dup-${i}`,
      instance: "claude:reg-dup:abcdef123456",
      roles: [], scopes: [], capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [],
      createdAt: "2026-11-16T10:00:00.000Z"
    }));
    const covered = { id: "reg-covered", instance: native.instance, roles: [], scopes: [], capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: "2026-11-16T10:00:00.000Z" };
    const inventory = buildFleetInventory({ sessions: [native], registrations: [...repeated, covered], env: {} });
    assert.equal(inventory.total, 2);
    assert.equal(inventory.native, 1);
    assert.equal(inventory.unknown, 1);
    assert.ok(Math.abs(inventory.shares.native - 0.5) < 1e-9);
    assert.equal(inventory.presenceCoverage.withPresence, 1);
    assert.equal(inventory.presenceCoverage.withoutPresence, 1);
  } finally {
    cleanupDirs(dirs);
  }
});

test("inventory from root reads fixture files only", () => {
  const dirs = makeFixtureDirs();
  try {
    const presenceDir = join(dirs.storeRoot, "presence");
    const registryDir = join(dirs.storeRoot, "registry");
    mkdirSync(presenceDir, { recursive: true });
    mkdirSync(registryDir, { recursive: true });
    const native = fixtureSession("root-native", { cwd: "/fixture", command: "fixture", nativePty: { session: "h2a-root" } });
    const unknown = fixtureSession("root-unknown", { cwd: "/fixture", command: "fixture" });
    writeFileSync(join(presenceDir, "root-native.json"), `${JSON.stringify(native)}\n`, "utf8");
    writeFileSync(join(presenceDir, "root-unknown.json"), `${JSON.stringify(unknown)}\n`, "utf8");
    const reg = { id: "reg-root", instance: "claude:root-reg:abcdef123456", roles: [], scopes: [], capabilities: [], endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: "2026-11-16T10:00:00.000Z" };
    writeFileSync(join(registryDir, "instances.jsonl"), `${JSON.stringify(reg)}\n`, "utf8");
    const inventory = buildFleetInventoryFromRoot(dirs.storeRoot, {}, { now: FIXTURE_NOW });
    assert.equal(inventory.total, 3);
    assert.equal(inventory.native, 1);
    assert.equal(inventory.unknown, 2);
    assert.equal(inventory.presenceCoverage.withPresence, 2);
    assert.equal(inventory.presenceCoverage.withoutPresence, 1);
    const left = readdirSync(dirs.runtimeDir);
    assert.deepEqual(left, []);
    for (const p of [dirs.storeRoot, dirs.runtimeDir]) {
      assert.ok(resolve(p).startsWith(resolve(process.env.TMPDIR)));
    }
  } finally {
    cleanupDirs(dirs);
  }
});

test("inventory from root excludes expired presences from shares and coverage", () => {
  const dirs = makeFixtureDirs();
  try {
    const presenceDir = join(dirs.storeRoot, "presence");
    const registryDir = join(dirs.storeRoot, "registry");
    mkdirSync(presenceDir, { recursive: true });
    mkdirSync(registryDir, { recursive: true });
    const fresh = fixtureSession("root-fresh", { cwd: "/fixture", command: "fixture", nativePty: { session: "h2a-fresh" } });
    const stale = { ...fixtureSession("root-stale", { cwd: "/fixture", command: "fixture", nativePty: { session: "h2a-stale" } }), heartbeatAt: "2026-11-16T09:00:00.000Z" };
    writeFileSync(join(presenceDir, "root-fresh.json"), `${JSON.stringify(fresh)}\n`, "utf8");
    writeFileSync(join(presenceDir, "root-stale.json"), `${JSON.stringify(stale)}\n`, "utf8");
    const inventory = buildFleetInventoryFromRoot(dirs.storeRoot, {}, { now: FIXTURE_NOW });
    assert.equal(inventory.total, 1);
    assert.equal(inventory.native, 1);
    assert.equal(inventory.tmux, 0);
    assert.equal(inventory.unknown, 0);
    assert.equal(inventory.presenceCoverage.withPresence, 1);
    assert.equal(inventory.presenceCoverage.withoutPresence, 0);
    assert.equal(inventory.presenceCoverage.ratio, 1);
  } finally {
    cleanupDirs(dirs);
  }
});

const WET2_SECTION6_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/wet2/section6.md");
const FAKES_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "helpers/remote-trunk-fakes.js");
const PEER_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "helpers/remote-trunk-peer.js");
const LH06_TEST_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "remote-agent-lh06.test.js");

const WET2_R7_TEXT_HASH = ["0c0069544d0efbc115f142b9435d14a7", "80c401a43b1b77aa49066048516ac050"].join("");
const WET2_R11_TEXT_HASH = ["b3c8a8fa7f3eff0c7066d0618c6d4fae", "1ce7f018e4ce58439e0598f23975035c"].join("");
const WET2_SECTION6_BYTES = 77451;

test("WET-2.2 gate 1: WET2_TEXT_HASH matches normalized SHA-256 of pinned section6.md", () => {
  const raw = readFileSync(WET2_SECTION6_PATH, "utf8").replace(/\r\n/g, "\n");
  const digest = createHash("sha256").update(raw, "utf8").digest("hex");
  assert.equal(digest, WET2_TEXT_HASH);
  assert.equal(PINNED_WET2_TEXT_HASH, WET2_TEXT_HASH);
});

test("WET-2.2 gate 2: section6.md shape starts with ## 6., excludes ## 7., names WET-2.2 and is 77451 bytes", () => {
  const bytes = readFileSync(WET2_SECTION6_PATH);
  assert.equal(bytes.byteLength, WET2_SECTION6_BYTES);
  assert.equal(bytes.subarray(0, 6).toString("utf8"), "## 6. ");
  const lines = bytes.toString("utf8").split("\n");
  assert.equal(lines.some((line) => line.startsWith("## 7. ")), false);
  assert.equal(lines[0].includes("WET-2.2"), true);
});

test("WET-2.2 gate 3: mutated section6 text fails contract assertions and fakes", () => {
  const raw = readFileSync(WET2_SECTION6_PATH, "utf8").replace(/\r\n/g, "\n");
  assert.equal(raw.includes("4 096"), true);
  const mutated = raw.replace("4 096", "4 097");
  const mutatedHash = createHash("sha256").update(mutated, "utf8").digest("hex");
  assert.notEqual(mutatedHash, WET2_TEXT_HASH);
  const versionCheck = assertFixtureContractVersion({ wet2TextHash: mutatedHash });
  assert.equal(versionCheck.ok, false);
  assert.equal(versionCheck.reason, "wet2-hash-mismatch");

  const keys = fixtureKeys("mutated-wet2");
  const trunk = new FakeTrunkEndpoint({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: TEST_ENV, wet2TextHash: mutatedHash });
  trunk.registerFixtureKey({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, enrolmentRef: REF });
  const ch = challengeFor("nonce-mutated");
  trunk.issueChallenge(ch);
  const p = payloadFor("nonce-mutated");
  const openRes = trunk.openLink({ challenge: ch, payload: p, signature: signTrunkAuthPayload(p, keys.privateKeyPem) });
  assert.equal(openRes.ok, false);
  assert.equal(openRes.reason, "wet2-hash-mismatch");

  const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: TEST_ENV, wet2TextHash: mutatedHash });
  verifier.registerNode({ nodeId: NODE, publicKeyPem: keys.publicKeyPem, fingerprint: "fp" });
  const ep = { nodeId: NODE, publicKeyPem: keys.publicKeyPem, deviceName: "dev", nonce: "n-mut", meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT };
  const verRes = verifier.verifyRequest({ payload: ep, signature: signTrunkAuthPayload(ep, keys.privateKeyPem) });
  assert.equal(verRes.ok, false);
  assert.equal(verRes.reason, "wet2-hash-mismatch");

  assert.throws(() => createSimulatedTrunkContractProvider({ wet2TextHash: mutatedHash }), /wet2TextHash-mismatch/);
});

test("WET-2.2 gate 4: CRLF-converted section6 yields identical hash after LF normalization", () => {
  const lf = readFileSync(WET2_SECTION6_PATH, "utf8").replace(/\r\n/g, "\n");
  const crlf = lf.replace(/\n/g, "\r\n");
  const normalized = crlf.replace(/\r\n/g, "\n");
  const digest = createHash("sha256").update(normalized, "utf8").digest("hex");
  assert.equal(digest, WET2_TEXT_HASH);
});

test("WET-2.2 gate 5: single source of truth — r7 and r11 hashes removed from fakes, peer and lh06 test", () => {
  for (const filePath of [FAKES_PATH, PEER_PATH, LH06_TEST_PATH]) {
    const content = readFileSync(filePath, "utf8");
    assert.equal(content.includes(WET2_R7_TEXT_HASH), false, `old r7 hash must not remain in ${filePath}`);
    assert.equal(content.includes(WET2_R11_TEXT_HASH), false, `old r11 hash must not remain in ${filePath}`);
  }
  const peerSrc = readFileSync(PEER_PATH, "utf8");
  assert.match(peerSrc, /from\s+["']\.\/remote-trunk-fakes\.js["']/);
});

test("WET-2.2 gate 6: single contractVersion WET-2.2 across all fakes providers", () => {
  const trunk = new FakeTrunkEndpoint({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: TEST_ENV });
  const verifier = new FakeEnrolmentVerifier({ tenantId: TENANT, endpoint: ENDPOINT, meshId: MESH, env: TEST_ENV });
  const peerContract = createSimulatedTrunkContractProvider();
  assert.equal(FIXTURE_CONTRACT_METADATA.contractVersion, "WET-2.2");
  assert.equal(trunk.metadata().contractVersion, "WET-2.2");
  assert.equal(verifier.metadata().contractVersion, "WET-2.2");
  assert.equal(peerContract.wet2TextHash, WET2_TEXT_HASH);
  const fakesSrc = readFileSync(FAKES_PATH, "utf8");
  assert.equal(fakesSrc.includes('"WET-2"'), false, 'fakes.js must not contain standalone "WET-2"');
  assert.equal(fakesSrc.includes('"WET-2.1"'), false, 'fakes.js must not contain "WET-2.1"');
});

// ---------------------------------------------------------------------------
// LH-W22 increment 2 — WET-2.2 wire shapes (spec r16 §7.2). The validator and
// the simulated peer move together; the client behaviour is unchanged here.
// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));
const WIRE_SHAPES_TYPED_PATH = resolve(HERE, "fixtures/wet2/wire-shapes-typed.ts");
const ISO_A = "2026-12-05T10:00:00.000Z";
const ISO_B = "2026-12-18T10:00:00.000Z";
const ISO_C = "2027-03-04T10:00:00.000Z";
const PROBE_22 = "AbCdEfGhIjKlMnOpQrSt_-";

function wireRecord(t, fields = {}, ch = 0) {
  return { v: 1, t, ch, s: 1, ...fields };
}

function authRecord(clientMeta) {
  return wireRecord("auth", {
    nodeId: NODE,
    enrolmentRef: REF,
    protocolVersions: VERSIONS,
    clientTime: SERVER_TIME,
    signature: "c2lnbmF0dXJl",
    ...(clientMeta === undefined ? {} : { clientMeta })
  });
}

function readyRecord(overrides = {}) {
  const rec = wireRecord("ready", {
    linkGeneration: 1,
    serverTime: ISO_A,
    bindNonce: PROBE_22,
    syncGeneration: 1,
    stateSync: "full",
    linkAuthExpiresAt: ISO_A,
    refreshExpiresAt: ISO_B,
    hardExpiresAt: ISO_C,
    stepUpRequired: false,
    ...overrides
  });
  for (const [key, value] of Object.entries(rec)) {
    if (value === undefined) delete rec[key];
  }
  return rec;
}

test("WET-2.2 wire shapes: auth requires clientMeta with three bounded printable ASCII fields", () => {
  const meta = { clientVersion: "h2a/0.98.12", platform: "linux", arch: "x64" };
  assert.equal(isTrunkRecord(authRecord(undefined)), false, "auth without clientMeta is invalid");
  assert.equal(isTrunkRecord(authRecord(meta)), true);
  assert.equal(isTrunkRecord(authRecord({ ...meta, clientVersion: "v".repeat(32) })), true, "32 bytes is the upper bound");
  assert.equal(isTrunkRecord(authRecord({ ...meta, platform: "!#$%&'()*+,-./:;<=>?@[]^_`{|}~" })), true, "0x21..0x7E without quote and backslash");
  for (const field of ["clientVersion", "platform", "arch"]) {
    assert.equal(isTrunkRecord(authRecord({ ...meta, [field]: "x".repeat(33) })), false, `${field} of 33 bytes`);
    assert.equal(isTrunkRecord(authRecord({ ...meta, [field]: "" })), false, `${field} empty`);
    const missing = { ...meta };
    delete missing[field];
    assert.equal(isTrunkRecord(authRecord(missing)), false, `${field} missing`);
    assert.equal(isTrunkRecord(authRecord({ ...meta, [field]: 7 })), false, `${field} not a string`);
    assert.equal(isTrunkRecord(authRecord({ ...meta, [field]: 'a"b' })), false, `${field} with a double quote`);
    assert.equal(isTrunkRecord(authRecord({ ...meta, [field]: "a\\b" })), false, `${field} with a backslash`);
    assert.equal(isTrunkRecord(authRecord({ ...meta, [field]: "a b" })), false, `${field} with a space`);
    assert.equal(isTrunkRecord(authRecord({ ...meta, [field]: "a\tb" })), false, `${field} with a control byte`);
    assert.equal(isTrunkRecord(authRecord({ ...meta, [field]: "café" })), false, `${field} with a non-ASCII byte`);
  }
  assert.equal(isTrunkRecord(authRecord("h2a/0.98.12")), false, "clientMeta must be an object");
  assert.equal(isTrunkRecord(authRecord([meta])), false, "clientMeta must not be an array");
  assert.equal(isTrunkRecord(authRecord(null)), false, "clientMeta must not be null");
});

test("WET-2.2 wire shapes: ready carries the five lifecycle scalars", () => {
  const r11Ready = wireRecord("ready", { linkGeneration: 1, serverTime: ISO_A, bindNonce: PROBE_22, syncGeneration: 1, stateSync: "full" });
  assert.equal(isTrunkRecord(r11Ready), false, "the r11 ready shape is no longer valid");
  assert.equal(isTrunkRecord(readyRecord()), true);
  assert.equal(isTrunkRecord(readyRecord({ stepUpRequired: true, expiryWarningDays: 7 })), true);
  assert.equal(isTrunkRecord(readyRecord({ expiryWarningDays: 0 })), true);
  for (const field of ["linkAuthExpiresAt", "refreshExpiresAt", "hardExpiresAt"]) {
    assert.equal(isTrunkRecord(readyRecord({ [field]: undefined })), false, `${field} missing`);
    assert.equal(isTrunkRecord(readyRecord({ [field]: "2026-12-05T10:00:00Z" })), false, `${field} of 20 bytes`);
    assert.equal(isTrunkRecord(readyRecord({ [field]: "2026-12-05T10:00:00.000+00" })), false, `${field} not UTC Z`);
    assert.equal(isTrunkRecord(readyRecord({ [field]: Date.parse(ISO_A) })), false, `${field} as a number`);
  }
  assert.equal(isTrunkRecord(readyRecord({ stepUpRequired: undefined })), false, "stepUpRequired missing");
  assert.equal(isTrunkRecord(readyRecord({ stepUpRequired: "false" })), false, "stepUpRequired must be a boolean");
  assert.equal(isTrunkRecord(readyRecord({ expiryWarningDays: -1 })), false);
  assert.equal(isTrunkRecord(readyRecord({ expiryWarningDays: 1.5 })), false);
  assert.equal(isTrunkRecord(readyRecord({ expiryWarningDays: "7" })), false);
});

test("WET-2.2 wire shapes: ping and pong echo an optional 22-character base64url probeId", () => {
  for (const t of ["ping", "pong"]) {
    assert.equal(isTrunkRecord(wireRecord(t, { at: SERVER_TIME })), true, `${t} without probeId`);
    assert.equal(isTrunkRecord(wireRecord(t, { at: SERVER_TIME, probeId: PROBE_22 })), true, `${t} with 22 characters`);
    assert.equal(isTrunkRecord(wireRecord(t, { at: SERVER_TIME, probeId: PROBE_22.slice(0, 21) })), false, `${t} with 21 characters`);
    assert.equal(isTrunkRecord(wireRecord(t, { at: SERVER_TIME, probeId: `${PROBE_22}A` })), false, `${t} with 23 characters`);
    assert.equal(isTrunkRecord(wireRecord(t, { at: SERVER_TIME, probeId: `${PROBE_22}==` })), false, `${t} with padding`);
    assert.equal(isTrunkRecord(wireRecord(t, { at: SERVER_TIME, probeId: `${PROBE_22.slice(0, 21)}+` })), false, `${t} with a base64 (not url) character`);
    assert.equal(isTrunkRecord(wireRecord(t, { at: SERVER_TIME, probeId: 42 })), false, `${t} with a numeric probeId`);
    assert.equal(isTrunkRecord(wireRecord(t, { at: SERVER_TIME, probeId: null })), false, `${t} with a null probeId`);
  }
});

test("WET-2.2 wire shapes: revoked names its reason, superseded and kill keep a free one", () => {
  assert.equal(isTrunkRecord(wireRecord("revoked", { reason: "proven-custody" })), true);
  assert.equal(isTrunkRecord(wireRecord("revoked", { reason: "revoked" })), true);
  assert.equal(isTrunkRecord(wireRecord("revoked")), false, "revoked without a reason");
  for (const reason of ["admin-revoked", "owner-revoke", "enrolment-revoked", "rev", "", "Proven-Custody", 1]) {
    assert.equal(isTrunkRecord(wireRecord("revoked", { reason })), false, `revoked with reason ${JSON.stringify(reason)}`);
  }
  for (const t of ["superseded", "kill"]) {
    assert.equal(isTrunkRecord(wireRecord(t)), true, `${t} without a reason`);
    assert.equal(isTrunkRecord(wireRecord(t, { reason: "newer-link" })), true, `${t} with a free reason`);
  }
});

test("WET-2.2 wire shapes: enrol.lifecycle is a channel-0 record with a closed kind vocabulary", () => {
  for (const kind of ["expiry-warning", "step-up-required", "step-up-cleared", "hard-expired"]) {
    assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { kind, hardExpiresAt: ISO_C })), true, kind);
    assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { kind, hardExpiresAt: ISO_C, daysRemaining: 0, reason: "policy" })), true, `${kind} with options`);
    assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { kind })), false, `${kind} without hardExpiresAt`);
    assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { kind, hardExpiresAt: ISO_C }, 1)), false, `${kind} on channel 1`);
    assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { kind, hardExpiresAt: ISO_C }, 2)), false, `${kind} on channel 2`);
  }
  const warning = { kind: "expiry-warning", hardExpiresAt: ISO_C };
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, kind: "reenrol-required" })), false, "reenrol-required is not a kind");
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, kind: "expired" })), false);
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { hardExpiresAt: ISO_C })), false, "kind missing");
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, hardExpiresAt: "2027-03-04" })), false);
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, daysRemaining: 14 })), true);
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, daysRemaining: -1 })), false);
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, daysRemaining: 0.5 })), false);
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, reason: "" })), false, "reason must be non-empty when present");
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, reason: 3 })), false);
  // The reason size is bounded by the provider's record limit, not by this validator.
  assert.equal(isTrunkRecord(wireRecord("enrol.lifecycle", { ...warning, reason: "r".repeat(4000) })), true);
});

test("WET-2.2 wire shapes: err may carry serverTime and keeps the provisional retryAfterMs", () => {
  const err = { code: "handshake_busy", retryable: true };
  assert.equal(isTrunkRecord(wireRecord("err", err)), true);
  assert.equal(isTrunkRecord(wireRecord("err", { ...err, serverTime: ISO_A })), true);
  assert.equal(isTrunkRecord(wireRecord("err", { ...err, retryAfterMs: 1000 })), true, "retryAfterMs stays admitted (P-29)");
  assert.equal(isTrunkRecord(wireRecord("err", { ...err, serverTime: ISO_A, retryAfterMs: 1000 })), true);
  assert.equal(isTrunkRecord(wireRecord("err", { ...err, serverTime: Date.parse(ISO_A) })), false, "serverTime as a number");
  assert.equal(isTrunkRecord(wireRecord("err", { ...err, serverTime: "2026-12-05T10:00:00Z" })), false, "serverTime of 20 bytes");
  assert.equal(isTrunkRecord(wireRecord("err", { ...err, serverTime: ISO_A }, 2)), true, "channel errors may carry it too");
});

test("WET-2.2 wire shapes: the typed fixture compiles, refused-step-up-required is a ControlState", () => {
  const program = ts.createProgram([WIRE_SHAPES_TYPED_PATH], {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.deepEqual(
    diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")),
    []
  );
  assert.equal(
    isTrunkRecord(wireRecord("term.ctl.state", { sid: "sess-1", state: "refused-step-up-required" }, 2)),
    true
  );
});

test("WET-2.2 wire shapes: no clock-skew code exists in the agent or in the test doubles", () => {
  // Witness kept green from the base: r16 never refuses on clock drift (clause 17, clause 25).
  const banned = [["auth", "clock", "skew"].join("-"), ["refresh", "clock", "skew"].join("-")];
  const roots = [resolve(HERE, "../src"), resolve(HERE, "helpers")];
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const content = readFileSync(full, "utf8");
        for (const code of banned) {
          if (content.includes(code)) offenders.push(`${full}: ${code}`);
        }
      }
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(offenders, []);
});

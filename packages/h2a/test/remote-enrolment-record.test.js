import assert from "node:assert/strict";
import test from "node:test";

import {
  REMOTE_ENROLMENT_SCHEMA,
  parseRemoteEnrolmentRecord
} from "../dist/runtime/remote-agent/index.js";

// E1 (RULING remote-enrol §4, §9): the closed local record
// `h2a.remote.enrolment/v1` and its fail-closed parser. Mandatory REDs:
// unknown fields/version, invalid timestamps, invalid scope, endpoint
// mismatch. All values below are fictitious test data.

const VALID = {
  schema: "h2a.remote.enrolment/v1",
  endpoint: "wss://mesh.example.test/trunk/v1",
  siteOrigin: "https://site.example.test",
  meshId: "mesh-test-1",
  tenantId: "tenant-test-1",
  enrolmentRef: "enrol-test-0001",
  userId: "user-test-0001",
  nodeId: "0123456789abcdef0123456789abcdef",
  publicKey: "FAKE-ONLY-PUBLIC-KEY-MATERIAL-0000",
  fingerprint: "ABCD-EFGH-IJKL-MNOP",
  keyRef: "keyring-test-0001",
  usages: ["sessions.observe", "sessions.operate"],
  workspaceScope: { kind: "workspaces", workspaceIds: ["ws-test-0001"] },
  approvedAt: "2026-01-01T00:00:00.000Z",
  hardExpiresAt: "2026-04-01T00:00:00.000Z",
  lastRefreshedAt: "2026-01-02T00:00:00.000Z",
  refreshExpiresAt: "2026-01-15T00:00:00.000Z",
  linkAuthExpiresAt: "2026-01-03T00:00:00.000Z",
  localState: "active"
};

const parse = (patch = {}, options) => parseRemoteEnrolmentRecord({ ...VALID, ...patch }, options);
const refuse = (result, reason, field) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.reason, reason);
  if (field !== undefined) assert.equal(result.field, field);
};

test("E1: a well-formed record parses to a frozen copy", () => {
  assert.equal(REMOTE_ENROLMENT_SCHEMA, "h2a.remote.enrolment/v1");
  const input = structuredClone(VALID);
  const result = parseRemoteEnrolmentRecord(input);
  assert.equal(result.ok, true);
  assert.deepEqual(result.record, VALID);
  assert.ok(Object.isFrozen(result.record));
  assert.ok(Object.isFrozen(result.record.usages));
  assert.ok(Object.isFrozen(result.record.workspaceScope));
  input.usages.push("artifacts.publish");
  input.workspaceScope.workspaceIds.push("ws-other");
  assert.deepEqual(result.record.usages, VALID.usages);
  assert.deepEqual(result.record.workspaceScope, VALID.workspaceScope);
});

test("E1: null refresh deadlines and an explicit none scope parse", () => {
  const result = parse({
    lastRefreshedAt: null,
    refreshExpiresAt: null,
    linkAuthExpiresAt: null,
    workspaceScope: { kind: "none" }
  });
  assert.equal(result.ok, true);
  assert.equal(result.record.lastRefreshedAt, null);
  assert.deepEqual(result.record.workspaceScope, { kind: "none" });
});

test("E1 RED: unknown fields and unknown versions refuse", () => {
  refuse(parse({ surprise: true }), "unknown-field", "surprise");
  refuse(parse({ schema: "h2a.remote.enrolment/v2" }), "unknown-version", "schema");
  refuse(parse({ schema: "something-else" }), "unknown-version", "schema");
  refuse(parse({ schema: 1 }), "unknown-version", "schema");
  const missing = { ...VALID };
  delete missing.tenantId;
  refuse(parseRemoteEnrolmentRecord(missing), "missing-field", "tenantId");
  const noSchema = { ...VALID };
  delete noSchema.schema;
  refuse(parseRemoteEnrolmentRecord(noSchema), "missing-field", "schema");
  refuse(parseRemoteEnrolmentRecord(Object.create(VALID)), "missing-field", "schema");
  for (const bad of [null, [], "record", 42]) {
    refuse(parseRemoteEnrolmentRecord(bad), "not-an-object");
  }
});

test("E1 RED: invalid timestamps refuse", () => {
  for (const bad of [
    "2026-01-01",
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00.000+01:00",
    "2026-02-30T00:00:00.000Z",
    "not-a-time",
    "",
    1767225600000,
    null,
    undefined
  ]) {
    refuse(parse({ approvedAt: bad }), "invalid-timestamp", "approvedAt");
  }
  refuse(parse({ hardExpiresAt: "2026-13-01T00:00:00.000Z" }), "invalid-timestamp", "hardExpiresAt");
  refuse(parse({ refreshExpiresAt: "tomorrow" }), "invalid-timestamp", "refreshExpiresAt");
  refuse(parse({ linkAuthExpiresAt: 42 }), "invalid-timestamp", "linkAuthExpiresAt");
  refuse(parse({ lastRefreshedAt: undefined }), "invalid-timestamp", "lastRefreshedAt");
});

test("E1 RED: inconsistent timestamp order refuses", () => {
  refuse(parse({ hardExpiresAt: VALID.approvedAt }), "invalid-timestamp-order", "hardExpiresAt");
  refuse(parse({ hardExpiresAt: "2025-12-31T00:00:00.000Z" }), "invalid-timestamp-order", "hardExpiresAt");
  refuse(parse({ lastRefreshedAt: "2025-12-31T00:00:00.000Z" }), "invalid-timestamp-order", "lastRefreshedAt");
  refuse(parse({ lastRefreshedAt: VALID.hardExpiresAt }), "invalid-timestamp-order", "lastRefreshedAt");
  refuse(parse({ refreshExpiresAt: VALID.approvedAt }), "invalid-timestamp-order", "refreshExpiresAt");
  refuse(parse({ refreshExpiresAt: "2026-05-01T00:00:00.000Z" }), "invalid-timestamp-order", "refreshExpiresAt");
  refuse(parse({ linkAuthExpiresAt: "2026-05-01T00:00:00.000Z" }), "invalid-timestamp-order", "linkAuthExpiresAt");
});

test("E1 RED: invalid usages refuse as invalid scope", () => {
  for (const bad of [
    [],
    ["*"],
    ["sessions.admin"],
    ["sessions.observe", "sessions.observe"],
    "sessions.observe",
    [42],
    ["artifacts.publish"],
    ["sessions.observe", "artifacts.publish"],
    ["sessions.observe", "sessions.operate", "artifacts.publish", "sessions.observe"]
  ]) {
    refuse(parse({ usages: bad }), "invalid-scope", "usages");
  }
  const allUsages = parse({ usages: ["artifacts.publish", "sessions.operate", "sessions.observe"] });
  refuse(allUsages, "invalid-scope", "usages");
});

test("E1 RED: invalid workspace scope refuses", () => {
  for (const bad of [
    null,
    "personal:user-other",
    "ws-test-0001",
    { kind: "none" },
    { kind: "workspaces", workspaceIds: ["ws-test-0001"] },
    {},
    { kind: "all" },
    { kind: "*" },
    { kind: "workspaces" },
    { kind: "workspaces", workspaceIds: [] },
    { kind: "workspaces", workspaceIds: ["*"] },
    { kind: "workspaces", workspaceIds: ["ws-test-0001", "ws-test-0001"] },
    { kind: "workspaces", workspaceIds: ["ws/test"] },
    { kind: "workspaces", workspaceIds: [42] },
    { kind: "workspaces", workspaceIds: ["ws-test-0001"], extra: true },
    { kind: "none", workspaceIds: ["ws-test-0001"] }
  ]) {
    refuse(parse({ workspaceScope: bad }), "invalid-scope", "workspaceScope");
  }
});

test("E1 RED: endpoint mismatch refuses; matching expected endpoint parses", () => {
  refuse(
    parse({}, { expectedEndpoint: "wss://other.example.test/trunk/v1" }),
    "endpoint-mismatch",
    "endpoint"
  );
  refuse(
    parse({}, { expectedEndpoint: "wss://mesh.example.test/other" }),
    "endpoint-mismatch",
    "endpoint"
  );
  assert.equal(parse({}, { expectedEndpoint: VALID.endpoint }).ok, true);
  assert.equal(parse().ok, true);
});

test("E1 RED: malformed endpoints and origins refuse", () => {
  for (const bad of [
    "ws://mesh.example.test/trunk/v1",
    "https://mesh.example.test/trunk/v1",
    "wss://mesh.example.test:99999/trunk/v1",
    "wss://mesh.example.test/trunk/v1?x=1",
    "wss://mesh.example.test/trunk/v1#frag",
    "wss://user@mesh.example.test/trunk/v1",
    "mesh.example.test/trunk/v1",
    ""
  ]) {
    refuse(parse({ endpoint: bad }), "invalid-field", "endpoint");
  }
  for (const bad of [
    "http://site.example.test",
    "https://site.example.test/",
    "https://site.example.test/path",
    "https://user@site.example.test",
    "site.example.test",
    ""
  ]) {
    refuse(parse({ siteOrigin: bad }), "invalid-field", "siteOrigin");
  }
});

test("E1 RED: malformed identifiers, fingerprint, public key and local state refuse", () => {
  refuse(parse({ meshId: "mesh/test" }), "invalid-field", "meshId");
  refuse(parse({ tenantId: " tenant-test-1" }), "invalid-field", "tenantId");
  refuse(parse({ enrolmentRef: "" }), "invalid-field", "enrolmentRef");
  refuse(parse({ userId: "user test" }), "invalid-field", "userId");
  refuse(parse({ keyRef: 42 }), "invalid-field", "keyRef");
  refuse(parse({ nodeId: "not-a-wire-node" }), "invalid-field", "nodeId");
  refuse(parse({ fingerprint: "abcd-efgh-ijkl-mnop" }), "invalid-field", "fingerprint");
  refuse(parse({ fingerprint: "ABCD-EFGH-IJKL" }), "invalid-field", "fingerprint");
  refuse(parse({ fingerprint: "ABCD-EFGH-IJKL-MNO0" }), "invalid-field", "fingerprint");
  refuse(parse({ publicKey: "" }), "invalid-field", "publicKey");
  refuse(parse({ publicKey: "-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----" }), "invalid-field", "publicKey");
  refuse(parse({ localState: "pending" }), "invalid-field", "localState");
  refuse(parse({ localState: "ACTIVE" }), "invalid-field", "localState");
  for (const state of ["active", "disabled", "revocation-pending", "revoked"]) {
    assert.equal(parse({ localState: state }).ok, true, state);
  }
});

test("E1 RED: only canonical base64 for a 32-byte Ed25519 public key parses", () => {
  for (const publicKey of [
    "arbitrary-public-key",
    "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo",
    "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURp=",
    Buffer.alloc(31).toString("base64")
  ]) {
    refuse(parse({ publicKey }), "invalid-field", "publicKey");
  }
});

test("E1 RED: the fingerprint and key reference must identify the supplied public key", () => {
  const publicKey = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
  const fingerprint = "EH7D-DX5B-KSRG-CYTL";
  refuse(parse({ publicKey, fingerprint: "AAAA-BBBB-CCCC-DDDD", keyRef: "AAAA-BBBB-CCCC-DDDD" }), "invalid-field", "fingerprint");
  refuse(parse({ publicKey, fingerprint, keyRef: "AAAA-BBBB-CCCC-DDDD" }), "invalid-field", "keyRef");
});

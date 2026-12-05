// LH-07 outbound trunk client and link authentication.
// Every case runs under a disposable TMPDIR (never /tmp, never owner ~/.config).

import assert from "node:assert/strict";
import test from "node:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { join, resolve } from "node:path";

import { runCli, createMcpServer, createLocalStore } from "../dist/index.js";
import {
  generateNodeKey,
  loadNodeKey,
  isRemoteControlKilledByEnv,
  isTrunkRecord,
  runRemoteControlVerb,
  setRemoteControlKillFlag,
  readRemoteControlKillFlag,
  signTrunkAuthPayload,
  TrunkClient,
  TrunkCreditManager,
  readLinkStatusFile,
  writeLinkStatusFile,
  readRevokedInstancesRegistry,
  persistRevokedInstancesRegistry,
  extractRawEd25519PublicKeyBase64,
  formatWET2Fingerprint,
  isWireInstanceId,
  wireInstanceId
} from "../dist/runtime/remote-agent/index.js";
import { isTrunkClientMeta } from "../dist/runtime/remote-agent/types.js";
import * as trunkFakes from "./helpers/remote-trunk-fakes.js";
import {
  FakeBinaryTrunkPeer,
  FakeCatalogueDouble,
  FakeClock,
  PINNED_WET2_TEXT_HASH,
  createSimulatedTrunkContractProvider,
  verifyIndependentAuthSignature
} from "./helpers/remote-trunk-peer.js";

const MESH = "remote-test";
const TENANT = "tenant-a";
const ENDPOINT = "wss://remote.sent-tech.ca/trunk/v1";
const TEST_ENV = { H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1" };
// WET-2.2 clause 17: the tenth signed field. Fictitious client tuple.
const FIXTURE_CLIENT_META = Object.freeze({ clientVersion: "h2a/0.98.11", platform: "linux", arch: "x64" });
const DAY_MS = 24 * 60 * 60_000;

function isoOf(ms) {
  return new Date(ms).toISOString();
}

// A connector whose first `count` sockets answer the first client frame with
// the given pre-ready `err`, so the `auth` never reaches the handshake. With
// `handshake_busy` this is an endpoint at its pending-socket cap (WET-2.2
// clause 23).
function refuseFirstConnector(peer, clientTag, count, errFields) {
  const base = peer.createConnector(clientTag);
  let remaining = count;
  return {
    open(endpoint, handlers) {
      const inner = base.open(endpoint, handlers);
      if (remaining <= 0) return inner;
      remaining -= 1;
      return {
        send() {
          inner.close(errFields.code);
          handlers.onMessage(peer.contract.encodeFrame({ v: 1, t: "err", ch: 0, s: 2, ...errFields }));
        },
        close(reason) { inner.close(reason); },
        abort() { inner.abort(); }
      };
    }
  };
}

function makeIsolation() {
  assert.ok(process.env.TMPDIR && resolve(process.env.TMPDIR) !== "/tmp", "Supply a disposable TMPDIR");
  const base = mkdtempSync(join(process.env.TMPDIR, "lh07-"));
  const root = join(base, "root");
  const configDir = join(base, "config");
  mkdirSync(root, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  return { base, root, configDir };
}

function cleanup(dirs) {
  rmSync(dirs.base, { recursive: true, force: true });
}

function captureStreams() {
  let stdout = "";
  let stderr = "";
  return {
    streams: {
      stdout: { write: (c) => void (stdout += c) },
      stderr: { write: (c) => void (stderr += c) },
      cwd: () => process.cwd()
    },
    out: () => stdout,
    err: () => stderr
  };
}

function createRegisteredInstance(root, instanceId, { idOverride, writeKeys = true } = {}) {
  const keysDir = join(root, "keys");
  const regDir = join(root, "registry");
  mkdirSync(keysDir, { recursive: true });
  mkdirSync(regDir, { recursive: true });
  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  const keyName = instanceId.replace(/[:/]/g, "-");
  if (writeKeys) {
    writeFileSync(join(keysDir, `${keyName}.key.pem`), pair.privateKey, { mode: 0o600 });
    writeFileSync(join(keysDir, `${keyName}.pub.pem`), pair.publicKey, { mode: 0o600 });
  }
  const row = {
    id: idOverride ?? instanceId,
    instance: instanceId,
    roles: ["AGENTS"],
    scopes: [],
    capabilities: [],
    endpoints: [{ kind: "local-files", uri: `file://${root}` }],
    publicKeys: [pair.publicKey],
    acceptedPolicies: [],
    createdAt: "2026-11-21T10:00:00.000Z"
  };
  const instancesFile = join(regDir, "instances.jsonl");
  const existing = existsSync(instancesFile) ? readFileSync(instancesFile, "utf8") : "";
  writeFileSync(instancesFile, `${existing}${JSON.stringify(row)}\n`, "utf8");
  return { instanceId, privateKeyPem: pair.privateKey, publicKeyPem: pair.publicKey };
}

function sampleRow(sessionId, instanceId, instanceStatus = "live") {
  const wireId = isWireInstanceId(instanceId) ? instanceId : wireInstanceId(instanceId);
  return {
    sessionId,
    instance: instanceId,
    instanceId: wireId,
    instanceStatus,
    host: "claude",
    name: `sess-${sessionId}`,
    startedAt: "2026-11-21T10:00:00.000Z",
    heartbeatAt: "2026-11-21T10:00:10.000Z",
    state: "live",
    workStatus: "working",
    hostKind: "native",
    operable: true
  };
}

function makeClientFixture(overrides = {}) {
  const dirs = makeIsolation();
  const clock = overrides.clock ?? new FakeClock(1_700_000_000_000);
  const key = overrides.skipKeyGen ? null : generateNodeKey({ configDir: dirs.configDir });
  const nodeId = overrides.nodeId ?? (key?.state === "present" ? key.nodeId : "node:missing");
  const enrolmentRef = overrides.enrolmentRef ?? "enr-1";
  const env = overrides.env ?? { ...TEST_ENV };
  const contract = overrides.omitContract ? undefined : (overrides.contract ?? createSimulatedTrunkContractProvider());
  const peer = overrides.peer ?? new FakeBinaryTrunkPeer({
    meshId: overrides.meshId ?? MESH,
    tenantId: overrides.tenantId ?? TENANT,
    endpoint: overrides.endpoint ?? ENDPOINT,
    clock,
    env: overrides.peerEnv ?? TEST_ENV,
    contract: contract ?? createSimulatedTrunkContractProvider(),
    nonceGenerator: overrides.nonceGenerator
  });
  if (!overrides.skipRegister && key?.state === "present") {
    peer.registerEnrolment({
      nodeId: key.nodeId,
      enrolmentRef,
      publicKeyPem: key.publicKeyPem,
      fingerprint: key.fingerprint,
      ...(overrides.enrolmentMeta ?? {})
    });
  }
  const catalogue = overrides.catalogue ?? new FakeCatalogueDouble({
    clock,
    initialRows: overrides.initialRows ?? [
      sampleRow("n-a", "inst-A"),
      sampleRow("n-b", "inst-B")
    ]
  });
  const audits = [];
  const linkEvents = [];
  const revokedCallbacks = [];
  const revokedReasons = [];
  const keyCompromisedCallbacks = [];
  const callbackOrder = [];
  const enrolment = {
    meshId: overrides.meshId ?? MESH,
    endpoint: overrides.endpoint ?? ENDPOINT,
    tenantId: overrides.tenantId ?? TENANT,
    enrolmentRef,
    nodeId
  };
  const client = new TrunkClient({
    root: dirs.root,
    env,
    enrolment,
    nodeKeyOptions: { configDir: dirs.configDir },
    connector: overrides.connector ?? (overrides.makeConnector ? overrides.makeConnector(peer) : peer.createConnector(overrides.clientTag ?? "client-1")),
    ...(contract !== undefined ? { contract } : {}),
    clock: overrides.clientClock ?? clock,
    ...(overrides.clientMeta ? { clientMeta: overrides.clientMeta } : {}),
    random: overrides.random ?? (() => 0.5),
    catalogue,
    ...(overrides.terminalConsumer ? { terminalConsumer: overrides.terminalConsumer } : {}),
    onEnrolmentRevoked: (enr, reason) => {
      revokedCallbacks.push(enr);
      revokedReasons.push(reason);
      callbackOrder.push("enrolment-revoked");
    },
    onKeyCompromised: (enr) => {
      keyCompromisedCallbacks.push(enr);
      callbackOrder.push("key-compromised");
    },
    onAudit: (ev) => audits.push(ev),
    onLinkEvent: (ev) => linkEvents.push(ev)
  });
  return {
    dirs, clock, key, peer, catalogue, client, enrolment, env, audits, linkEvents,
    revokedCallbacks, revokedReasons, keyCompromisedCallbacks, callbackOrder
  };
}

// ============================================================================
// 0. Common WET-2 fixture hash & contract-unavailable / sealed fakes
// ============================================================================

test("common fixture exposes pinned wet2TextHash and refuses mismatched version or production-only flag", () => {
  assert.equal(trunkFakes.WET2_TEXT_HASH, PINNED_WET2_TEXT_HASH);
  assert.throws(
    () => createSimulatedTrunkContractProvider({ wet2TextHash: "0000000000000000000000000000000000000000000000000000000000000000" }),
    /wet2TextHash/
  );
  // Production flag alone (without H2A_TEST_FAKES=1) must refuse fake trunk & peer
  const fx = makeClientFixture({
    env: { H2A_REMOTE_CONTROL: "1" },
    peerEnv: { H2A_REMOTE_CONTROL: "1" }
  });
  try {
    assert.throws(() => fx.peer.createConnector("prod-only").open(ENDPOINT, { onMessage() {}, onClose() {}, onError() {} }), /fakes-sealed/);
  } finally {
    cleanup(fx.dirs);
  }
  // Missing contract provider after guards pass -> contract-unavailable before any connection
  const noContract = makeClientFixture({ omitContract: true });
  try {
    const res = noContract.client.start();
    assert.equal(res.ok, false);
    assert.equal(res.reason, "contract-unavailable");
    assert.equal(noContract.peer.attemptsFor("client-1"), 0);
  } finally {
    cleanup(noContract.dirs);
  }
});

// ============================================================================
// 1. Clé et défi
// ============================================================================

test("key and challenge: authenticates with LH-01 key, verifies bytes independently, refuses wrong/expired/replayed/tampered/cross-tenant/cross-endpoint/missing/invalid keys", () => {
  // 1a. Positive handshake with LH-01 key
  const fx = makeClientFixture();
  try {
    const started = fx.client.start();
    assert.equal(started.ok, true);
    assert.equal(fx.client.getState(), "ready");
    assert.equal(fx.client.getLinkGeneration(), 1);
    assert.equal(fx.peer.liveLinkCount(), 1);
    const conn = fx.peer.allConnections()[0];
    const hello = conn.decodedServerRecords.find((r) => r.t === "hello");
    const auth = conn.decodedClientRecords.find((r) => r.t === "auth");
    assert.ok(hello, "peer must send hello");
    assert.ok(auth, "client must emit auth after hello");
    assert.equal(auth.ch, 0);
    assert.equal(auth.s, 1);
    assert.equal(verifyIndependentAuthSignature(auth, hello, fx.key.publicKeyPem), true);
    // WET-2.2 clause 17: `clientMeta` is the tenth signed field and travels in `auth`.
    assert.equal(isTrunkClientMeta(auth.clientMeta), true, "auth must carry the client tuple");
    assert.equal(isTrunkRecord(auth), true);
    assert.match(auth.clientMeta.clientVersion, /^h2a\/[A-Za-z0-9._+-]+$/);
    assert.equal(auth.clientMeta.platform, process.platform);
    assert.equal(auth.clientMeta.arch, process.arch);
    // The peer recomputes the signed bytes with the tuple: nine fields no longer verify.
    const { clientMeta: _tenthField, ...nineFieldAuth } = auth;
    assert.equal(verifyIndependentAuthSignature(nineFieldAuth, hello, fx.key.publicKeyPem), false);
    // Wire payload carries no private key, token or cookie
    const authRaw = conn.observedClientFrames[0].toString("utf8");
    assert.equal(/(BEGIN PRIVATE KEY|cookie|bearer|token)/i.test(authRaw), false);
    // Nonce >= 128 bits
    assert.ok(Buffer.from(hello.nonce, "base64url").byteLength >= 16);
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }

  // 1b. Wrong key -> no ready link, stops retrying
  const wrongKeyDirs = makeIsolation();
  try {
    const otherKey = generateNodeKey({ configDir: wrongKeyDirs.configDir });
    const fxWrong = makeClientFixture({ skipRegister: true });
    try {
      fxWrong.peer.registerEnrolment({
        nodeId: fxWrong.key.nodeId,
        enrolmentRef: fxWrong.enrolment.enrolmentRef,
        publicKeyPem: otherKey.publicKeyPem
      });
      fxWrong.client.start();
      assert.notEqual(fxWrong.client.getState(), "ready");
      assert.equal(fxWrong.peer.liveLinkCount(), 0);
      fxWrong.clock.advance(120_000);
      assert.equal(fxWrong.peer.attemptsFor("client-1"), 1, "definitive auth refusal must not retry");
    } finally {
      cleanup(fxWrong.dirs);
    }
  } finally {
    cleanup(wrongKeyDirs);
  }

  // 1c. Expired challenge (> 60 s) & consumed/replayed challenge & tampered signed field
  {
    const clock = new FakeClock(1_700_000_000_000);
    const dirs = makeIsolation();
    try {
      const key = generateNodeKey({ configDir: dirs.configDir });
      const fixedNonce = randomBytes(16).toString("base64url");
      const peer = new FakeBinaryTrunkPeer({
        meshId: MESH,
        tenantId: TENANT,
        endpoint: ENDPOINT,
        clock,
        env: TEST_ENV,
        nonceGenerator: () => fixedNonce
      });
      peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-exp", publicKeyPem: key.publicKeyPem });

      // Intercept connector to delay auth by 61 s -> challenge expired
      const baseConnector = peer.createConnector("exp-client");
      let capturedConn = null;
      const delayedConnector = {
        open(endpoint, handlers) {
          capturedConn = baseConnector.open(endpoint, {
            ...handlers,
            onMessage(frame) {
              clock.advance(61_000);
              handlers.onMessage(frame);
            }
          });
          return capturedConn;
        }
      };
      const expiredClient = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-exp", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: delayedConnector,
        contract: peer.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      expiredClient.start();
      assert.notEqual(expiredClient.getState(), "ready");
      assert.equal(peer.liveLinkCount(), 0);

      // Tampered signed field (mutate clientTime after signing)
      const peerTamper = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
      peerTamper.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-tamp", publicKeyPem: key.publicKeyPem });
      const rawConnector = peerTamper.createConnector("tamper");
      const tamperConnector = {
        open(endpoint, handlers) {
          const inner = rawConnector.open(endpoint, handlers);
          return {
            send(frame) {
              const dec = peerTamper.contract.decodeFrame(frame);
              if (dec.ok && dec.record.t === "auth") {
                const mutated = peerTamper.contract.encodeFrame({ ...dec.record, clientTime: dec.record.clientTime + 1 });
                inner.send(mutated);
                return;
              }
              inner.send(frame);
            },
            close(r) { inner.close(r); },
            abort() { inner.abort(); }
          };
        }
      };
      const tamperClient = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-tamp", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: tamperConnector,
        contract: peerTamper.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      tamperClient.start();
      assert.notEqual(tamperClient.getState(), "ready");
      assert.equal(peerTamper.liveLinkCount(), 0);

      // WET-2.2: the client tuple is inside the signed bytes. Changing
      // `platform` after signing is refused `auth-bad-signature`, the socket is
      // closed and the peer keeps no trace on the record.
      const peerMeta = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
      peerMeta.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-meta", publicKeyPem: key.publicKeyPem });
      const recordBefore = JSON.stringify(peerMeta.enrolmentState("enr-meta"));
      const rawMetaConnector = peerMeta.createConnector("meta-tamper");
      const metaConnector = {
        open(endpoint, handlers) {
          const inner = rawMetaConnector.open(endpoint, handlers);
          return {
            send(frame) {
              const dec = peerMeta.contract.decodeFrame(frame);
              if (dec.ok && dec.record.t === "auth") {
                inner.send(peerMeta.contract.encodeFrame({
                  ...dec.record,
                  clientMeta: { ...dec.record.clientMeta, platform: "win32" }
                }));
                return;
              }
              inner.send(frame);
            },
            close(r) { inner.close(r); },
            abort() { inner.abort(); }
          };
        }
      };
      const metaTerminations = [];
      const metaClient = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-meta", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: metaConnector,
        contract: peerMeta.contract,
        clock,
        clientMeta: FIXTURE_CLIENT_META,
        catalogue: new FakeCatalogueDouble({ clock }),
        terminalConsumer: { onOpen() {}, onLinkTerminated(info) { metaTerminations.push(info.cause); } }
      });
      metaClient.start();
      const metaConn = peerMeta.allConnections()[0];
      const metaAuth = metaConn.decodedClientRecords.find((r) => r.t === "auth");
      assert.deepEqual(metaAuth.clientMeta, { ...FIXTURE_CLIENT_META, platform: "win32" });
      const metaErr = metaConn.decodedServerRecords.find((r) => r.t === "err");
      assert.deepEqual(
        { code: metaErr?.code, retryable: metaErr?.retryable },
        { code: "auth-bad-signature", retryable: false }
      );
      assert.equal(metaConn.decodedServerRecords.some((r) => r.t === "ready"), false);
      assert.equal(metaConn.closed, true);
      assert.equal(peerMeta.liveLinkCount(), 0);
      assert.equal(metaClient.getState(), "auth-refused");
      assert.deepEqual(metaTerminations, ["auth-refused"]);
      assert.equal(JSON.stringify(peerMeta.enrolmentState("enr-meta")), recordBefore, "a bad signature changes no record state");
      assert.equal(peerMeta.rejectedSignaturesFor(key.publicKeyPem), 1);
      clock.advance(120_000);
      assert.equal(peerMeta.attemptsFor("meta-tamper"), 1, "auth-bad-signature is definitive");

      // Consumed challenge replay: first client succeeds with fixedNonce, second presenting same nonce fails
      const peerReplay = new FakeBinaryTrunkPeer({
        meshId: MESH,
        tenantId: TENANT,
        endpoint: ENDPOINT,
        clock,
        env: TEST_ENV,
        nonceGenerator: () => fixedNonce
      });
      peerReplay.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-rep", publicKeyPem: key.publicKeyPem });
      const c1 = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-rep", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: peerReplay.createConnector("r1"),
        contract: peerReplay.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      c1.start();
      assert.equal(c1.getState(), "ready");
      const c2 = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-rep", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: peerReplay.createConnector("r2"),
        contract: peerReplay.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      c2.start();
      assert.notEqual(c2.getState(), "ready");
      c1.stop();
    } finally {
      cleanup(dirs);
    }
  }

  // 1d. Cross-tenant & cross-endpoint replay with SAME key, SAME nonce, SAME clock
  for (const kind of ["tenant", "endpoint"]) {
    const dirs = makeIsolation();
    try {
      const key = generateNodeKey({ configDir: dirs.configDir });
      const sharedNonce = randomBytes(16).toString("base64url");
      const clock = new FakeClock(1_700_000_000_000);
      const endpointB = kind === "endpoint" ? "wss://other.sent-tech.ca/trunk/v1" : ENDPOINT;
      const tenantB = kind === "tenant" ? "tenant-b" : TENANT;

      // Positive witness on Peer A
      const peerA = new FakeBinaryTrunkPeer({
        meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, nonceGenerator: () => sharedNonce
      });
      peerA.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-x", publicKeyPem: key.publicKeyPem });
      const clientA = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-x", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: peerA.createConnector("a"),
        contract: peerA.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      clientA.start();
      assert.equal(clientA.getState(), "ready", `${kind} witness A must succeed`);
      const signedAuthFrameFromA = peerA.allConnections()[0].observedClientFrames[0];
      clientA.stop();

      // Positive witness on Peer B
      const peerBWitness = new FakeBinaryTrunkPeer({
        meshId: MESH, tenantId: tenantB, endpoint: endpointB, clock, env: TEST_ENV, nonceGenerator: () => sharedNonce
      });
      peerBWitness.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-x", publicKeyPem: key.publicKeyPem });
      const clientB = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: endpointB, tenantId: tenantB, enrolmentRef: "enr-x", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: peerBWitness.createConnector("b-witness"),
        contract: peerBWitness.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      clientB.start();
      assert.equal(clientB.getState(), "ready", `${kind} witness B must succeed`);
      clientB.stop();

      // Now replay A's signed auth bytes onto a fresh Peer B with identical key/nonce/clock -> MUST FAIL!
      const peerBCross = new FakeBinaryTrunkPeer({
        meshId: MESH, tenantId: tenantB, endpoint: endpointB, clock, env: TEST_ENV, nonceGenerator: () => sharedNonce
      });
      peerBCross.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-x", publicKeyPem: key.publicKeyPem });
      let crossReady = false;
      const crossConn = peerBCross.createConnector("cross").open(endpointB, {
        onMessage(frame) {
          const dec = peerBCross.contract.decodeFrame(frame);
          if (dec.ok && dec.record.t === "ready") crossReady = true;
        },
        onClose() {},
        onError() {}
      });
      crossConn.send(signedAuthFrameFromA);
      assert.equal(crossReady, false, `replaying auth bytes across ${kind} must fail`);
      assert.equal(peerBCross.liveLinkCount(), 0);
    } finally {
      cleanup(dirs);
    }
  }

  // 1e. Missing or invalid key -> ZERO connector attempts, named state, no key file created
  {
    const fxMissing = makeClientFixture({ skipKeyGen: true, skipRegister: true });
    try {
      const res = fxMissing.client.start();
      assert.equal(res.ok, false);
      assert.equal(res.reason, "node-key-missing");
      assert.equal(res.requiresEnrolment, true);
      assert.equal(fxMissing.peer.attemptsFor("client-1"), 0);
      assert.deepEqual(readdirSync(fxMissing.dirs.configDir), []);
      const st = readLinkStatusFile(fxMissing.dirs.root);
      assert.equal(st?.state, "node-key-missing");
      assert.equal(st?.requiresEnrolment, true);
    } finally {
      cleanup(fxMissing.dirs);
    }

    const fxInvalid = makeClientFixture({ skipKeyGen: true, skipRegister: true });
    try {
      mkdirSync(join(fxInvalid.dirs.configDir, "remote"), { recursive: true });
      writeFileSync(join(fxInvalid.dirs.configDir, "remote", "node-key.json"), "corrupt-json", { mode: 0o600 });
      const res = fxInvalid.client.start();
      assert.equal(res.ok, false);
      assert.equal(res.reason, "node-key-invalid");
      assert.equal(res.requiresEnrolment, true);
      assert.equal(fxInvalid.peer.attemptsFor("client-1"), 0);
      assert.equal(loadNodeKey({ configDir: fxInvalid.dirs.configDir }).state, "invalid");
    } finally {
      cleanup(fxInvalid.dirs);
    }
  }
});

// ============================================================================
// 2. Deux liens et surveillance (superseded + zero retry + distinct enrolment active)
// ============================================================================

test("two links and superseded: second client replaces first, first stops with zero retries, status readable via CLI/MCP, distinct enrolment stays live", () => {
  const dirs1 = makeIsolation();
  const dirs2 = makeIsolation();
  const dirs3 = makeIsolation();
  const clock = new FakeClock(1_700_000_000_000);
  try {
    const key = generateNodeKey({ configDir: dirs1.configDir });
    const otherKey = generateNodeKey({ configDir: dirs3.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-same", publicKeyPem: key.publicKeyPem });
    peer.registerEnrolment({ nodeId: otherKey.nodeId, enrolmentRef: "enr-other", publicKeyPem: otherKey.publicKeyPem });

    // WET-2.2 clause 17: before replacing c1 the site probes it. c1 is alive
    // and answers, but here its echo is lost on the way (or comes more than
    // 2 s late): no proof of a second holder, so c1 is superseded.
    const c1Base = peer.createConnector("c1");
    const c1LossyConnector = {
      open(endpoint, handlers) {
        const inner = c1Base.open(endpoint, handlers);
        return {
          send(frame) {
            const dec = peer.contract.decodeFrame(frame);
            if (dec.ok && dec.record.t === "pong" && dec.record.probeId !== undefined) return;
            inner.send(frame);
          },
          close(r) { inner.close(r); },
          abort() { inner.abort(); }
        };
      }
    };
    const c1 = new TrunkClient({
      root: dirs1.root,
      env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-same", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs1.configDir },
      connector: c1LossyConnector,
      contract: peer.contract,
      clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    const c2 = new TrunkClient({
      root: dirs2.root,
      env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-same", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs1.configDir }, // same LH-01 key, distinct private root!
      connector: peer.createConnector("c2"),
      contract: peer.contract,
      clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    const c3 = new TrunkClient({
      root: dirs3.root,
      env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-other", nodeId: otherKey.nodeId },
      nodeKeyOptions: { configDir: dirs3.configDir },
      connector: peer.createConnector("c3"),
      contract: peer.contract,
      clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });

    c1.start();
    assert.equal(c1.getState(), "ready");
    assert.equal(peer.liveLinkCount(), 1);
    assert.equal(peer.trunkFake.liveLinkCount(), 1);

    c2.start();
    // The site waits up to 2 s for the probe before it decides.
    assert.equal(c1.getState(), "ready");
    assert.notEqual(c2.getState(), "ready");
    clock.advance(2_000);
    assert.equal(c2.getState(), "ready");
    assert.equal(c1.getState(), "superseded");
    assert.equal(peer.liveLinkCount(), 1);
    assert.equal(peer.trunkFake.liveLinkCount(), 1);

    // Distinct enrolment stays active alongside c2
    c3.start();
    assert.equal(c3.getState(), "ready");
    assert.equal(peer.liveLinkCount(), 2);

    // Readable by CLI `remote status` and MCP `h2a_remote_status`
    const cli = captureStreams();
    const rc = runCli(["remote", "status", "--root", dirs1.root], cli.streams, { env: { H2A_REMOTE_CONTROL: "1" } });
    assert.equal(rc, 0);
    const cliJson = JSON.parse(cli.out());
    assert.equal(cliJson.link?.state, "superseded");

    const prevFlag = process.env.H2A_REMOTE_CONTROL;
    const prevOff = process.env.H2A_REMOTE_OFF;
    process.env.H2A_REMOTE_CONTROL = "1";
    delete process.env.H2A_REMOTE_OFF;
    try {
      const server = createMcpServer({ root: dirs1.root, store: createLocalStore({ root: dirs1.root }) });
      const mcpStatus = server.callTool("h2a_remote_status", {});
      assert.equal(mcpStatus.ok, true);
      assert.equal(mcpStatus.link?.state, "superseded");
    } finally {
      if (prevFlag !== undefined) process.env.H2A_REMOTE_CONTROL = prevFlag;
      else delete process.env.H2A_REMOTE_CONTROL;
      if (prevOff !== undefined) process.env.H2A_REMOTE_OFF = prevOff;
    }

    // Advance clock by 10 minutes -> c1 attempt counter stays 1 (0 new attempts)
    const beforeAdvance = peer.attemptsFor("c1");
    clock.advance(10 * 60_000);
    assert.equal(peer.attemptsFor("c1") - beforeAdvance, 0);
    assert.equal(c2.getState(), "ready");
    assert.equal(c3.getState(), "ready");

    c2.stop();
    c3.stop();
  } finally {
    cleanup(dirs1);
    cleanup(dirs2);
    cleanup(dirs3);
  }
});

// ============================================================================
// 3. Séquence et tramage
// ============================================================================

test("sequence and framing: rejects duplicate s, gap s, wrong ch, truncated frame, 2 records in 1 message, unknown mandatory type, text frame; allows x-* and bidirectional/multi-gen s", () => {
  // Check isTrunkRecord tightened validation
  assert.equal(isTrunkRecord({ v: 1, t: "hello", ch: 0, s: 1 }), false, "incomplete hello must be rejected");
  assert.equal(isTrunkRecord({ v: 1, t: "ping", ch: 0, s: 0, at: 1 }), false, "s=0 must be rejected");
  assert.equal(isTrunkRecord({ v: 1, t: "ping", ch: 0, s: 1, at: 100 }), true);
  assert.equal(isTrunkRecord({ v: 1, t: "x-probe", ch: 0, s: 2, note: "ok" }), true);

  const badCases = [
    {
      name: "duplicate s",
      inject: (peer, conn) => peer.sendRecord(conn, { t: "ping", ch: 0, s: 2, at: 100 })
    },
    {
      name: "gap in s",
      inject: (peer, conn) => peer.sendRecord(conn, { t: "ping", ch: 0, s: conn.serverSeq + 2, at: 100 })
    },
    {
      name: "wrong channel for watch.start",
      inject: (peer, conn) => peer.sendRecord(conn, { t: "watch.start", ch: 0 })
    },
    {
      name: "unallocated channel >= 2",
      inject: (peer, conn) => peer.sendRecord(conn, { t: "term.close", ch: 7, sid: "n-x" })
    },
    {
      name: "truncated record",
      inject: (peer, conn) => {
        const frame = peer.contract.encodeFrame({ v: 1, t: "ping", ch: 0, s: conn.serverSeq + 1, at: 100 });
        peer.sendRawBytes(conn, frame.subarray(0, frame.length - 3));
      }
    },
    {
      name: "two records in one message",
      inject: (peer, conn) => {
        const f1 = peer.contract.encodeFrame({ v: 1, t: "ping", ch: 0, s: conn.serverSeq + 1, at: 100 });
        const f2 = peer.contract.encodeFrame({ v: 1, t: "ping", ch: 0, s: conn.serverSeq + 2, at: 200 });
        peer.sendRawBytes(conn, Buffer.concat([f1, f2]));
      }
    },
    {
      name: "unknown mandatory type",
      inject: (peer, conn) => peer.sendRecord(conn, { t: "future.mandatory", ch: 0 })
    },
    {
      name: "text frame",
      inject: (peer, conn) => peer.sendTextFrame(conn, JSON.stringify({ v: 1, t: "ping", ch: 0, s: conn.serverSeq + 1, at: 100 }))
    }
  ];

  for (const tc of badCases) {
    let dispatched = 0;
    const fx = makeClientFixture({
      terminalConsumer: {
        onOpen() { dispatched += 1; return { ok: true }; },
        onRecord() { dispatched += 1; }
      }
    });
    try {
      fx.client.start();
      assert.equal(fx.client.getState(), "ready", `${tc.name}: setup ready`);
      const conn = fx.peer.allConnections()[0];
      tc.inject(fx.peer, conn);
      assert.equal(conn.closed, true, `${tc.name}: connection must close`);
      assert.equal(dispatched, 0, `${tc.name}: must close before any dispatch`);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // Positive: unknown x-* extension ignored after envelope/ch/s check, bidirectional same s, two generations, local term.open refusal emits err & frees ch
  const openedChannels = [];
  let refuseNextOpen = true;
  const fxOk = makeClientFixture({
    terminalConsumer: {
      onOpen(open) {
        if (refuseNextOpen) {
          refuseNextOpen = false;
          return { ok: false, code: "excluded", retryable: false };
        }
        openedChannels.push(open.ch);
        return {
          ok: true,
          opened: {
            sid: open.sid,
            generation: "g1",
            incarnation: "i1",
            status: "running",
            latestSeq: 0,
            holderKind: "none",
            size: { cols: 80, rows: 24 }
          }
        };
      }
    }
  });
  try {
    fxOk.client.start();
    assert.equal(fxOk.client.getState(), "ready");
    const conn1 = fxOk.peer.allConnections()[0];
    // Unknown x-* extension on ch 0 with valid s=3 -> ignored, link stays alive
    fxOk.peer.sendRecord(conn1, { t: "x-future-hint", ch: 0, payload: 42 });
    assert.equal(conn1.closed, false);
    assert.equal(fxOk.client.getState(), "ready");

    // Local refusal of term.open on ch 2 -> sends err on ch 2 and frees ch 2 without closing link
    fxOk.peer.sendTermOpen(conn1, { ch: 2, sid: "n-a" });
    assert.equal(conn1.closed, false);
    const errRec = conn1.decodedClientRecords.find((r) => r.t === "err" && r.ch === 2);
    assert.equal(errRec?.code, "excluded");

    // ch 2 was freed -> can now be opened cleanly!
    fxOk.peer.sendTermOpen(conn1, { ch: 2, sid: "n-a" });
    assert.equal(conn1.closed, false);
    assert.deepEqual(openedChannels, [2]);
    // Bidirectional simultaneous s numbers (peer s >= 2, client s >= 2 both work)
    fxOk.peer.sendPing(conn1);
    const pong = conn1.decodedClientRecords.find((r) => r.t === "pong");
    assert.ok(pong);

    // Reusing already active ch 2 -> protocol error closes link
    fxOk.peer.sendTermOpen(conn1, { ch: 2, sid: "n-b" });
    assert.equal(conn1.closed, true);

    // Advance to reconnect -> second generation resets s to 1 in both directions!
    fxOk.clock.advance(2_000);
    assert.equal(fxOk.client.getState(), "ready");
    assert.equal(fxOk.client.getLinkGeneration(), 2);
    const conn2 = fxOk.peer.allConnections()[1];
    assert.equal(conn2.decodedClientRecords[0].s, 1);
    assert.equal(conn2.decodedServerRecords[0].s, 1);
    fxOk.client.stop();
  } finally {
    cleanup(fxOk.dirs);
  }
});

// ============================================================================
// 4. Crédit indépendant
// ============================================================================

test("independent channel credit: record & byte caps on ch 2 do not stall ch 3, duplicate credit grants zero, off-frontier/regressive/unknown/stale rejected", () => {
  const creditEvents = [];
  const fx = makeClientFixture({
    terminalConsumer: {
      onOpen(open) {
        return {
          ok: true,
          opened: {
            sid: open.sid,
            generation: "g1",
            incarnation: "i1",
            status: "running",
            latestSeq: 0,
            holderKind: "none",
            size: { cols: 80, rows: 24 }
          }
        };
      },
      onCredit(ch, avail) {
        creditEvents.push({ ch, ...avail });
      }
    }
  });
  try {
    fx.client.start();
    const conn = fx.peer.allConnections()[0];

    // Allocate ch 2 and ch 3
    fx.peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });
    fx.peer.sendTermOpen(conn, { ch: 3, sid: "n-b" });

    // Grant 2 records, 25 bytes on ch 2; 4 records, 4000 bytes on ch 3
    fx.peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 2, sendLimitBytes: 25 });
    fx.peer.sendCredit(conn, 3, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 4, sendLimitBytes: 4000 });

    const mkOut = (sid, seq, text) => ({
      t: "term.out",
      sid,
      incarnation: "i1",
      firstSeq: seq,
      lastSeq: seq,
      dataB64: Buffer.from(text, "utf8").toString("base64")
    });

    // Exhaust record count on ch 2 (2 records of 10 bytes each -> 20/25 bytes, 2/2 records)
    assert.equal(fx.client.trySendOutput(2, mkOut("n-a", 1, "0123456789"), 10), "sent");
    assert.equal(fx.client.trySendOutput(2, mkOut("n-a", 2, "0123456789"), 10), "sent");
    assert.equal(fx.client.trySendOutput(2, mkOut("n-a", 3, "0123456789"), 10), "no-credit");
    assert.equal((conn.receivedTermOut.get(2) ?? []).length, 2);

    // Meanwhile ch 3 advances!
    assert.equal(fx.client.trySendOutput(3, mkOut("n-b", 1, "hello-ch3"), 9), "sent");
    assert.equal((conn.receivedTermOut.get(3) ?? []).length, 1);

    // Repeat identical credit values on ch 2 with new valid s -> grants ZERO extra capacity
    fx.peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 2, sendLimitBytes: 25 });
    assert.equal(fx.client.trySendOutput(2, mkOut("n-a", 3, "0123456789"), 10), "no-credit");
    assert.equal(conn.closed, false);

    // Grant new limit allowing byte exhaustion (ack 2 records / 20 bytes, limit 5 records / 35 bytes -> 15 bytes free)
    fx.peer.sendCredit(conn, 2, { receivedThroughSeq: 2, receivedThroughBytes: 20, sendLimitSeq: 5, sendLimitBytes: 35 });
    assert.equal(fx.client.trySendOutput(2, mkOut("n-a", 3, "1234567890"), 10), "sent"); // 30 bytes total, 5 left
    assert.equal(fx.client.trySendOutput(2, mkOut("n-a", 4, "123456"), 6), "no-credit"); // 6 > 5 bytes left!
    assert.equal((conn.receivedTermOut.get(2) ?? []).length, 3);
    // ch 3 still advances!
    assert.equal(fx.client.trySendOutput(3, mkOut("n-b", 2, "more-ch3"), 8), "sent");
    assert.equal((conn.receivedTermOut.get(3) ?? []).length, 2);

    // New limit allows EXACTLY the next output (sendLimitSeq stays 5, sendLimitBytes advances to 36 -> 6 bytes free)
    fx.peer.sendCredit(conn, 2, { receivedThroughSeq: 3, receivedThroughBytes: 30, sendLimitSeq: 5, sendLimitBytes: 36 });
    assert.equal(fx.client.trySendOutput(2, mkOut("n-a", 4, "123456"), 6), "sent");
    assert.equal(fx.client.trySendOutput(2, mkOut("n-a", 5, "x"), 1), "no-credit");

    // Control messages still pass with 0 data credit
    assert.equal(fx.client.sendControl(2, { t: "term.gap", sid: "n-a", fromSeq: 5, toSeq: 6 }), true);

    // Drop connection and reconnect -> verify stale connection message on reused ch 2 is ignored!
    const oldConn = conn;
    fx.peer.dropConnection(oldConn, "transient");
    fx.clock.advance(2_000);
    assert.equal(fx.client.getState(), "ready");
    const newConn = fx.peer.allConnections()[1];
    fx.peer.sendTermOpen(newConn, { ch: 2, sid: "n-a" });
    // Late credit delivered on OLD connection must be ignored and NOT grant credit on newConn!
    oldConn.handlers.onMessage(fx.peer.contract.encodeFrame({
      v: 1, t: "credit", ch: 2, s: 99,
      receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 4, sendLimitBytes: 4000
    }));
    assert.deepEqual(fx.client.availableOutput(2), { records: 0, bytes: 0 });
    assert.equal(newConn.closed, false);
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }

  // Protocol errors: off-frontier ack, regressive limit, unknown channel, excessive window
  const creditErrors = [
    {
      name: "off-frontier ack bytes",
      trigger: (peer, conn, client) => {
        peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });
        peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 2, sendLimitBytes: 100 });
        client.trySendOutput(2, { t: "term.out", sid: "n-a", incarnation: "i1", firstSeq: 1, lastSeq: 1, dataB64: Buffer.from("abc").toString("base64") }, 3);
        // Sent 3 bytes at seq 1, ack claims 4 bytes -> off frontier!
        peer.sendCredit(conn, 2, { receivedThroughSeq: 1, receivedThroughBytes: 4, sendLimitSeq: 3, sendLimitBytes: 100 });
      }
    },
    {
      name: "regressive limit",
      trigger: (peer, conn) => {
        peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });
        peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 4, sendLimitBytes: 1000 });
        peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 3, sendLimitBytes: 1000 });
      }
    },
    {
      name: "credit on unknown channel",
      trigger: (peer, conn) => {
        peer.sendCredit(conn, 9, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 1, sendLimitBytes: 100 });
      }
    },
    {
      name: "window above 8 records",
      trigger: (peer, conn) => {
        peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });
        peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 9, sendLimitBytes: 1000 });
      }
    }
  ];

  for (const ce of creditErrors) {
    const fxErr = makeClientFixture({
      terminalConsumer: {
        onOpen(open) {
          return {
            ok: true,
            opened: { sid: open.sid, generation: "g1", incarnation: "i1", status: "running", latestSeq: 0, holderKind: "none", size: { cols: 80, rows: 24 } }
          };
        }
      }
    });
    try {
      fxErr.client.start();
      const conn = fxErr.peer.allConnections()[0];
      ce.trigger(fxErr.peer, conn, fxErr.client);
      assert.equal(conn.closed, true, `${ce.name}: must close connection`);
      fxErr.client.stop();
    } finally {
      cleanup(fxErr.dirs);
    }
  }
});

// ============================================================================
// 5. Veille, perte et arrêt (watch, ping/pong, backoff+jitter, revoked, kill, bye)
// ============================================================================

test("idle, watch, ping/pong, backoff with jitter, revoked, kill, bye and 512-row provider framing", () => {
  // 5a. Idle liveness, watch.start/stop, ping at 15s, single closure at 45s without pong
  {
    const fx = makeClientFixture();
    try {
      fx.client.start();
      const conn = fx.peer.allConnections()[0];
      fx.peer.sendCredit(conn, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });

      // Before watch.start: zero cat.*, x-liveness at 5s, ping at 15s
      fx.clock.advance(15_000);
      assert.equal(conn.receivedCatalogue.length, 0, "zero cat.* before watch.start");
      const liveness = conn.decodedClientRecords.filter((r) => r.t === "x-liveness" && r.ch === 0);
      assert.ok(liveness.length >= 2, "node liveness every 5s while idle");
      const pings = conn.decodedClientRecords.filter((r) => r.t === "ping" && r.ch === 0);
      assert.equal(pings.length, 1, "single ping at 15s");

      // Start watch -> paginated snapshot emitted
      fx.peer.sendWatchStart(conn);
      assert.equal(conn.receivedCatalogue.length, 2);
      assert.equal(conn.receivedCatalogue[0].record.t, "cat.snapshot.part");
      assert.equal(conn.receivedCatalogue[1].record.t, "cat.snapshot.end");
      assert.equal(conn.catalogueView?.rows.length, 2);

      // Stop watch -> zero cat.* afterwards
      fx.peer.sendWatchStop(conn);
      const countAfterStop = conn.receivedCatalogue.length;
      fx.catalogue.emitRow(sampleRow("n-c", "inst-B"));
      assert.equal(conn.receivedCatalogue.length, countAfterStop, "zero cat.* after watch.stop");

      // Disable peer autoPong -> advance 45s -> single closure!
      fx.peer.setAutoPong(false);
      const lossesBefore = fx.linkEvents.filter((e) => e.kind === "link-lost").length;
      fx.clock.advance(45_000);
      assert.equal(conn.closed, true, "must close after 45s without pong");
      const lossesAfter = fx.linkEvents.filter((e) => e.kind === "link-lost").length;
      assert.equal(lossesAfter - lossesBefore, 1, "single closure on pong timeout");
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 5b. Backoff series 1, 2, 4, 8, 16, 30s with jitter bounds (0, 0.5, 1.0) & single timer on error+close
  for (const [label, rngVal, expected] of [
    ["min-jitter", 0, [1000, 1800, 3600, 7200, 14400, 27000, 27000]],
    ["mid-jitter", 0.5, [1000, 2000, 4000, 8000, 16000, 30000, 30000]],
    ["max-jitter", 1, [1100, 2200, 4400, 8800, 17600, 30000, 30000]]
  ]) {
    const dirs = makeIsolation();
    const clock = new FakeClock(1_700_000_000_000);
    try {
      const key = generateNodeKey({ configDir: dirs.configDir });
      const attemptTimes = [];
      let failAttempts = expected.length;
      const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
      peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-bo", publicKeyPem: key.publicKeyPem });
      const realConnector = peer.createConnector("bo");
      const flakyConnector = {
        open(endpoint, handlers) {
          attemptTimes.push(clock.now());
          if (failAttempts > 0) {
            failAttempts -= 1;
            const c = {
              send() {},
              close() {},
              abort() {}
            };
            // Deliver BOTH error and close together -> must schedule only ONE timer!
            handlers.onError(new Error("connect-fail"));
            handlers.onClose("connect-fail");
            return c;
          }
          return realConnector.open(endpoint, handlers);
        }
      };
      const client = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-bo", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: flakyConnector,
        contract: peer.contract,
        clock,
        random: () => rngVal,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      client.start();
      for (const delay of expected) {
        assert.equal(clock.pendingTimerCount(), 1, `${label}: single reconnect timer`);
        clock.advance(delay);
      }
      const diffs = [];
      for (let i = 1; i < attemptTimes.length; i++) {
        diffs.push(attemptTimes[i] - attemptTimes[i - 1]);
      }
      assert.deepEqual(diffs, expected, `${label}: backoff series mismatch`);
      assert.equal(client.getState(), "ready");
      client.stop();
    } finally {
      cleanup(dirs);
    }
  }

  // 5c. Transient drop -> new challenge, new generation, new snapshot under watch
  {
    const fx = makeClientFixture();
    try {
      fx.client.start();
      const conn1 = fx.peer.allConnections()[0];
      const nonce1 = conn1.nonce;
      fx.peer.sendCredit(conn1, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
      fx.peer.sendWatchStart(conn1);
      assert.equal(conn1.receivedCatalogue.length, 2);

      fx.peer.deliverErrorAndClose(conn1, "net-reset");
      fx.clock.advance(1_000);
      assert.equal(fx.client.getState(), "ready");
      assert.equal(fx.client.getLinkGeneration(), 2);
      const conn2 = fx.peer.allConnections()[1];
      assert.notEqual(conn2.nonce, nonce1, "reconnect must use a fresh challenge");
      fx.peer.sendCredit(conn2, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
      fx.peer.sendWatchStart(conn2);
      assert.equal(conn2.receivedCatalogue.length, 2);
      assert.equal(conn2.receivedCatalogue[0].record.t, "cat.snapshot.part");
      assert.equal(conn2.receivedCatalogue[1].record.t, "cat.snapshot.end");
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 5d. Revoked -> close <= 1s, enrolment forgotten via callback, LH-01 key preserved, future auth refused
  {
    const fx = makeClientFixture();
    try {
      fx.client.start();
      const conn = fx.peer.allConnections()[0];
      const t0 = fx.clock.now();
      fx.peer.sendRevoked(conn, "revoked");
      assert.equal(conn.closed, true);
      assert.ok(fx.clock.now() - t0 <= 1000);
      assert.equal(fx.client.getState(), "revoked");
      assert.equal(fx.revokedCallbacks.length, 1);
      assert.equal(fx.revokedCallbacks[0].enrolmentRef, fx.enrolment.enrolmentRef);
      // LH-01 key remains intact for other enrolments
      assert.equal(loadNodeKey({ configDir: fx.dirs.configDir }).state, "present");
      const attemptsBefore = fx.peer.attemptsFor("client-1");
      fx.clock.advance(120_000);
      assert.equal(fx.peer.attemptsFor("client-1"), attemptsBefore, "no reconnect after revoked");
      // New client for same enrolment is refused by peer
      const c2 = new TrunkClient({
        root: fx.dirs.root,
        env: TEST_ENV,
        enrolment: fx.enrolment,
        nodeKeyOptions: { configDir: fx.dirs.configDir },
        connector: fx.peer.createConnector("after-revoke"),
        contract: fx.peer.contract,
        clock: fx.clock,
        catalogue: new FakeCatalogueDouble({ clock: fx.clock })
      });
      c2.start();
      // A handshake on the revoked record is refused before `ready` and ends as
      // `revoked` too (provisional code `enrolment-revoked`), with zero retries.
      assert.equal(c2.getState(), "revoked");
      assert.equal(c2.readLinkStatus()?.state, "revoked");
      assert.equal(c2.readLinkStatus()?.reason, "revoked");
      const refusal = fx.peer.allConnections()[fx.peer.allConnections().length - 1].decodedServerRecords.find((r) => r.t === "err");
      assert.deepEqual({ code: refusal?.code, retryable: refusal?.retryable }, { code: "enrolment-revoked", retryable: false });
      fx.clock.advance(10 * 60_000);
      assert.equal(fx.peer.attemptsFor("after-revoke"), 1);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 5e. Kill -> local kill lock written, close <= 1s, zero reconnect callbacks
  {
    const fx = makeClientFixture();
    try {
      fx.client.start();
      const conn = fx.peer.allConnections()[0];
      const t0 = fx.clock.now();
      fx.peer.sendKill(conn, "emergency");
      assert.equal(conn.closed, true);
      assert.ok(fx.clock.now() - t0 <= 1000);
      assert.equal(fx.client.getState(), "killed");
      assert.equal(readRemoteControlKillFlag(fx.dirs.root).kill, true);
      const before = fx.peer.attemptsFor("client-1");
      fx.clock.advance(120_000);
      assert.equal(fx.peer.attemptsFor("client-1"), before);
      assert.equal(fx.clock.pendingTimerCount(), 0);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 5f. Voluntary bye -> clean close, zero reconnect
  {
    const fx = makeClientFixture();
    try {
      fx.client.start();
      const conn = fx.peer.allConnections()[0];
      fx.peer.sendBye(conn);
      assert.equal(fx.client.getState(), "stopped");
      const before = fx.peer.attemptsFor("client-1");
      fx.clock.advance(120_000);
      assert.equal(fx.peer.attemptsFor("client-1"), before);
      assert.equal(fx.clock.pendingTimerCount(), 0);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 5g. 512-row catalogue framing at 8192 B and 256-row framing at 4096 B + mid-series cut restarts with snapshot
  {
    const rows512 = Array.from({ length: 512 }, (_, i) =>
      sampleRow(`n-${String(i).padStart(4, "0")}`, i % 2 === 0 ? "inst-A" : "inst-B")
    );
    for (const [cap, inputRows] of [[8192, rows512], [4096, rows512.slice(0, 256)]]) {
      const provider = createSimulatedTrunkContractProvider({ maxCatalogueRecordBytes: cap });
      const fx = makeClientFixture({ contract: provider, initialRows: inputRows });
      try {
        fx.client.start();
        const conn = fx.peer.allConnections()[0];
        // Pump credit incrementally in batches of 8 records
        let ackSeq = 0;
        let ackBytes = 0;
        fx.peer.sendCredit(conn, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
        fx.peer.sendWatchStart(conn);
        let guard = 0;
        while (conn.receivedCatalogue.length > ackSeq && guard++ < 40) {
          for (let i = ackSeq; i < conn.receivedCatalogue.length; i++) {
            assert.ok(conn.receivedCatalogue[i].encodedBytes <= cap, `frame ${i} <= ${cap}`);
            ackBytes += conn.receivedCatalogue[i].encodedBytes;
          }
          ackSeq = conn.receivedCatalogue.length;
          fx.peer.sendCredit(conn, 1, {
            receivedThroughSeq: ackSeq,
            receivedThroughBytes: ackBytes,
            sendLimitSeq: ackSeq + 8,
            sendLimitBytes: ackBytes + 131072
          });
        }
        // Reconstruct catalogue from received parts + end via peer CatalogueSliceStager
        assert.equal(conn.receivedCatalogue[0].record.t, "cat.snapshot.part");
        assert.equal(conn.receivedCatalogue[conn.receivedCatalogue.length - 1].record.t, "cat.snapshot.end");
        assert.ok(conn.receivedCatalogue.length > 4, `${inputRows.length} rows must split across multiple <= ${cap} frames`);
        assert.equal(conn.catalogueView?.rows.length, inputRows.length);
        fx.client.stop();
      } finally {
        cleanup(fx.dirs);
      }
    }
  }
});

// ============================================================================
// 6. Coupe-circuit avant connexion (flag off, H2A_REMOTE_OFF, kill file, reconnect guard, CLI/MCP status)
// ============================================================================

test("kill-switch before connect and before reconnect: H2A_REMOTE_OFF, kill file, flag off, CLI/MCP visibility", () => {
  // Normalization predicate checks
  assert.equal(isRemoteControlKilledByEnv({}), false);
  assert.equal(isRemoteControlKilledByEnv({ H2A_REMOTE_OFF: "" }), false);
  assert.equal(isRemoteControlKilledByEnv({ H2A_REMOTE_OFF: "0" }), false);
  assert.equal(isRemoteControlKilledByEnv({ H2A_REMOTE_OFF: " FALSE " }), false);
  assert.equal(isRemoteControlKilledByEnv({ H2A_REMOTE_OFF: "1" }), true);
  assert.equal(isRemoteControlKilledByEnv({ H2A_REMOTE_OFF: " yes " }), true);

  // Flag off -> zero key access, zero connector, zero timers
  {
    const fx = makeClientFixture({ env: {}, skipKeyGen: true, skipRegister: true });
    try {
      const res = fx.client.start();
      assert.equal(res.ok, false);
      assert.equal(res.reason, "remote-control-disabled");
      assert.equal(fx.peer.attemptsFor("client-1"), 0);
      assert.equal(fx.clock.pendingTimerCount(), 0);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // H2A_REMOTE_OFF="1" and " yes " with H2A_REMOTE_CONTROL=1 -> blocks before key read/connect/timer AND sets local kill file!
  for (const val of ["1", " yes "]) {
    const fx = makeClientFixture({
      env: { H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1", H2A_REMOTE_OFF: val },
      skipKeyGen: true,
      skipRegister: true
    });
    try {
      const res = fx.client.start();
      assert.equal(res.ok, false);
      assert.equal(res.reason, "killed-by-env");
      assert.equal(fx.peer.attemptsFor("client-1"), 0);
      assert.equal(fx.clock.pendingTimerCount(), 0);
      assert.equal(readRemoteControlKillFlag(fx.dirs.root).kill, true, "env kill must also write local kill file");

      // Removing H2A_REMOTE_OFF afterwards still stays blocked because local kill file holds!
      delete fx.env.H2A_REMOTE_OFF;
      const res2 = fx.client.start();
      assert.equal(res2.ok, false);
      assert.equal(res2.reason, "killed");
      assert.equal(fx.peer.attemptsFor("client-1"), 0);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // Allowed values of H2A_REMOTE_OFF when kill file absent
  for (const val of [undefined, "", "0", " FALSE "]) {
    const env = { H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1", ...(val !== undefined ? { H2A_REMOTE_OFF: val } : {}) };
    const fx = makeClientFixture({ env });
    try {
      const res = fx.client.start();
      assert.equal(res.ok, true, `H2A_REMOTE_OFF=${JSON.stringify(val)} must allow connection`);
      assert.equal(fx.client.getState(), "ready");
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // Initial open with ONLY local kill file already present -> zero attempts, zero timers
  {
    const fx = makeClientFixture({ skipKeyGen: true, skipRegister: true });
    try {
      setRemoteControlKillFlag(fx.dirs.root);
      const res = fx.client.start();
      assert.equal(res.ok, false);
      assert.equal(res.reason, "killed");
      assert.equal(fx.peer.attemptsFor("client-1"), 0);
      assert.equal(fx.clock.pendingTimerCount(), 0);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // Armed reconnect timer: activate H2A_REMOTE_OFF, then kill file, then unset H2A_REMOTE_CONTROL in 3 separate cases
  for (const mode of ["env-off", "kill-file", "flag-off"]) {
    const env = { H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1" };
    const fx = makeClientFixture({ env });
    try {
      fx.client.start();
      assert.equal(fx.client.getState(), "ready");
      const conn = fx.peer.allConnections()[0];
      fx.peer.dropConnection(conn, "transient-cut");
      assert.equal(fx.clock.pendingTimerCount(), 1, `${mode}: reconnect timer armed`);
      const attemptsBefore = fx.peer.attemptsFor("client-1");

      if (mode === "env-off") env.H2A_REMOTE_OFF = "1";
      else if (mode === "kill-file") setRemoteControlKillFlag(fx.dirs.root);
      else delete env.H2A_REMOTE_CONTROL;

      fx.clock.advance(60_000);
      assert.equal(fx.peer.attemptsFor("client-1"), attemptsBefore, `${mode}: zero extra attempts at backoff expiry`);
      assert.equal(fx.clock.pendingTimerCount(), 0, `${mode}: zero remaining timers`);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // CLI and MCP status expose kill = killByEnv || killByFile and both booleans even without opening a link
  {
    const dirs = makeIsolation();
    try {
      // Case 1: H2A_REMOTE_OFF only (no kill file, no link opened)
      const cliEnvOff = captureStreams();
      assert.equal(
        runCli(["remote", "status", "--root", dirs.root], cliEnvOff.streams, { env: { H2A_REMOTE_CONTROL: "1", H2A_REMOTE_OFF: " yes " } }),
        0
      );
      const j1 = JSON.parse(cliEnvOff.out());
      assert.equal(j1.kill, true);
      assert.equal(j1.killByEnv, true);
      assert.equal(j1.killByFile, false);

      // MCP reader for H2A_REMOTE_OFF
      const prevFlag = process.env.H2A_REMOTE_CONTROL;
      const prevOff = process.env.H2A_REMOTE_OFF;
      process.env.H2A_REMOTE_CONTROL = "1";
      process.env.H2A_REMOTE_OFF = "1";
      try {
        const mcp1 = createMcpServer({ root: dirs.root, store: createLocalStore({ root: dirs.root }) }).callTool("h2a_remote_status", {});
        assert.equal(mcp1.kill, true);
        assert.equal(mcp1.killByEnv, true);
        assert.equal(mcp1.killByFile, false);
      } finally {
        if (prevOff !== undefined) process.env.H2A_REMOTE_OFF = prevOff;
        else delete process.env.H2A_REMOTE_OFF;
        if (prevFlag !== undefined) process.env.H2A_REMOTE_CONTROL = prevFlag;
        else delete process.env.H2A_REMOTE_CONTROL;
      }

      // Case 2: kill file only (no H2A_REMOTE_OFF)
      setRemoteControlKillFlag(dirs.root);
      const cliFile = captureStreams();
      assert.equal(
        runCli(["remote", "status", "--root", dirs.root], cliFile.streams, { env: { H2A_REMOTE_CONTROL: "1" } }),
        0
      );
      const j2 = JSON.parse(cliFile.out());
      assert.equal(j2.kill, true);
      assert.equal(j2.killByEnv, false);
      assert.equal(j2.killByFile, true);

      const prevFlag2 = process.env.H2A_REMOTE_CONTROL;
      const prevOff2 = process.env.H2A_REMOTE_OFF;
      process.env.H2A_REMOTE_CONTROL = "1";
      delete process.env.H2A_REMOTE_OFF;
      try {
        const mcp2 = createMcpServer({ root: dirs.root, store: createLocalStore({ root: dirs.root }) }).callTool("h2a_remote_status", {});
        assert.equal(mcp2.kill, true);
        assert.equal(mcp2.killByEnv, false);
        assert.equal(mcp2.killByFile, true);
      } finally {
        if (prevOff2 !== undefined) process.env.H2A_REMOTE_OFF = prevOff2;
        if (prevFlag2 !== undefined) process.env.H2A_REMOTE_CONTROL = prevFlag2;
        else delete process.env.H2A_REMOTE_CONTROL;
      }
    } finally {
      cleanup(dirs);
    }
  }
});

// ============================================================================
// 7. Instance sur lien vivant (ready.revokedInstances, bind A/B, reg-1 negative, replay, live revoke A, B & terminal continue, concurrent lock)
// ============================================================================

test("instance lifecycle on live link: ready.revokedInstances before snapshot, instance.bind with instance key only, reg-1 negative, replays, live revoke A while B and terminal continue, persistence", () => {
  // 7a. ready.revokedInstances contains A -> applied BEFORE startWatch & first snapshot; empty ready next time still keeps A revoked
  {
    const fx = makeClientFixture({
      enrolmentMeta: { revokedInstances: ["inst-A"] }
    });
    try {
      fx.client.start();
      assert.equal(fx.client.getState(), "ready");
      const conn = fx.peer.allConnections()[0];
      fx.peer.sendCredit(conn, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
      fx.peer.sendWatchStart(conn);

      const applyIdx = fx.catalogue.calls.findIndex((c) => c.op === "applyRevokedInstances");
      const watchIdx = fx.catalogue.calls.findIndex((c) => c.op === "startWatch");
      assert.ok(applyIdx >= 0, "applyRevokedInstances must be called");
      assert.ok(watchIdx > applyIdx, "applyRevokedInstances must happen before startWatch");
      const part = conn.receivedCatalogue[0].record;
      assert.equal(part.t, "cat.snapshot.part");
      const rowA = conn.catalogueView?.rows.find((r) => r.sid === "n-a");
      assert.equal(rowA.instanceStatus, "revoked", "first snapshot must already show A revoked");
      fx.client.stop();

      // Reconnect on new client with EMPTY ready.revokedInstances -> persisted store still keeps A revoked!
      const peer2 = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock: fx.clock, env: TEST_ENV });
      peer2.registerEnrolment({
        nodeId: fx.key.nodeId,
        enrolmentRef: fx.enrolment.enrolmentRef,
        publicKeyPem: fx.key.publicKeyPem,
        revokedInstances: []
      });
      const cat2 = new FakeCatalogueDouble({
        clock: fx.clock,
        initialRows: [sampleRow("n-a", "inst-A"), sampleRow("n-b", "inst-B")]
      });
      const c2 = new TrunkClient({
        root: fx.dirs.root,
        env: TEST_ENV,
        enrolment: fx.enrolment,
        nodeKeyOptions: { configDir: fx.dirs.configDir },
        connector: peer2.createConnector("c2"),
        contract: peer2.contract,
        clock: fx.clock,
        catalogue: cat2
      });
      c2.start();
      const conn2 = peer2.allConnections()[0];
      peer2.sendCredit(conn2, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
      peer2.sendWatchStart(conn2);
      assert.equal(conn2.catalogueView?.rows.find((r) => r.sid === "n-a")?.instanceStatus, "revoked");
      c2.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 7b. Bind A and B on live link, negative reg-1, node-key-only fails, replays fail, live revoke A, B & terminal continue
  {
    const fx = makeClientFixture({
      terminalConsumer: {
        onOpen(open) {
          return {
            ok: true,
            opened: { sid: open.sid, generation: "g1", incarnation: "i1", status: "running", latestSeq: 0, holderKind: "none", size: { cols: 80, rows: 24 } }
          };
        }
      }
    });
    try {
      const instA = createRegisteredInstance(fx.dirs.root, "inst-A");
      const instB = createRegisteredInstance(fx.dirs.root, "inst-B");
      // Negative registration: id === "reg-1" while instance === "inst-mismatch"
      createRegisteredInstance(fx.dirs.root, "inst-mismatch", { idOverride: "reg-1" });

      fx.client.start();
      assert.equal(fx.client.getState(), "ready");
      const conn = fx.peer.allConnections()[0];
      const initialGen = fx.client.getLinkGeneration();
      const initialBindNonce = conn.decodedServerRecords.find((r) => r.t === "ready").bindNonce;

      // Start watch & grant credit on ch 1
      fx.peer.sendCredit(conn, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
      fx.peer.sendWatchStart(conn);
      assert.equal(conn.receivedCatalogue.length, 2);

      // Open terminal channel 2 attached to session n-a (origin inst-A) and grant credit
      fx.peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });
      fx.peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });

      // Negative reg-1 produces ZERO instance.bind
      const bindsBeforeNeg = conn.decodedClientRecords.filter((r) => r.t === "instance.bind").length;
      const negRes = fx.client.bindInstance("inst-mismatch");
      assert.equal(negRes.ok, false);
      assert.equal(conn.decodedClientRecords.filter((r) => r.t === "instance.bind").length, bindsBeforeNeg);

      // Bind A and B
      const wireA = wireInstanceId("inst-A");
      const wireB = wireInstanceId("inst-B");
      assert.equal(fx.client.bindInstance("inst-A").ok, true);
      assert.equal(fx.client.bindInstance("inst-B").ok, true);
      const bindRecs = conn.decodedClientRecords.filter((r) => r.t === "instance.bind");
      assert.equal(bindRecs.length, 2);
      assert.equal(bindRecs[0].instanceId, wireA);
      assert.equal(bindRecs[1].instanceId, wireB);
      assert.notEqual(bindRecs[0].bindNonce, bindRecs[1].bindNonce, "bindNonce must rotate");
      assert.equal(fx.client.admitInstanceAct("inst-A").ok, true);
      assert.equal(fx.client.admitInstanceAct("inst-B").ok, true);

      // Node key signing instance.bind (instead of instance key) must fail at peer
      const rawPubA = extractRawEd25519PublicKeyBase64(instA.publicKeyPem);
      const fpA = formatWET2Fingerprint(Buffer.from(rawPubA, "base64"));
      assert.match(fpA, /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
      {
        const peerBad = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock: fx.clock, env: TEST_ENV });
        peerBad.registerEnrolment({ nodeId: fx.key.nodeId, enrolmentRef: "enr-badbind", publicKeyPem: fx.key.publicKeyPem });
        const cBad = new TrunkClient({
          root: fx.dirs.root,
          env: TEST_ENV,
          enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-badbind", nodeId: fx.key.nodeId },
          nodeKeyOptions: { configDir: fx.dirs.configDir },
          connector: peerBad.createConnector("badbind"),
          contract: peerBad.contract,
          clock: fx.clock,
          catalogue: new FakeCatalogueDouble({ clock: fx.clock })
        });
        cBad.start();
        const badConn = peerBad.allConnections()[0];
        const curNonce = badConn.currentBindNonce;
        // Sign with NODE key instead of instance key
        const nodeSig = signTrunkAuthPayload({
          meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-badbind",
          nodeId: fx.key.nodeId, instanceId: wireA, instancePublicKey: rawPubA, bindNonce: curNonce
        }, fx.key.privateKeyPem);
        cBad.sendControl(0, {
          t: "instance.bind", instanceId: wireA, instancePublicKey: rawPubA,
          instanceFingerprint: fpA, bindNonce: curNonce, sig: nodeSig
        });
        const boundResp = badConn.decodedServerRecords.find((r) => r.t === "instance.bound");
        assert.equal(boundResp.status, "refused");
        assert.equal(boundResp.reason, "bad-signature");
        cBad.stop();

        // Replay A's valid bind record with old bindNonce on a fresh connection -> refused!
        const cOldNonce = new TrunkClient({
          root: fx.dirs.root,
          env: TEST_ENV,
          enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-badbind", nodeId: fx.key.nodeId },
          nodeKeyOptions: { configDir: fx.dirs.configDir },
          connector: peerBad.createConnector("oldnonce"),
          contract: peerBad.contract,
          clock: fx.clock,
          catalogue: new FakeCatalogueDouble({ clock: fx.clock })
        });
        cOldNonce.start();
        const oldNonceConn = peerBad.allConnections()[peerBad.allConnections().length - 1];
        cOldNonce.sendControl(0, {
          t: "instance.bind", instanceId: wireA, instancePublicKey: bindRecs[0].instancePublicKey,
          instanceFingerprint: bindRecs[0].instanceFingerprint, bindNonce: initialBindNonce, sig: bindRecs[0].sig
        });
        const replayResp = oldNonceConn.decodedServerRecords.find((r) => r.t === "instance.bound");
        assert.equal(replayResp.status, "refused");
        cOldNonce.stop();
      }

      // Replay A's valid bind onto another tenant / endpoint / enrolment -> all refused!
      for (const replayTarget of [
        { label: "other-tenant", tenantId: "tenant-other", endpoint: ENDPOINT, enrolmentRef: fx.enrolment.enrolmentRef },
        { label: "other-endpoint", tenantId: TENANT, endpoint: "wss://other.sent-tech.ca/trunk/v1", enrolmentRef: fx.enrolment.enrolmentRef },
        { label: "other-enrolment", tenantId: TENANT, endpoint: ENDPOINT, enrolmentRef: "enr-other-2" }
      ]) {
        const peerR = new FakeBinaryTrunkPeer({
          meshId: MESH, tenantId: replayTarget.tenantId, endpoint: replayTarget.endpoint, clock: fx.clock, env: TEST_ENV
        });
        peerR.registerEnrolment({ nodeId: fx.key.nodeId, enrolmentRef: replayTarget.enrolmentRef, publicKeyPem: fx.key.publicKeyPem });
        const cR = new TrunkClient({
          root: fx.dirs.root,
          env: TEST_ENV,
          enrolment: {
            meshId: MESH, endpoint: replayTarget.endpoint, tenantId: replayTarget.tenantId,
            enrolmentRef: replayTarget.enrolmentRef, nodeId: fx.key.nodeId
          },
          nodeKeyOptions: { configDir: fx.dirs.configDir },
          connector: peerR.createConnector(`r-${replayTarget.label}`),
          contract: peerR.contract,
          clock: fx.clock,
          catalogue: new FakeCatalogueDouble({ clock: fx.clock })
        });
        cR.start();
        const rConn = peerR.allConnections()[0];
        // Even if server happens to use the exact same bindNonce, cross-tenant/endpoint/enrolment signature MUST fail!
        rConn.currentBindNonce = bindRecs[0].bindNonce;
        cR.sendControl(0, {
          t: "instance.bind",
          instanceId: bindRecs[0].instanceId,
          instancePublicKey: bindRecs[0].instancePublicKey,
          instanceFingerprint: bindRecs[0].instanceFingerprint,
          bindNonce: bindRecs[0].bindNonce,
          sig: bindRecs[0].sig
        });
        const resp = rConn.decodedServerRecords.find((r) => r.t === "instance.bound");
        assert.equal(resp.status, "refused", `replay to ${replayTarget.label} must be refused`);
        cR.stop();
      }

      // Terminal output BEFORE live revocation of A
      assert.equal(
        fx.client.trySendOutput(2, { t: "term.out", sid: "n-a", incarnation: "i1", firstSeq: 1, lastSeq: 1, dataB64: Buffer.from("before").toString("base64") }, 6),
        "sent"
      );

      // Push instance.revoked for A on live link!
      const catCountBefore = conn.receivedCatalogue.length;
      fx.peer.sendInstanceRevoked(conn, wireA, "tenant-admin");

      // Next act of A returns instance-revoked & writes audit naming A
      const actA = fx.client.admitInstanceAct("inst-A");
      assert.equal(actA.ok, false);
      assert.equal(actA.reason, "instance-revoked");
      const auditA = fx.audits.find((e) => e.instanceId === wireA && e.reason === "instance-revoked");
      assert.ok(auditA, "audit must name revoked instance A");
      assert.equal(auditA.meshId, MESH);
      assert.equal(auditA.tenantId, TENANT);
      assert.equal(auditA.enrolmentRef, fx.enrolment.enrolmentRef);

      // Next delta carries complete wire row for A with revoked status
      assert.equal(conn.receivedCatalogue.length, catCountBefore + 1);
      const statusDelta = conn.receivedCatalogue[conn.receivedCatalogue.length - 1].record;
      assert.equal(statusDelta.t, "cat.delta");
      assert.deepEqual(statusDelta.removes, []);
      assert.equal(statusDelta.upserts.length, 1);
      assert.equal(statusDelta.upserts[0].sid, "n-a");
      assert.equal(statusDelta.upserts[0].instanceId, wireA);
      assert.equal(statusDelta.upserts[0].instanceStatus, "revoked");

      // Same generation: B's act AND second terminal output on ch 2 (attached to A) BOTH succeed!
      assert.equal(fx.client.getLinkGeneration(), initialGen);
      assert.equal(fx.client.admitInstanceAct("inst-B").ok, true);
      assert.equal(
        fx.client.trySendOutput(2, { t: "term.out", sid: "n-a", incarnation: "i1", firstSeq: 2, lastSeq: 2, dataB64: Buffer.from("after").toString("base64") }, 5),
        "sent"
      );
      assert.equal((conn.receivedTermOut.get(2) ?? []).length, 2);

      // Verify persisted files are 0600 and contain no secrets
      const revFile = join(fx.dirs.root, "remote-control", "revoked-instances.json");
      const statusFile = join(fx.dirs.root, "remote-control", "link-status.json");
      assert.equal(statSync(revFile).mode & 0o777, 0o600);
      assert.equal(statSync(statusFile).mode & 0o777, 0o600);
      assert.equal(/(BEGIN PRIVATE KEY|signature|nonce)/i.test(readFileSync(statusFile, "utf8")), false);

      // Suppress unused warning on instB
      assert.ok(instB.publicKeyPem);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 7c. Concurrent updates on same root preserve readability, union revocations, leave other root untouched
  {
    const dirsA = makeIsolation();
    const dirsB = makeIsolation();
    try {
      const scope = `${MESH}|${TENANT}|enr-c|node-c`;
      assert.equal(persistRevokedInstancesRegistry(dirsA.root, scope, ["inst-1"]).ok, true);
      assert.equal(persistRevokedInstancesRegistry(dirsA.root, scope, ["inst-2"]).ok, true);
      const reg = readRevokedInstancesRegistry(dirsA.root);
      assert.equal(reg.ok, true);
      assert.deepEqual(reg.entries[scope], {
        stateRevision: 0,
        revoked: [wireInstanceId("inst-1"), wireInstanceId("inst-2")].sort()
      });

      assert.equal(writeLinkStatusFile(dirsA.root, { state: "ready", linkGeneration: 3, updatedAt: 100 }).ok, true);
      assert.equal(writeLinkStatusFile(dirsA.root, { lastRefusal: { code: "bad-signature", instanceId: "inst-X", at: 200 }, updatedAt: 200 }).ok, true);
      const merged = readLinkStatusFile(dirsA.root);
      assert.equal(merged?.state, "ready");
      assert.equal(merged?.linkGeneration, 3);
      assert.equal(merged?.lastRefusal?.code, "bad-signature");
      assert.equal(merged?.lastRefusal?.instanceId, "inst-X");

      // Other root is completely untouched
      assert.equal(existsSync(join(dirsB.root, "remote-control")), false);
    } finally {
      cleanup(dirsA);
      cleanup(dirsB);
    }
  }
});

// ============================================================================
// 8. Additional LH-07 acceptance edges: handshake_busy, 20s/40s outages,
//    mid-series 512-row cut, corrupt revoked registry, active-link kill <= 1s,
//    nodeId mismatch, initial credit before term.opened
// ============================================================================

test("additional LH-07 acceptance edges: handshake_busy, 20s/40s outages, mid-series catalogue cut, corrupt revocation file, active-link kill <= 1s, nodeId mismatch, early credit", () => {
  // 8a. nodeId mismatch -> zero connector attempts
  {
    const fx = makeClientFixture({ nodeId: "node:different-from-key" });
    try {
      const res = fx.client.start();
      assert.equal(res.ok, false);
      assert.equal(res.reason, "node-id-mismatch");
      assert.equal(fx.peer.attemptsFor("client-1"), 0);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 8b. WET-2.2 clause 23: a bad signature locks nothing. One hundred bad `auth`
  //     for one key, one per socket; the real client then connects first time.
  {
    const dirs = makeIsolation();
    const otherDirs = makeIsolation();
    const clock = new FakeClock(1_700_000_000_000);
    try {
      const realKey = generateNodeKey({ configDir: dirs.configDir });
      const wrongKey = generateNodeKey({ configDir: otherDirs.configDir });
      const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
      peer.registerEnrolment({ nodeId: realKey.nodeId, enrolmentRef: "enr-busy", publicKeyPem: realKey.publicKeyPem });

      // Bad signatures made with wrongKey's private key under the real nodeId.
      const refusalCodes = [];
      for (let i = 0; i < 100; i++) {
        const badConn = peer.createConnector(`bad-${i}`).open(ENDPOINT, {
          onMessage(frame) {
            const dec = peer.contract.decodeFrame(frame);
            if (dec.ok && dec.record.t === "err") refusalCodes.push(dec.record.code);
          },
          onClose() {},
          onError() {}
        });
        const hello = peer.allConnections()[peer.allConnections().length - 1].decodedServerRecords[0];
        const badSig = signTrunkAuthPayload({
          nonce: hello.nonce, meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, serverTime: hello.serverTime,
          nodeId: realKey.nodeId, enrolmentRef: "enr-busy", protocolVersions: [1],
          clientMeta: FIXTURE_CLIENT_META, clientTime: clock.now()
        }, wrongKey.privateKeyPem);
        badConn.send(peer.contract.encodeFrame({
          v: 1, t: "auth", ch: 0, s: 1, nodeId: realKey.nodeId, enrolmentRef: "enr-busy",
          protocolVersions: [1], clientMeta: FIXTURE_CLIENT_META, clientTime: clock.now(), signature: badSig
        }));
      }
      assert.equal(refusalCodes.length, 100);
      assert.equal(refusalCodes.includes("handshake_busy"), false, "a bad signature never locks the key");
      assert.deepEqual([...new Set(refusalCodes)], ["auth-bad-signature"]);
      assert.equal(peer.rejectedSignaturesFor(realKey.publicKeyPem), 100);

      // The valid proof for that key is admitted on its first attempt.
      const client = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-busy", nodeId: realKey.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: peer.createConnector("real-busy"),
        contract: peer.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      client.start();
      assert.equal(client.getState(), "ready");
      assert.equal(peer.attemptsFor("real-busy"), 1);
      const realConn = peer.allConnections()[peer.allConnections().length - 1];
      assert.equal(realConn.decodedServerRecords.some((r) => r.t === "err"), false);
      assert.equal(peer.rejectedSignaturesFor(realKey.publicKeyPem), 100, "a valid proof does not move the counter");
      client.stop();
    } finally {
      cleanup(dirs);
      cleanup(otherDirs);
    }
  }

  // 8b-bis. handshake_busy (pending-socket cap): without retryAfterMs the client
  //         follows the normal 1 s, 2 s, 4 s backoff; retryAfterMs is respected
  //         when the record carries it.
  {
    const fx = makeClientFixture({
      makeConnector: (peer) => refuseFirstConnector(peer, "client-1", 3, { code: "handshake_busy", retryable: true })
    });
    try {
      fx.client.start();
      assert.equal(fx.client.getState(), "handshake-busy");
      assert.equal(fx.client.readLinkStatus()?.state, "handshake-busy");
      assert.equal(fx.client.readLinkStatus()?.reason, "handshake_busy");
      assert.equal(fx.peer.attemptsFor("client-1"), 1);
      fx.clock.advance(999);
      assert.equal(fx.peer.attemptsFor("client-1"), 1);
      fx.clock.advance(1);
      assert.equal(fx.peer.attemptsFor("client-1"), 2, "first retry after 1 s");
      assert.equal(fx.client.getState(), "handshake-busy");
      fx.clock.advance(1_999);
      assert.equal(fx.peer.attemptsFor("client-1"), 2);
      fx.clock.advance(1);
      assert.equal(fx.peer.attemptsFor("client-1"), 3, "second retry after 2 s");
      fx.clock.advance(3_999);
      assert.equal(fx.peer.attemptsFor("client-1"), 3);
      fx.clock.advance(1);
      assert.equal(fx.peer.attemptsFor("client-1"), 4, "third retry after 4 s");
      assert.equal(fx.client.getState(), "ready");
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }

    const fxAfter = makeClientFixture({
      makeConnector: (peer) => refuseFirstConnector(peer, "client-1", 1, { code: "handshake_busy", retryable: true, retryAfterMs: 7_500 })
    });
    try {
      fxAfter.client.start();
      assert.equal(fxAfter.client.getState(), "handshake-busy");
      fxAfter.clock.advance(7_499);
      assert.equal(fxAfter.peer.attemptsFor("client-1"), 1, "retryAfterMs outranks the 1 s backoff");
      fxAfter.clock.advance(1);
      assert.equal(fxAfter.peer.attemptsFor("client-1"), 2);
      assert.equal(fxAfter.client.getState(), "ready");
      fxAfter.client.stop();
    } finally {
      cleanup(fxAfter.dirs);
    }

    // Any other retryable pre-ready refusal: `disconnected`, then the normal backoff.
    const terminations = [];
    const fxRetry = makeClientFixture({
      makeConnector: (peer) => refuseFirstConnector(peer, "client-1", 1, { code: "x-site-restarting", retryable: true }),
      terminalConsumer: { onOpen() {}, onLinkTerminated(info) { terminations.push(info.cause); } }
    });
    try {
      fxRetry.client.start();
      assert.equal(fxRetry.client.getState(), "disconnected");
      assert.equal(fxRetry.client.readLinkStatus()?.state, "disconnected");
      assert.equal(fxRetry.client.readLinkStatus()?.reason, "x-site-restarting");
      assert.deepEqual(terminations, [], "a retryable refusal ends nothing");
      fxRetry.clock.advance(1_000);
      assert.equal(fxRetry.peer.attemptsFor("client-1"), 2);
      assert.equal(fxRetry.client.getState(), "ready");
      fxRetry.client.stop();
    } finally {
      cleanup(fxRetry.dirs);
    }

    // Any other non-retryable refusal stays `auth-refused`, with zero retries.
    const refused = [];
    const fxRefused = makeClientFixture({
      makeConnector: (peer) => refuseFirstConnector(peer, "client-1", 1, { code: "x-policy-denied", retryable: false }),
      terminalConsumer: { onOpen() {}, onLinkTerminated(info) { refused.push(info.cause); } }
    });
    try {
      fxRefused.client.start();
      assert.equal(fxRefused.client.getState(), "auth-refused");
      assert.equal(fxRefused.client.readLinkStatus()?.reason, "x-policy-denied");
      assert.deepEqual(refused, ["auth-refused"]);
      fxRefused.clock.advance(10 * 60_000);
      assert.equal(fxRefused.peer.attemptsFor("client-1"), 1);
    } finally {
      cleanup(fxRefused.dirs);
    }
  }

  // 8c. Outage loss/return notifications for 20s and 40s breaks
  for (const outageTargetMs of [20_000, 40_000]) {
    const dirs = makeIsolation();
    const clock = new FakeClock(1_700_000_000_000);
    try {
      const key = generateNodeKey({ configDir: dirs.configDir });
      const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
      peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-out", publicKeyPem: key.publicKeyPem });
      const baseConnector = peer.createConnector("outage");
      let downUntil = 0;
      const gatedConnector = {
        open(endpoint, handlers) {
          if (clock.now() < downUntil) {
            throw new Error("network-unreachable");
          }
          return baseConnector.open(endpoint, handlers);
        }
      };
      const events = [];
      const client = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-out", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: gatedConnector,
        contract: peer.contract,
        clock,
        random: () => 0.5,
        catalogue: new FakeCatalogueDouble({ clock }),
        onLinkEvent: (ev) => events.push(ev)
      });
      client.start();
      assert.equal(client.getState(), "ready");
      downUntil = clock.now() + outageTargetMs;
      peer.dropConnection(peer.allConnections()[0], "outage");
      clock.advance(outageTargetMs + 35_000);
      assert.equal(client.getState(), "ready");
      const lost = events.find((e) => e.kind === "link-lost");
      const returned = events.filter((e) => e.kind === "link-ready")[1];
      assert.ok(lost, `${outageTargetMs}ms: must emit link-lost`);
      assert.ok(returned && returned.outageMs >= outageTargetMs, `${outageTargetMs}ms: must report outageMs >= ${outageTargetMs}, got ${returned?.outageMs}`);
      client.stop();
    } finally {
      cleanup(dirs);
    }
  }

  // 8d. Mid-series 512-row cut: new generation restarts with cat.snapshot.part (catSeq=1) and abandons old staging
  {
    const rows512 = Array.from({ length: 512 }, (_, i) =>
      sampleRow(`n-${String(i).padStart(4, "0")}`, "inst-A")
    );
    const fx = makeClientFixture({ initialRows: rows512 });
    try {
      fx.client.start();
      const conn1 = fx.peer.allConnections()[0];
      // Grant only 2 records of credit so 512-row snapshot pauses mid-series
      fx.peer.sendCredit(conn1, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 2, sendLimitBytes: 131072 });
      fx.peer.sendWatchStart(conn1);
      assert.equal(conn1.receivedCatalogue.length, 2);
      assert.equal(conn1.receivedCatalogue[0].record.t, "cat.snapshot.part");
      assert.equal(conn1.receivedCatalogue[1].record.t, "cat.snapshot.part");

      // Cut link mid-series!
      fx.peer.dropConnection(conn1, "mid-series-cut");
      fx.clock.advance(2_000);
      assert.equal(fx.client.getState(), "ready");
      const conn2 = fx.peer.allConnections()[1];
      fx.peer.sendCredit(conn2, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 2, sendLimitBytes: 131072 });
      fx.peer.sendWatchStart(conn2);
      assert.equal(conn2.receivedCatalogue[0].record.t, "cat.snapshot.part", "new generation must restart with cat.snapshot.part");
      assert.equal(conn2.receivedCatalogue[0].record.catSeq, 1);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 8e. Corrupt revoked-instances.json suspends instance acts until restored
  {
    const fx = makeClientFixture();
    try {
      createRegisteredInstance(fx.dirs.root, "inst-A");
      fx.client.start();
      assert.equal(fx.client.bindInstance("inst-A").ok, true);
      assert.equal(fx.client.admitInstanceAct("inst-A").ok, true);

      // Corrupt local revocation file -> fail closed!
      mkdirSync(join(fx.dirs.root, "remote-control"), { recursive: true });
      writeFileSync(join(fx.dirs.root, "remote-control", "revoked-instances.json"), "{corrupt-json", { mode: 0o600 });
      const blocked = fx.client.admitInstanceAct("inst-A");
      assert.equal(blocked.ok, false);
      assert.equal(blocked.reason, "instance-registry-unavailable");

      // Restore valid file -> acts admitted again!
      writeFileSync(join(fx.dirs.root, "remote-control", "revoked-instances.json"), JSON.stringify({ version: 1, entries: {} }) + "\n", { mode: 0o600 });
      assert.equal(fx.client.admitInstanceAct("inst-A").ok, true);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 8f. Active-link kill switch via H2A_REMOTE_OFF closes link within <= 1s and writes local kill flag
  {
    const env = { H2A_REMOTE_CONTROL: "1", H2A_TEST_FAKES: "1" };
    const fx = makeClientFixture({ env });
    try {
      fx.client.start();
      assert.equal(fx.client.getState(), "ready");
      const conn = fx.peer.allConnections()[0];
      env.H2A_REMOTE_OFF = "1";
      fx.clock.advance(1_000);
      assert.equal(conn.closed, true, "active link must close within <= 1s of H2A_REMOTE_OFF");
      assert.equal(fx.client.getState(), "killed");
      assert.equal(readRemoteControlKillFlag(fx.dirs.root).kill, true);
      assert.equal(fx.clock.pendingTimerCount(), 0);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 8g. Initial credit arriving immediately on ch >= 2 before term.opened is accepted and usable
  {
    let capturedCtx = null;
    const fx = makeClientFixture({
      terminalConsumer: {
        onOpen(_open, ctx) {
          capturedCtx = ctx;
          // Intentionally omit `opened` so peer sends credit BEFORE consumer emits term.opened
          return { ok: true };
        }
      }
    });
    try {
      fx.client.start();
      const conn = fx.peer.allConnections()[0];
      fx.peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });
      fx.peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 2, sendLimitBytes: 512 });
      assert.deepEqual(capturedCtx.availableOutput(), { records: 2, bytes: 512 });
      assert.equal(
        capturedCtx.sendControl({
          t: "term.opened", sid: "n-a", generation: "g1", incarnation: "i1",
          status: "running", latestSeq: 0, holderKind: "none", size: { cols: 80, rows: 24 }
        }),
        true
      );
      assert.equal(
        capturedCtx.trySendOutput({
          t: "term.out", sid: "n-a", incarnation: "i1", firstSeq: 1, lastSeq: 1,
          dataB64: Buffer.from("early").toString("base64")
        }, 5),
        "sent"
      );
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }
});

// ============================================================================
// 8-bis. WET-2.2 handshake: clock drift, named refusals, lifecycle scalars
// ============================================================================

test("WET-2.2 clock drift: a client clock one hour ahead or behind completes the handshake and reports clockDriftMs", () => {
  for (const [label, skewMs] of [["ahead", 3_600_000], ["behind", -3_600_000]]) {
    const siteClock = new FakeClock(1_700_000_000_000);
    // The workstation reads a skewed wall clock; its timers run on the shared virtual time.
    const clientClock = {
      now: () => siteClock.now() + skewMs,
      setTimeout: (fn, ms) => siteClock.setTimeout(fn, ms),
      clearTimeout: (handle) => siteClock.clearTimeout(handle)
    };
    const fixedNonce = randomBytes(16).toString("base64url");
    const fx = makeClientFixture({ clock: siteClock, clientClock, nonceGenerator: () => fixedNonce });
    try {
      assert.equal(fx.client.start().ok, true);
      assert.equal(fx.client.getState(), "ready", `client clock one hour ${label} must reach ready`);
      const conn = fx.peer.allConnections()[0];
      assert.equal(conn.decodedServerRecords.some((r) => r.t === "err"), false);
      const auth = conn.decodedClientRecords.find((r) => r.t === "auth");
      assert.equal(auth.clientTime, siteClock.now() + skewMs, "clientTime is the local clock, signed as a diagnostic");
      const status = fx.client.readLinkStatus();
      assert.equal(status?.state, "ready");
      assert.equal(status?.clockDriftMs, -skewMs, "drift = ready.serverTime minus the local clock");

      // Freshness comes from the single-use nonce: replaying it still fails.
      const replayRecords = [];
      const replay = fx.peer.createConnector("replay").open(ENDPOINT, {
        onMessage(frame) {
          const dec = fx.peer.contract.decodeFrame(frame);
          if (dec.ok) replayRecords.push(dec.record);
        },
        onClose() {},
        onError() {}
      });
      replay.send(conn.observedClientFrames[0]);
      assert.deepEqual(replayRecords.map((r) => r.t), ["hello", "err"]);
      assert.equal(replayRecords[1].code, "challenge-replayed");
      assert.equal(fx.client.getState(), "ready", "the replay leaves the live link alone");
      assert.equal(fx.peer.liveLinkCount(), 1);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }
});

test("WET-2.2 named handshake refusals: a spent refresh window or hard deadline ends the record with zero retries", () => {
  const scenarios = [
    {
      label: "refresh window",
      enrolmentMeta: (now) => ({ refreshExpiresAt: now }),
      code: "enrolment-refresh-expired",
      state: "refresh-expired"
    },
    {
      label: "hard deadline",
      enrolmentMeta: (now) => ({ approvedAt: now - 90 * DAY_MS, hardExpiresAt: now }),
      code: "enrolment-hard-expired",
      state: "hard-expired"
    }
  ];
  for (const scenario of scenarios) {
    const clock = new FakeClock(1_700_000_000_000);
    const terminations = [];
    const fx = makeClientFixture({
      clock,
      enrolmentMeta: scenario.enrolmentMeta(clock.now()),
      terminalConsumer: { onOpen() {}, onLinkTerminated(info) { terminations.push(info.cause); } }
    });
    try {
      fx.client.start();
      const conn = fx.peer.allConnections()[0];
      // The refusal closes the pre-ready socket: hello, then err, never ready.
      assert.deepEqual(conn.decodedServerRecords.map((r) => r.t), ["hello", "err"], scenario.label);
      const err = conn.decodedServerRecords[1];
      assert.deepEqual({ code: err.code, retryable: err.retryable }, { code: scenario.code, retryable: false });
      assert.equal(conn.closed, true);
      assert.equal(fx.peer.liveLinkCount(), 0);
      assert.equal(fx.client.getState(), scenario.state);
      const status = fx.client.readLinkStatus();
      assert.equal(status?.state, scenario.state);
      assert.equal(status?.reason, scenario.code);
      assert.deepEqual(terminations, [scenario.state], "onLinkTerminated names the cause");
      assert.equal(fx.revokedCallbacks.length, 0, "an expiry is not a revocation");
      assert.equal(fx.peer.attemptsFor("client-1"), 1);
      fx.clock.advance(10 * 60_000);
      assert.equal(fx.peer.attemptsFor("client-1"), 1, `${scenario.label}: zero retries in ten minutes`);
      assert.equal(fx.client.getState(), scenario.state);
    } finally {
      cleanup(fx.dirs);
    }
  }

  // Witness: one millisecond before the refresh deadline the same record still attaches.
  const clock = new FakeClock(1_700_000_000_000);
  const fx = makeClientFixture({ clock, enrolmentMeta: { refreshExpiresAt: clock.now() + 1 } });
  try {
    fx.client.start();
    assert.equal(fx.client.getState(), "ready");
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }
});

test("WET-2.2 ready lifecycle scalars: the handshake refreshes the record and the status keeps the five values", () => {
  const clock = new FakeClock(1_700_000_000_000);
  const t0 = clock.now();
  const hardAt = t0 + 5 * DAY_MS;
  const fx = makeClientFixture({
    clock,
    enrolmentMeta: { approvedAt: t0 - 85 * DAY_MS, hardExpiresAt: hardAt, expiryWarningDays: 5, stepUpRequired: true }
  });
  try {
    fx.client.start();
    assert.equal(fx.client.getState(), "ready");
    const ready = fx.peer.allConnections()[0].decodedServerRecords.find((r) => r.t === "ready");
    // A successful handshake refreshes the lease, never past the hard deadline.
    assert.equal(ready.linkAuthExpiresAt, isoOf(t0 + DAY_MS));
    assert.equal(ready.refreshExpiresAt, isoOf(hardAt), "min(now + 14 d, hard deadline)");
    assert.equal(ready.hardExpiresAt, isoOf(hardAt));
    assert.equal(ready.expiryWarningDays, 5);
    assert.equal(ready.stepUpRequired, true);
    const record = fx.peer.enrolmentState("enr-1");
    assert.equal(record.lastRefreshedAt, t0);
    assert.equal(record.refreshExpiresAt, hardAt);
    assert.equal(record.linkAuthExpiresAt, t0 + DAY_MS);
    assert.equal(record.approvedAt, t0 - 85 * DAY_MS, "the handshake never moves approvedAt");

    const status = fx.client.readLinkStatus();
    assert.equal(status?.state, "ready");
    assert.equal(status?.linkAuthExpiresAt, ready.linkAuthExpiresAt);
    assert.equal(status?.refreshExpiresAt, ready.refreshExpiresAt);
    assert.equal(status?.hardExpiresAt, ready.hardExpiresAt);
    assert.equal(status?.stepUpRequired, true);
    assert.equal(status?.expiryWarningDays, 5);
    assert.equal(status?.clockDriftMs, 0);

    // Next link, record cleared on the site: the optional warning leaves the status.
    fx.peer.setEnrolmentLifecycle("enr-1", { expiryWarningDays: undefined, stepUpRequired: false });
    fx.peer.dropConnection(fx.peer.allConnections()[0], "network-drop");
    fx.clock.advance(1_000);
    assert.equal(fx.client.getState(), "ready");
    const t1 = fx.clock.now();
    const after = fx.client.readLinkStatus();
    assert.equal(after?.linkAuthExpiresAt, isoOf(t1 + DAY_MS));
    assert.equal(after?.refreshExpiresAt, isoOf(hardAt));
    assert.equal(after?.hardExpiresAt, isoOf(hardAt));
    assert.equal(after?.stepUpRequired, false);
    assert.equal("expiryWarningDays" in after, false, "an absent expiryWarningDays clears the stored value");
    fx.client.stop();
    const stopped = fx.client.readLinkStatus();
    assert.equal(stopped?.state, "stopped");
    assert.equal(stopped?.hardExpiresAt, isoOf(hardAt), "the deadlines outlive the link in the status file");
  } finally {
    cleanup(fx.dirs);
  }

  // Defaults of the simulated site: 24 h lease, 14 d refresh window, 90 d lifetime.
  const fxDefault = makeClientFixture({ clock: new FakeClock(1_700_000_000_000) });
  try {
    fxDefault.client.start();
    const now = fxDefault.clock.now();
    const status = fxDefault.client.readLinkStatus();
    assert.equal(status?.linkAuthExpiresAt, isoOf(now + DAY_MS));
    assert.equal(status?.refreshExpiresAt, isoOf(now + 14 * DAY_MS));
    assert.equal(status?.hardExpiresAt, isoOf(now + 90 * DAY_MS));
    assert.equal(status?.stepUpRequired, false);
    assert.equal("expiryWarningDays" in status, false);
    fxDefault.client.stop();
  } finally {
    cleanup(fxDefault.dirs);
  }
});

// ============================================================================
// 8-ter. WET-2.2 displacement probe and agent socket rules (suite 7 vectors)
// ============================================================================

const PROBE_ID_RE = /^[A-Za-z0-9_-]{22}$/;

function freshProbeId() {
  return randomBytes(16).toString("base64url");
}

test("WET-2.2 probe echo: pong returns the probeId of the ping in the same turn, in both phases", () => {
  // Ready phase.
  const fx = makeClientFixture();
  try {
    fx.client.start();
    assert.equal(fx.client.getState(), "ready");
    const conn = fx.peer.allConnections()[0];
    const probeId = freshProbeId();
    const before = conn.decodedClientRecords.length;
    fx.peer.sendPing(conn, { probeId });
    // Same turn: the answer is already there when sendPing returns.
    const answers = conn.decodedClientRecords.slice(before);
    assert.deepEqual(answers.map((r) => r.t), ["pong"]);
    assert.equal(answers[0].probeId, probeId);
    assert.equal(answers[0].ch, 0);
    assert.equal(isTrunkRecord(answers[0]), true);
    // A routine ping still gets a pong without probeId.
    const mid = conn.decodedClientRecords.length;
    fx.peer.sendPing(conn);
    const routine = conn.decodedClientRecords.slice(mid);
    assert.deepEqual(routine.map((r) => r.t), ["pong"]);
    assert.equal("probeId" in routine[0], false);
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }

  // Syncing phase, before state.active.
  const fxSync = makeClientFixture();
  try {
    fxSync.peer.setManualAuthoritySync(true);
    fxSync.client.start();
    assert.equal(fxSync.client.getState(), "syncing");
    const conn = fxSync.peer.allConnections()[0];
    const probeId = freshProbeId();
    const before = conn.decodedClientRecords.length;
    fxSync.peer.sendPing(conn, { probeId });
    const answers = conn.decodedClientRecords.slice(before);
    assert.deepEqual(answers.map((r) => r.t), ["pong"]);
    assert.equal(answers[0].probeId, probeId);
    assert.equal(fxSync.client.getState(), "syncing");
    fxSync.client.stop();
  } finally {
    cleanup(fxSync.dirs);
  }
});

test("WET-2.2 socket rule: a lost socket is aborted before the redial and nothing is sent on it afterwards", () => {
  const opsOf = (peer, conn) => peer.connectorJournal("client-1").filter((e) => e.connId === conn.id).map((e) => e.op);

  // Paths that redial: the socket is aborted, never drained.
  const cuts = [
    ["pong timeout", (fx) => { fx.peer.setAutoPong(false); fx.client.start(); }, (fx) => fx.clock.advance(45_000)],
    ["protocol error", (fx) => fx.client.start(), (fx, conn) => fx.peer.sendTextFrame(conn, "not-a-binary-frame")],
    ["transport error", (fx) => fx.client.start(), (fx, conn) => fx.peer.deliverErrorAndClose(conn, "socket-reset")],
    ["site-side close", (fx) => fx.client.start(), (fx, conn) => fx.peer.dropConnection(conn, "network-drop")]
  ];
  for (const [label, begin, cut] of cuts) {
    const fx = makeClientFixture();
    try {
      begin(fx);
      assert.equal(fx.client.getState(), "ready", label);
      const first = fx.peer.allConnections()[0];
      cut(fx, first);
      assert.equal(fx.client.getState(), "disconnected", label);
      fx.clock.advance(1_000);
      assert.equal(fx.peer.allConnections().length, 2, `${label}: the client redials`);
      const second = fx.peer.allConnections()[1];
      const journal = fx.peer.connectorJournal("client-1");
      const abortAt = journal.findIndex((e) => e.op === "abort" && e.connId === first.id);
      const reopenAt = journal.findIndex((e) => e.op === "open" && e.connId === second.id);
      assert.notEqual(abortAt, -1, `${label}: connection 1 is aborted`);
      assert.ok(abortAt < reopenAt, `${label}: abort of connection 1 precedes open of connection 2`);
      assert.equal(
        journal.slice(abortAt + 1).some((e) => e.connId === first.id && e.op === "send"),
        false,
        `${label}: no frame on connection 1 after abort`
      );
      assert.equal(opsOf(fx.peer, first).includes("close"), false, `${label}: a redialling path never drains`);

      // A local stop is orderly: bye, then close, never abort.
      assert.equal(fx.client.getState(), "ready");
      fx.client.stop();
      const tail = opsOf(fx.peer, second);
      assert.deepEqual(tail.slice(-2), ["send", "close"], `${label}: bye then orderly close`);
      assert.equal(tail.includes("abort"), false);
      const lastFrame = second.decodedClientRecords[second.decodedClientRecords.length - 1];
      assert.equal(lastFrame.t, "bye");
    } finally {
      cleanup(fx.dirs);
    }
  }

  // Terminal causes never redial: orderly close, no abort.
  const ends = [
    ["revoked", (fx, conn) => fx.peer.sendRevoked(conn, "revoked"), "revoked"],
    ["kill", (fx, conn) => fx.peer.sendKill(conn), "killed"],
    ["bye", (fx, conn) => fx.peer.sendBye(conn), "stopped"]
  ];
  for (const [label, end, state] of ends) {
    const fx = makeClientFixture();
    try {
      fx.client.start();
      const conn = fx.peer.allConnections()[0];
      end(fx, conn);
      assert.equal(fx.client.getState(), state, label);
      const ops = opsOf(fx.peer, conn);
      assert.equal(ops[ops.length - 1], "close", `${label}: orderly close`);
      assert.equal(ops.includes("abort"), false, `${label}: no abort on a terminal cause`);
      fx.clock.advance(10 * 60_000);
      assert.equal(fx.peer.attemptsFor("client-1"), 1, `${label}: no redial`);
    } finally {
      cleanup(fx.dirs);
    }
  }
});

test("WET-2.2 socket rule: a replaced socket is mute — nothing delivered on it is answered or acted on", () => {
  const fx = makeClientFixture();
  try {
    fx.client.start();
    const stale = fx.peer.allConnections()[0];
    fx.peer.dropConnection(stale, "network-drop");
    fx.clock.advance(1_000);
    assert.equal(fx.client.getState(), "ready");
    const current = fx.peer.allConnections()[1];
    const statusBefore = JSON.stringify(fx.client.readLinkStatus());
    const sendsBefore = fx.peer.connectorJournal("client-1").filter((e) => e.op === "send").length;
    const auditsBefore = fx.audits.length;
    const lateRecords = [
      { t: "ping", ch: 0, at: fx.clock.now(), probeId: freshProbeId() },
      { t: "superseded", ch: 0, reason: "newer-link" },
      { t: "revoked", ch: 0, reason: "proven-custody" },
      { t: "kill", ch: 0, reason: "site-kill" },
      { t: "enrol.lifecycle", ch: 0, kind: "hard-expired", hardExpiresAt: isoOf(fx.clock.now()) }
    ];
    for (const record of lateRecords) {
      assert.equal(isTrunkRecord({ v: 1, s: 1, ...record }), true, `${record.t} is a valid record`);
      // Delivered through the old socket's own handlers.
      fx.peer.deliverOnReplacedConnection(stale, record);
      assert.equal(
        fx.peer.connectorJournal("client-1").filter((e) => e.op === "send").length,
        sendsBefore,
        `${record.t}: no pong, no frame at all`
      );
      assert.equal(fx.client.getState(), "ready", `${record.t}: the new link stays ready`);
      assert.equal(current.closed, false);
    }
    assert.equal(existsSync(join(fx.dirs.root, "remote-control", "kill")), false, "no kill file");
    assert.equal(readRemoteControlKillFlag(fx.dirs.root).kill, false);
    assert.equal(JSON.stringify(fx.client.readLinkStatus()), statusBefore, "the status does not move");
    assert.equal(fx.audits.length, auditsBefore);
    assert.equal(fx.revokedCallbacks.length, 0);
    assert.equal(fx.peer.attemptsFor("client-1"), 2);
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }
});

test("WET-2.2 proven custody: two live holders of one key are both revoked, with no ready and zero retries", () => {
  const dirs1 = makeIsolation();
  const dirs2 = makeIsolation();
  const clock = new FakeClock(1_700_000_000_000);
  try {
    const key = generateNodeKey({ configDir: dirs1.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-dup", publicKeyPem: key.publicKeyPem });
    const holder = (root, tag) => {
      const terminations = [];
      const client = new TrunkClient({
        root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-dup", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs1.configDir }, // the same key, held twice
        connector: peer.createConnector(tag),
        contract: peer.contract,
        clock,
        random: () => 0.5,
        catalogue: new FakeCatalogueDouble({ clock }),
        terminalConsumer: { onOpen() {}, onLinkTerminated(info) { terminations.push(info.cause); } }
      });
      return { client, terminations };
    };
    const first = holder(dirs1.root, "holder-1");
    const second = holder(dirs2.root, "holder-2");

    first.client.start();
    assert.equal(first.client.getState(), "ready");
    second.client.start();

    const [conn1, conn2] = peer.allConnections();
    // The site probed the registered link, which answered with the exact probeId.
    const probe = conn1.decodedServerRecords.find((r) => r.t === "ping" && r.probeId !== undefined);
    assert.ok(probe, "the registered link is probed before any replacement");
    assert.match(probe.probeId, PROBE_ID_RE);
    assert.ok(conn1.decodedClientRecords.some((r) => r.t === "pong" && r.probeId === probe.probeId), "the first holder echoes the probe");

    for (const conn of [conn1, conn2]) {
      const last = conn.decodedServerRecords[conn.decodedServerRecords.length - 1];
      assert.deepEqual({ t: last.t, reason: last.reason }, { t: "revoked", reason: "proven-custody" });
      assert.equal(conn.closed, true);
      assert.equal(conn.decodedServerRecords.some((r) => r.t === "superseded"), false);
    }
    assert.equal(conn2.decodedServerRecords.some((r) => r.t === "ready"), false, "the newcomer never gets ready");
    assert.equal(conn1.decodedServerRecords.filter((r) => r.t === "ready").length, 1, "no second ready for the first holder");

    assert.equal(first.client.getState(), "revoked");
    assert.equal(second.client.getState(), "revoked");
    assert.equal(first.client.readLinkStatus()?.reason, "proven-custody");
    assert.equal(second.client.readLinkStatus()?.reason, "proven-custody");
    assert.deepEqual(first.terminations, ["revoked"]);
    assert.deepEqual(second.terminations, ["revoked"]);
    assert.equal(peer.enrolmentState("enr-dup").revoked, true);
    assert.equal(peer.isKeyBanned(key.publicKeyPem), true);
    assert.equal(peer.liveLinkCount(), 0);

    clock.advance(10 * 60_000);
    assert.equal(peer.attemptsFor("holder-1"), 1, "the first holder never redials");
    assert.equal(peer.attemptsFor("holder-2"), 1, "the second holder never redials");
  } finally {
    cleanup(dirs1);
    cleanup(dirs2);
  }
});

test("WET-2.2 silent cut: an unanswered probe supersedes the dead socket and readies the new one, five times in a row", () => {
  const fx = makeClientFixture();
  try {
    fx.peer.setHalfOpenOnClientClose(true);
    fx.peer.setAutoPong(false);
    fx.client.start();
    assert.equal(fx.client.getState(), "ready");
    for (let round = 1; round <= 5; round++) {
      const dead = fx.peer.allConnections()[fx.peer.allConnections().length - 1];
      // 45 s without a pong: the client abandons the socket. The site saw
      // neither FIN nor RST and still holds the link as live.
      fx.clock.advance(45_000);
      assert.equal(fx.client.getState(), "disconnected", `round ${round}`);
      assert.equal(dead.closed, false, `round ${round}: half-open on the site side`);
      fx.clock.advance(1_000);
      const fresh = fx.peer.allConnections()[fx.peer.allConnections().length - 1];
      assert.notEqual(fresh.id, dead.id, `round ${round}: the client redials`);
      // The probe goes to the dead socket; nobody answers it.
      const probe = dead.decodedServerRecords[dead.decodedServerRecords.length - 1];
      assert.equal(probe.t, "ping", `round ${round}: the old link is probed`);
      assert.match(probe.probeId, PROBE_ID_RE);
      const hasReady = () => fresh.decodedServerRecords.some((r) => r.t === "ready");
      assert.equal(hasReady(), false, `round ${round}: no ready during the probe`);
      fx.clock.advance(1_999);
      assert.equal(hasReady(), false, `round ${round}: still waiting at 1.999 s`);
      assert.equal(dead.closed, false);
      fx.clock.advance(1);
      assert.equal(dead.decodedServerRecords[dead.decodedServerRecords.length - 1].t, "superseded", `round ${round}`);
      assert.equal(dead.closed, true);
      assert.equal(hasReady(), true, `round ${round}: ready after 2 s`);
      assert.equal(fx.client.getState(), "ready", `round ${round}`);
      assert.equal(fx.client.getLinkGeneration(), round + 1);
    }
    // No revocation anywhere: the abandoned sockets never answered.
    for (const conn of fx.peer.allConnections()) {
      assert.equal(conn.decodedServerRecords.some((r) => r.t === "revoked"), false);
    }
    assert.equal(fx.peer.enrolmentState("enr-1").revoked, false);
    assert.equal(fx.peer.isKeyBanned(fx.key.publicKeyPem), false);
    assert.equal(fx.revokedCallbacks.length, 0);
    assert.equal(fx.client.readLinkStatus()?.state, "ready");
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }
});

test("WET-2.2 buffered frames: late bytes of the old link prove nothing after a 20 s cut", () => {
  let networkUp = true;
  const fx = makeClientFixture({
    makeConnector: (peer) => {
      const base = peer.createConnector("client-1");
      return {
        open(endpoint, handlers) {
          if (!networkUp) throw new Error("network-unreachable");
          return base.open(endpoint, handlers);
        }
      };
    }
  });
  try {
    fx.peer.setHalfOpenOnClientClose(true);
    fx.client.start();
    assert.equal(fx.client.getState(), "ready");
    const old = fx.peer.allConnections()[0];
    // The network drops for 20 s: the client sees its socket fail, the site sees nothing.
    networkUp = false;
    old.handlers.onClose("network-drop");
    assert.equal(fx.client.getState(), "disconnected");
    assert.equal(old.closed, false);
    fx.clock.advance(20_000); // redials at +1, +3, +7 and +15 s all fail
    networkUp = true;
    assert.equal(fx.peer.allConnections().length, 1);
    fx.clock.advance(11_000); // next redial at +31 s
    assert.equal(fx.peer.allConnections().length, 2);
    const fresh = fx.peer.allConnections()[1];
    const probe = old.decodedServerRecords[old.decodedServerRecords.length - 1];
    assert.equal(probe.t, "ping");
    assert.match(probe.probeId, PROBE_ID_RE);

    // Bytes the old socket had in flight reach the site now, with advancing s.
    const seqBefore = old.expectedClientSeq;
    fx.peer.injectClientRecord(old, { t: "x-liveness", ch: 0 });
    fx.peer.injectClientRecord(old, { t: "pong", ch: 0, at: fx.clock.now() - 25_000 });
    fx.peer.injectClientRecord(old, { t: "ping", ch: 0, at: fx.clock.now() - 21_000 });
    assert.equal(old.expectedClientSeq, seqBefore + 3, "the late frames are accepted in sequence");
    assert.equal(old.closed, false);
    assert.equal(fresh.decodedServerRecords.some((r) => r.t === "ready" || r.t === "revoked"), false, "no decision before the 2 s");

    fx.clock.advance(2_000);
    assert.equal(old.decodedServerRecords[old.decodedServerRecords.length - 1].t, "superseded");
    assert.equal(fresh.decodedServerRecords.some((r) => r.t === "ready"), true);
    assert.equal(fx.client.getState(), "ready");
    for (const conn of [old, fresh]) {
      assert.equal(conn.decodedServerRecords.some((r) => r.t === "revoked"), false);
    }
    assert.equal(fx.peer.enrolmentState("enr-1").revoked, false);
    assert.equal(fx.revokedCallbacks.length, 0);
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }
});

test("WET-2.2 routine pong: a pong without the probeId, or with another one, is no proof", () => {
  const openProbe = (fx) => {
    fx.peer.setHalfOpenOnClientClose(true);
    fx.client.start();
    assert.equal(fx.client.getState(), "ready");
    const old = fx.peer.allConnections()[0];
    old.handlers.onClose("network-drop"); // the client abandons its socket; the site keeps it
    fx.clock.advance(1_000);
    const fresh = fx.peer.allConnections()[1];
    const probe = old.decodedServerRecords[old.decodedServerRecords.length - 1];
    assert.equal(probe.t, "ping");
    assert.match(probe.probeId, PROBE_ID_RE);
    return { old, fresh, probe };
  };

  for (const variant of ["no probeId", "another probeId"]) {
    const fx = makeClientFixture();
    try {
      const { old, fresh, probe } = openProbe(fx);
      let otherId = freshProbeId();
      while (otherId === probe.probeId) otherId = freshProbeId();
      fx.peer.injectClientRecord(old, {
        t: "pong", ch: 0, at: probe.at,
        ...(variant === "another probeId" ? { probeId: otherId } : {})
      });
      assert.equal(fresh.decodedServerRecords.some((r) => r.t === "ready" || r.t === "revoked"), false, variant);
      fx.clock.advance(2_000);
      assert.equal(old.decodedServerRecords[old.decodedServerRecords.length - 1].t, "superseded", variant);
      assert.equal(fresh.decodedServerRecords.some((r) => r.t === "ready"), true, variant);
      assert.equal(fx.client.getState(), "ready", variant);
      assert.equal(fx.peer.enrolmentState("enr-1").revoked, false, variant);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // Control of the detector itself: the exact probeId, injected the same way, is a proof.
  const fx = makeClientFixture();
  try {
    const { old, fresh, probe } = openProbe(fx);
    fx.peer.injectClientRecord(old, { t: "pong", ch: 0, at: probe.at, probeId: probe.probeId });
    for (const conn of [old, fresh]) {
      const last = conn.decodedServerRecords[conn.decodedServerRecords.length - 1];
      assert.deepEqual({ t: last.t, reason: last.reason }, { t: "revoked", reason: "proven-custody" });
    }
    assert.equal(fresh.decodedServerRecords.some((r) => r.t === "ready"), false);
    assert.equal(fx.client.getState(), "revoked");
    assert.equal(fx.peer.enrolmentState("enr-1").revoked, true);
  } finally {
    cleanup(fx.dirs);
  }
});

// ============================================================================
// 8-quater. WET-2.2 link ends and enrolment lifecycle
// ============================================================================
const KEY_COMPROMISE_ALERT = "key-compromise";
const SUPERSEDED_GUIDANCE = "revoke-every-site-on-this-key-then-rotate-key";
const OPEN_CREDIT = Object.freeze({ receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });

// A terminal consumer that records what the trunk client tells it. With
// grantControl it answers each term.ctl acquire with the next epoch, as the
// input stage does for a free session.
function recordingTerminalConsumer({ grantControl = false } = {}) {
  const seen = { records: [], closed: [], lost: [], terminated: [], order: [] };
  const contexts = new Map();
  let epoch = 0;
  const consumer = {
    onOpen(open, ctx) {
      contexts.set(open.ch, ctx);
      return { ok: true };
    },
    onRecord(ch, record) {
      seen.records.push({ ...record, ch });
      if (grantControl && record.t === "term.ctl" && record.action === "acquire") {
        epoch += 1;
        contexts.get(ch).sendControl({
          t: "term.ctl.state",
          sid: record.sid,
          state: "granted",
          epoch,
          generation: record.generation,
          incarnation: record.incarnation
        });
      }
    },
    onClose(ch, reason) {
      seen.closed.push({ ch, reason });
      seen.order.push("close");
    },
    onLinkLost(info) {
      seen.lost.push(info.reason);
    },
    onLinkTerminated(info) {
      seen.terminated.push(info.cause);
      seen.order.push("terminated");
    }
  };
  return { consumer, seen };
}

function openObservedTerminal(peer, conn, ch = 2) {
  peer.sendTermOpen(conn, { ch, sid: "n-a" });
  peer.sendCredit(conn, ch, OPEN_CREDIT);
}

function termOut(seq) {
  return { t: "term.out", sid: "n-a", incarnation: "i1", firstSeq: seq, lastSeq: seq, dataB64: Buffer.from("ok").toString("base64") };
}

// A second record on the same site: its own key, root and link, with an open
// terminal channel. The link end of another record must leave it alone.
function startBystander(fx) {
  const dirs = makeIsolation();
  const key = generateNodeKey({ configDir: dirs.configDir });
  fx.peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-bystander", publicKeyPem: key.publicKeyPem });
  const term = recordingTerminalConsumer();
  const client = new TrunkClient({
    root: dirs.root,
    env: TEST_ENV,
    enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-bystander", nodeId: key.nodeId },
    nodeKeyOptions: { configDir: dirs.configDir },
    connector: fx.peer.createConnector("bystander"),
    contract: fx.peer.contract,
    clock: fx.clock,
    catalogue: new FakeCatalogueDouble({ clock: fx.clock, initialRows: [sampleRow("n-a", "inst-A")] }),
    terminalConsumer: term.consumer
  });
  assert.equal(client.start().ok, true);
  const conn = fx.peer.allConnections().filter((c) => c.clientTag === "bystander").at(-1);
  openObservedTerminal(fx.peer, conn);
  let outSeq = 0;
  return {
    client,
    conn,
    assertContinues(label) {
      assert.equal(client.getState(), "ready", label + ": the second record stays ready");
      assert.equal(conn.closed, false, label + ": its socket stays open");
      assert.deepEqual(term.seen.closed, [], label + ": its terminal channel stays open");
      assert.deepEqual(term.seen.terminated, [], label);
      assert.deepEqual(term.seen.lost, [], label);
      outSeq += 1;
      assert.equal(client.trySendOutput(2, termOut(outSeq), 2), "sent", label + ": its terminal output still leaves");
      assert.equal(fx.peer.attemptsFor("bystander"), 1, label + ": no redial of the second record");
      assert.equal(fx.peer.enrolmentState("enr-bystander").revoked, false, label);
    },
    close() {
      client.stop();
      cleanup(dirs);
    }
  };
}

test("WET-2.2 superseded alert: superseded on the current socket stops the record and raises the key-compromise alert", () => {
  const fx = makeClientFixture();
  let bystander = null;
  try {
    fx.client.start();
    const conn = fx.peer.allConnections()[0];
    bystander = startBystander(fx);
    const sentBefore = conn.decodedClientRecords.length;

    fx.peer.sendRecord(conn, { t: "superseded", ch: 0 });

    assert.equal(fx.client.getState(), "superseded");
    const status = fx.client.readLinkStatus();
    assert.equal(status.state, "superseded");
    assert.equal(status.alert, KEY_COMPROMISE_ALERT);
    assert.equal(status.guidance, SUPERSEDED_GUIDANCE);
    assert.equal(status.revokeReason, undefined);
    const audit = fx.audits.filter((a) => a.kind === "link-superseded");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].alert, KEY_COMPROMISE_ALERT, "the audit event carries the alert");
    assert.equal(audit[0].guidance, SUPERSEDED_GUIDANCE);

    // Zero retries.
    fx.clock.advance(10 * 60_000);
    assert.equal(fx.peer.attemptsFor("client-1"), 1);
    assert.equal(fx.client.getState(), "superseded");

    // No revocation leaves this record and none is acted on locally.
    assert.equal(conn.decodedClientRecords.length, sentBefore, "nothing is sent after superseded");
    assert.deepEqual(fx.callbackOrder, []);
    assert.equal(fx.peer.enrolmentState("enr-1").revoked, false);
    assert.equal(loadNodeKey({ configDir: fx.dirs.configDir }).state, "present");

    bystander.assertContinues("after superseded");
  } finally {
    bystander?.close();
    cleanup(fx.dirs);
  }
});

test("WET-2.2 ordinary revocation: revoked { reason: \"revoked\" } stops the record with its reason and raises no alert", () => {
  const fx = makeClientFixture();
  let bystander = null;
  try {
    fx.client.start();
    const conn = fx.peer.allConnections()[0];
    bystander = startBystander(fx);

    fx.peer.sendRevoked(conn, "revoked");

    assert.equal(fx.client.getState(), "revoked");
    const status = fx.client.readLinkStatus();
    assert.equal(status.state, "revoked");
    assert.equal(status.reason, "revoked");
    assert.equal(status.revokeReason, "revoked", "the reason is kept in the status");
    assert.equal(status.alert, undefined, "no alert");
    assert.equal(status.guidance, undefined);
    assert.deepEqual(fx.callbackOrder, ["enrolment-revoked"], "no mark on the key");
    assert.deepEqual(fx.revokedReasons, ["revoked"], "onEnrolmentRevoked receives the reason");
    assert.equal(fx.revokedCallbacks[0].enrolmentRef, fx.enrolment.enrolmentRef);
    const audit = fx.audits.filter((a) => a.kind === "link-revoked");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].reason, "revoked");
    assert.equal(audit[0].alert, undefined);
    assert.equal(loadNodeKey({ configDir: fx.dirs.configDir }).state, "present");

    fx.clock.advance(10 * 60_000);
    assert.equal(fx.peer.attemptsFor("client-1"), 1);
    bystander.assertContinues("after an ordinary revocation");
  } finally {
    bystander?.close();
    cleanup(fx.dirs);
  }
});

function assertProvenRevocation(fx, label) {
  assert.equal(fx.client.getState(), "revoked", label);
  const status = fx.client.readLinkStatus();
  assert.equal(status.state, "revoked", label);
  assert.equal(status.revokeReason, "proven-custody", label);
  assert.equal(status.alert, KEY_COMPROMISE_ALERT, label);
  assert.deepEqual(
    fx.callbackOrder,
    ["key-compromised", "enrolment-revoked"],
    label + ": onKeyCompromised once, before onEnrolmentRevoked"
  );
  assert.deepEqual(fx.revokedReasons, ["proven-custody"], label);
  assert.equal(fx.keyCompromisedCallbacks[0].enrolmentRef, fx.enrolment.enrolmentRef, label);
  const audit = fx.audits.filter((a) => a.kind === "link-revoked");
  assert.equal(audit.length, 1, label);
  assert.equal(audit[0].reason, "proven-custody", label);
  assert.equal(audit[0].alert, KEY_COMPROMISE_ALERT, label);
  const attempts = fx.peer.attemptsFor("client-1");
  fx.clock.advance(10 * 60_000);
  assert.equal(fx.peer.attemptsFor("client-1"), attempts, label + ": zero retries");
}

test("WET-2.2 proven revocation: revoked { reason: \"proven-custody\" } raises the alert and calls onKeyCompromised once, before onEnrolmentRevoked", () => {
  // On the live link.
  {
    const fx = makeClientFixture();
    try {
      fx.client.start();
      fx.peer.sendRevoked(fx.peer.allConnections()[0], "proven-custody");
      assertProvenRevocation(fx, "live link");
    } finally {
      cleanup(fx.dirs);
    }
  }

  // Before ready: the newcomer of a proven custody is revoked without ready.
  {
    const fx = makeClientFixture();
    const dirs2 = makeIsolation();
    try {
      fx.client.start();
      const order2 = [];
      const reasons2 = [];
      const c2 = new TrunkClient({
        root: dirs2.root,
        env: TEST_ENV,
        enrolment: fx.enrolment,
        nodeKeyOptions: { configDir: fx.dirs.configDir }, // same key, second process
        connector: fx.peer.createConnector("client-2"),
        contract: fx.peer.contract,
        clock: fx.clock,
        catalogue: new FakeCatalogueDouble({ clock: fx.clock }),
        onKeyCompromised: () => order2.push("key-compromised"),
        onEnrolmentRevoked: (_enrolment, reason) => {
          order2.push("enrolment-revoked");
          reasons2.push(reason);
        }
      });
      c2.start();
      assertProvenRevocation(fx, "registered link");
      assert.equal(c2.getState(), "revoked");
      assert.deepEqual(order2, ["key-compromised", "enrolment-revoked"], "newcomer, revoked before ready");
      assert.deepEqual(reasons2, ["proven-custody"]);
      assert.equal(c2.readLinkStatus().alert, KEY_COMPROMISE_ALERT);
      assert.equal(c2.readLinkStatus().revokeReason, "proven-custody");
      assert.equal(fx.peer.attemptsFor("client-2"), 1);
    } finally {
      cleanup(dirs2);
      cleanup(fx.dirs);
    }
  }

  // Before ready: a handshake on a record the site already revoked for proven
  // custody. The provisional refusal carries the reason.
  {
    const fx = makeClientFixture({
      makeConnector: (peer) =>
        refuseFirstConnector(peer, "client-1", 1, { code: "enrolment-revoked", retryable: false, reason: "proven-custody" })
    });
    try {
      fx.client.start();
      assertProvenRevocation(fx, "refused handshake");
    } finally {
      cleanup(fx.dirs);
    }
  }
});

test("WET-2.2 expiry warning: enrol.lifecycle expiry-warning keeps the link and its terminal channel, and reaches the status and the audit", () => {
  const term = recordingTerminalConsumer();
  const fx = makeClientFixture({ terminalConsumer: term.consumer });
  try {
    fx.client.start();
    const conn = fx.peer.allConnections()[0];
    openObservedTerminal(fx.peer, conn);
    const hardExpiresAt = isoOf(fx.clock.now() + 7 * DAY_MS);

    fx.peer.sendEnrolLifecycle(conn, { kind: "expiry-warning", hardExpiresAt, daysRemaining: 7 });

    assert.equal(conn.closed, false, "the link is not closed");
    assert.equal(fx.client.getState(), "ready");
    let status = fx.client.readLinkStatus();
    assert.equal(status.state, "ready");
    assert.equal(status.expiryWarningDays, 7);
    assert.equal(status.hardExpiresAt, hardExpiresAt);
    const warnings = fx.audits.filter((a) => a.kind === "enrolment-expiry-warning");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].daysRemaining, 7);
    assert.equal(warnings[0].hardExpiresAt, hardExpiresAt);
    assert.equal(fx.audits.some((a) => a.kind === "protocol-error"), false);
    assert.deepEqual(term.seen.closed, []);
    assert.deepEqual(term.seen.lost, []);
    assert.deepEqual(term.seen.terminated, []);
    assert.equal(fx.client.trySendOutput(2, termOut(1), 2), "sent", "the open terminal channel goes on");

    // The next notice replaces the count.
    fx.peer.sendEnrolLifecycle(conn, { kind: "expiry-warning", daysRemaining: 1 });
    status = fx.client.readLinkStatus();
    assert.equal(status.expiryWarningDays, 1);
    assert.equal(status.hardExpiresAt, hardExpiresAt);
    assert.equal(fx.audits.filter((a) => a.kind === "enrolment-expiry-warning").length, 2);
    assert.equal(fx.client.getState(), "ready");
    assert.equal(fx.peer.attemptsFor("client-1"), 1);
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }
});

test("WET-2.2 step-up: step-up-required then step-up-cleared only move the status — link, observation and a held lease go on", () => {
  const term = recordingTerminalConsumer({ grantControl: true });
  const fx = makeClientFixture({ terminalConsumer: term.consumer });
  try {
    fx.client.start();
    const conn = fx.peer.allConnections()[0];
    fx.peer.sendCredit(conn, 1, OPEN_CREDIT);
    fx.peer.sendWatchStart(conn);
    openObservedTerminal(fx.peer, conn);
    const ctl = { t: "term.ctl", ch: 2, sid: "n-a", generation: "g1", incarnation: "i1" };
    const grantedEpochs = () =>
      conn.decodedClientRecords.filter((r) => r.t === "term.ctl.state" && r.state === "granted").map((r) => r.epoch);

    // A lease is held before the signal.
    fx.peer.sendRecord(conn, { ...ctl, action: "acquire" });
    assert.deepEqual(grantedEpochs(), [1]);
    assert.equal(fx.client.readLinkStatus().stepUpRequired, false);

    fx.peer.sendEnrolLifecycle(conn, { kind: "step-up-required" });

    assert.equal(fx.client.readLinkStatus().stepUpRequired, true);
    assert.equal(fx.client.getState(), "ready");
    assert.equal(conn.closed, false);

    // The held lease goes on: input still reaches the consumer.
    fx.peer.sendRecord(conn, {
      t: "term.in", ch: 2, sid: "n-a", generation: "g1", incarnation: "i1",
      epoch: 1, inSeq: 1, ackThrough: 0, origin: "user", dataB64: Buffer.from("x").toString("base64")
    });
    assert.equal(term.seen.records.at(-1).t, "term.in");
    // Observation goes on: terminal output and catalogue.
    assert.equal(fx.client.trySendOutput(2, termOut(1), 2), "sent");
    const catalogueBefore = conn.receivedCatalogue.length;
    fx.catalogue.emitRow(sampleRow("n-c", "inst-B"));
    assert.ok(conn.receivedCatalogue.length > catalogueBefore, "the catalogue still flows");
    // A control request received in that state is handled as usual: the agent
    // does not refuse it (only the site emits refused-step-up-required).
    fx.peer.sendRecord(conn, { ...ctl, action: "acquire" });
    assert.deepEqual(grantedEpochs(), [1, 2]);
    assert.equal(
      conn.decodedClientRecords.some((r) => r.t === "term.ctl.state" && r.state === "refused-step-up-required"),
      false
    );
    assert.equal(conn.decodedClientRecords.some((r) => r.t === "err"), false);

    fx.peer.sendEnrolLifecycle(conn, { kind: "step-up-cleared" });

    assert.equal(fx.client.readLinkStatus().stepUpRequired, false);
    assert.equal(fx.client.getState(), "ready");
    assert.equal(conn.closed, false);
    assert.deepEqual(term.seen.closed, []);
    assert.deepEqual(term.seen.lost, []);
    assert.deepEqual(term.seen.terminated, []);
    assert.equal(fx.peer.attemptsFor("client-1"), 1);
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }
});

test("WET-2.2 hard deadline online: enrol.lifecycle hard-expired hands every lease back and stops the record with zero retries", () => {
  const term = recordingTerminalConsumer();
  const fx = makeClientFixture({ terminalConsumer: term.consumer });
  let bystander = null;
  try {
    fx.client.start();
    const conn = fx.peer.allConnections()[0];
    openObservedTerminal(fx.peer, conn);
    bystander = startBystander(fx);
    const hardExpiresAt = isoOf(fx.clock.now());

    fx.peer.sendEnrolLifecycle(conn, { kind: "hard-expired", hardExpiresAt });

    assert.equal(fx.client.getState(), "hard-expired");
    // The terminal stage hands back every lease of this record on that cause
    // (remote-agent-lh09 checks the real one): told once, after the channel close.
    assert.deepEqual(term.seen.terminated, ["hard-expired"]);
    assert.deepEqual(term.seen.closed, [{ ch: 2, reason: "link" }]);
    assert.deepEqual(term.seen.order, ["close", "terminated"]);
    assert.deepEqual(term.seen.lost, [], "no grace: this is an end, not a loss");
    const status = fx.client.readLinkStatus();
    assert.equal(status.state, "hard-expired");
    assert.equal(status.hardExpiresAt, hardExpiresAt);
    assert.equal(status.alert, undefined);
    assert.equal(fx.audits.filter((a) => a.kind === "link-hard-expired").length, 1);
    assert.deepEqual(fx.callbackOrder, [], "an expiry is not a revocation");

    fx.clock.advance(10 * 60_000);
    assert.equal(fx.peer.attemptsFor("client-1"), 1, "zero retries");
    assert.equal(fx.client.getState(), "hard-expired");
    bystander.assertContinues("after the hard deadline of the first record");
  } finally {
    bystander?.close();
    cleanup(fx.dirs);
  }
});

test("WET-2.2 lifecycle before state.active: enrol.lifecycle received while syncing is accepted", () => {
  const makeSyncingFixture = () => {
    const clock = new FakeClock(1_700_000_000_000);
    const contract = createSimulatedTrunkContractProvider();
    const peer = new FakeBinaryTrunkPeer({
      meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, contract, manualAuthoritySync: true
    });
    return makeClientFixture({ clock, contract, peer });
  };

  {
    const fx = makeSyncingFixture();
    try {
      fx.client.start();
      assert.equal(fx.client.getState(), "syncing");
      const conn = fx.peer.allConnections()[0];
      const hardExpiresAt = isoOf(fx.clock.now() + 14 * DAY_MS);

      fx.peer.sendEnrolLifecycle(conn, { kind: "expiry-warning", hardExpiresAt, daysRemaining: 14 });
      fx.peer.sendEnrolLifecycle(conn, { kind: "step-up-required" });

      assert.equal(conn.closed, false, "not a protocol error before state.active");
      assert.equal(fx.client.getState(), "syncing");
      assert.equal(fx.audits.some((a) => a.kind === "protocol-error"), false);
      let status = fx.client.readLinkStatus();
      assert.equal(status.expiryWarningDays, 14);
      assert.equal(status.hardExpiresAt, hardExpiresAt);
      assert.equal(status.stepUpRequired, true);
      assert.equal(fx.audits.filter((a) => a.kind === "enrolment-expiry-warning").length, 1);

      const begin = fx.peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 1, revocationCount: 0, grantCount: 0, partCount: 0 });
      const end = fx.peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 1, partCount: 0, records: [begin] });
      fx.peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 1, imageSha256: end.imageSha256 });
      assert.equal(fx.client.getState(), "ready");
      status = fx.client.readLinkStatus();
      assert.equal(status.state, "ready");
      assert.equal(status.expiryWarningDays, 14, "the values survive the activation");
      assert.equal(status.stepUpRequired, true);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // hard-expired before state.active ends the record as it does afterwards.
  {
    const fx = makeSyncingFixture();
    try {
      fx.client.start();
      assert.equal(fx.client.getState(), "syncing");
      fx.peer.sendEnrolLifecycle(fx.peer.allConnections()[0], { kind: "hard-expired" });
      assert.equal(fx.client.getState(), "hard-expired");
      fx.clock.advance(10 * 60_000);
      assert.equal(fx.peer.attemptsFor("client-1"), 1);
    } finally {
      cleanup(fx.dirs);
    }
  }
});

test("R11 inc-2: wireInstanceId <= 36B, queued multi-bind preserves localHandle, revocation & v1->v2 migration", () => {
  const expectedWireId = (handle) => `i-${createHash("sha256").update(handle, "utf8").digest("hex").slice(0, 32)}`;
  const longHandle = "claude:sentropic-harness:abcdef123456"; // 37 bytes
  const longHandle2 = "codex:sentropic-harness:fedcba654321";
  assert.equal(longHandle.length, 37);

  // 1. Instance bind for >36-byte local handle emits 34-byte wire id and verifies signature
  {
    const fx = makeClientFixture({
      initialRows: [sampleRow("n-long", expectedWireId(longHandle))]
    });
    try {
      const reg = createRegisteredInstance(fx.dirs.root, longHandle);
      assert.ok(reg.publicKeyPem);
      assert.equal(fx.client.start().ok, true);
      const conn = fx.peer.allConnections()[0];
      assert.equal(fx.client.bindInstance(longHandle).ok, true);
      const bindRec = conn.decodedClientRecords.find((r) => r.t === "instance.bind");
      assert.ok(bindRec);
      assert.match(bindRec.instanceId, /^i-[0-9a-f]{32}$/);
      assert.equal(bindRec.instanceId, expectedWireId(longHandle));
      for (const rawFrame of conn.observedClientFrames) {
        const len = Buffer.from(rawFrame).readUInt32BE(0);
        const obj = JSON.parse(Buffer.from(rawFrame).subarray(4, 4 + len).toString("utf8"));
        for (const field of ["nodeId", "instanceId", "sid"]) {
          if (typeof obj[field] === "string") {
            assert.ok(Buffer.byteLength(obj[field], "utf8") <= 36, `wire ${field} exceeds 36B: ${obj[field]}`);
            assert.match(obj[field], /^[a-z0-9-]+$/, `wire ${field} out of [a-z0-9-]: ${obj[field]}`);
          }
        }
      }
      const boundRec = conn.decodedServerRecords.find((r) => r.t === "instance.bound");
      assert.equal(boundRec?.status, "live");
      assert.equal(boundRec?.instanceId, expectedWireId(longHandle));
      assert.equal(fx.client.admitInstanceAct(longHandle).ok, true);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }

  // 2. Queued back-to-back binds while first is in-flight preserve localHandle -> second binds with its own wireId/key/fp
  {
    const dirs = makeIsolation();
    try {
      const clock = new FakeClock(1_700_000_000_000);
      const key = generateNodeKey({ configDir: dirs.configDir });
      const contract = createSimulatedTrunkContractProvider();
      const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, contract });
      peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-q", publicKeyPem: key.publicKeyPem, fingerprint: key.fingerprint });
      const inst1 = createRegisteredInstance(dirs.root, longHandle);
      const inst2 = createRegisteredInstance(dirs.root, longHandle2);
      const baseConnector = peer.createConnector("queue-test");
      const deferredBoundFrames = [];
      let deferNextBound = true;
      const wrappedConnector = {
        open(endpoint, handlers) {
          const wrappedHandlers = {
            ...handlers,
            onMessage(frame) {
              const dec = contract.decodeFrame(frame);
              if (dec.ok && dec.record.t === "instance.bound" && deferNextBound) {
                deferNextBound = false;
                deferredBoundFrames.push(() => handlers.onMessage(frame));
                return;
              }
              handlers.onMessage(frame);
            }
          };
          return baseConnector.open(endpoint, wrappedHandlers);
        }
      };
      const audits = [];
      const client = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-q", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: wrappedConnector,
        contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock }),
        onAudit: (ev) => audits.push(ev)
      });
      assert.equal(client.start().ok, true);
      const conn = peer.allConnections()[0];
      assert.equal(client.bindInstance(longHandle).ok, true);
      assert.equal(client.bindInstance(longHandle2).ok, true);
      assert.equal(deferredBoundFrames.length, 1);
      // Release first instance.bound -> drains queue for longHandle2
      deferredBoundFrames[0]();
      const bindRecs = conn.decodedClientRecords.filter((r) => r.t === "instance.bind");
      assert.equal(bindRecs.length, 2);
      assert.equal(bindRecs[0].instanceId, expectedWireId(longHandle));
      assert.equal(bindRecs[1].instanceId, expectedWireId(longHandle2));
      assert.equal(bindRecs[1].instancePublicKey, extractRawEd25519PublicKeyBase64(inst2.publicKeyPem));
      assert.equal(bindRecs[1].instanceFingerprint, formatWET2Fingerprint(Buffer.from(bindRecs[1].instancePublicKey, "base64")));
      assert.equal(audits.some((a) => a.reason === "unknown-instance"), false);
      assert.equal(client.admitInstanceAct(longHandle).ok, true);
      assert.equal(client.admitInstanceAct(longHandle2).ok, true);
      assert.ok(inst1.publicKeyPem);
      client.stop();
    } finally {
      cleanup(dirs);
    }
  }

  // 3. Revocation by wireId + v1 registry containing local handle -> enforced & rewritten in v2
  {
    const fx = makeClientFixture({
      initialRows: [sampleRow("n-long", expectedWireId(longHandle))]
    });
    try {
      createRegisteredInstance(fx.dirs.root, longHandle);
      const revDir = join(fx.dirs.root, "remote-control");
      mkdirSync(revDir, { recursive: true, mode: 0o700 });
      const scope = `${MESH}|${TENANT}|${fx.enrolment.enrolmentRef}|${fx.key.nodeId}`;
      writeFileSync(join(revDir, "revoked-instances.json"), JSON.stringify({
        version: 1,
        entries: { [scope]: [longHandle] }
      }, null, 2) + "\n", { mode: 0o600 });

      assert.equal(fx.client.start().ok, true);
      const actAfterV1 = fx.client.admitInstanceAct(longHandle);
      assert.equal(actAfterV1.ok, false);
      assert.equal(actAfterV1.reason, "instance-revoked");

      const revDisk = JSON.parse(readFileSync(join(revDir, "revoked-instances.json"), "utf8"));
      assert.equal(revDisk.version, 2);
      assert.deepEqual(revDisk.entries[scope], { stateRevision: 0, revoked: [expectedWireId(longHandle)] });

      // Live revoke of a second handle by wireId -> audit & catalogue carry wireId, admitInstanceAct refuses local handle
      createRegisteredInstance(fx.dirs.root, longHandle2);
      assert.equal(fx.client.bindInstance(longHandle2).ok, true);
      const conn = fx.peer.allConnections()[0];
      fx.peer.sendInstanceRevoked(conn, expectedWireId(longHandle2), "user");
      const act2 = fx.client.admitInstanceAct(longHandle2);
      assert.equal(act2.ok, false);
      assert.equal(act2.reason, "instance-revoked");
      const auditRev2 = fx.audits.find((e) => e.kind === "instance-revoked" && e.instanceId === expectedWireId(longHandle2));
      assert.ok(auditRev2);
      assert.equal(auditRev2.instanceHandle, longHandle2);
      const statusRes = runRemoteControlVerb("status", { root: fx.dirs.root, env: TEST_ENV });
      assert.equal(statusRes.ok, true);
      assert.equal(statusRes.lastRefusal?.instanceId, expectedWireId(longHandle2));
      assert.equal(statusRes.lastRefusal?.instanceHandle, longHandle2);
      fx.client.stop();
    } finally {
      cleanup(fx.dirs);
    }
  }
});

// ============================================================================
// 9. R11 Increment 6: bounded ready + authority synchronization (gates 1..19)
// ============================================================================

test("R11 inc-6 gate 1: empty image rev=7 transitions to ready, calls onLinkReady once, persists rev 7 without revocations", () => {
  const fx = makeClientFixture({ enrolmentMeta: { stateRevision: 7, revokedInstances: [] } });
  try {
    assert.equal(fx.client.start().ok, true);
    assert.equal(fx.client.getState(), "ready");
    assert.equal(fx.linkEvents.filter((e) => e.kind === "link-ready").length, 1);
    const conn = fx.peer.allConnections()[0];
    const beginRec = conn.decodedServerRecords.find((r) => r.t === "state.begin");
    assert.ok(beginRec, "state.begin must be sent");
    assert.equal(beginRec.stateRevision, 7);
    assert.equal(beginRec.revocationCount, 0);
    assert.equal(beginRec.partCount, 0);
    const appliedRec = conn.decodedClientRecords.find((r) => r.t === "state.applied");
    const endRec = conn.decodedServerRecords.find((r) => r.t === "state.end");
    const activeRec = conn.decodedServerRecords.find((r) => r.t === "state.active");
    assert.ok(appliedRec && endRec && activeRec);
    assert.equal(appliedRec.syncGeneration, beginRec.syncGeneration);
    assert.equal(appliedRec.stateRevision, 7);
    assert.equal(appliedRec.imageSha256, endRec.imageSha256);

    fx.client.stop();
    const reg = readRevokedInstancesRegistry(fx.dirs.root);
    assert.equal(reg.ok, true);
    const scope = `${MESH}|${TENANT}|${fx.enrolment.enrolmentRef}|${fx.key.nodeId}`;
    assert.equal(reg.entries[scope]?.stateRevision, 7);
    assert.deepEqual(reg.entries[scope]?.revoked ?? [], []);
  } finally {
    cleanup(fx.dirs);
  }
});

test("R11 inc-6 gate 2: synchronous state.active in send stack activates on start(); duplicate state.active closes sync-state-invalid", () => {
  const fx = makeClientFixture();
  try {
    let onReadyCalls = 0;
    const dirs = makeIsolation();
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-sync-2", publicKeyPem: key.publicKeyPem, fingerprint: key.fingerprint });
    const client = new TrunkClient({
      root: dirs.root,
      env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-sync-2", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir },
      connector: peer.createConnector("sync-2"),
      contract: peer.contract,
      clock,
      catalogue: new FakeCatalogueDouble({ clock }),
      terminalConsumer: {
        onLinkReady: () => { onReadyCalls += 1; },
        onOpen: () => ({ ok: true })
      }
    });
    assert.equal(client.start().ok, true);
    assert.equal(client.getState(), "ready");
    assert.equal(onReadyCalls, 1);
    const conn = peer.allConnections()[0];
    assert.equal(conn.decodedClientRecords.some((r) => r.t === "err"), false);

    // Duplicate state.active with same triplet must close on sync-state-invalid!
    const active1 = conn.decodedServerRecords.find((r) => r.t === "state.active");
    peer.sendRecord(conn, {
      t: "state.active",
      ch: 0,
      syncGeneration: active1.syncGeneration,
      stateRevision: active1.stateRevision,
      imageSha256: active1.imageSha256
    });
    assert.equal(conn.closed, true);
    assert.ok(conn.decodedClientRecords.some((r) => r.t === "err" && r.ch === 0 && r.code === "sync-state-invalid"));
    client.stop();
    cleanup(dirs);
  } finally {
    cleanup(fx.dirs);
  }
});

test("R11 inc-6 gate 3: before state.active zero x-liveness/bind/cat and unexpected control closes unexpected-record-before-active; ping works", () => {
  const manualPeerCases = [
    { name: "watch.start", fn: (p, c) => p.sendWatchStart(c) },
    { name: "term.open", fn: (p, c) => p.sendTermOpen(c, { ch: 2, sid: "n-a", mode: "observe" }) },
    { name: "instance.bound", fn: (p, c) => p.sendRecord(c, { t: "instance.bound", ch: 0, instanceId: "i-1", status: "live", bindNonce: "a".repeat(22) }) },
    { name: "credit", fn: (p, c) => p.sendCredit(c, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 }) }
  ];
  for (const tc of manualPeerCases) {
    const dirs = makeIsolation();
    try {
      const clock = new FakeClock(1_700_000_000_000);
      const key = generateNodeKey({ configDir: dirs.configDir });
      const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
      peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-preact", publicKeyPem: key.publicKeyPem });
      const client = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-preact", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: peer.createConnector("preact"),
        contract: peer.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      assert.equal(client.start().ok, true);
      assert.equal(client.getState(), "syncing");
      const conn = peer.allConnections()[0];
      // Ping / pong work during syncing
      peer.sendPing(conn);
      assert.equal(conn.decodedClientRecords.some((r) => r.t === "pong"), true);
      // Advance 10s without active -> zero x-liveness
      clock.advance(10_000);
      assert.equal(conn.decodedClientRecords.some((r) => r.t === "x-liveness"), false);
      assert.equal(conn.decodedClientRecords.some((r) => r.t === "instance.bind"), false);
      assert.equal(conn.receivedCatalogue.length, 0);

      tc.fn(peer, conn);
      assert.equal(conn.closed, true, `${tc.name} before active must close link`);
      assert.equal(client.readLinkStatus()?.reason, "unexpected-record-before-active");
      client.stop();
    } finally {
      cleanup(dirs);
    }
  }
});

test("R11 inc-6 gate 4: multi-page 20 revocations + 3 grants applies revocations before first snapshot", () => {
  const revokedList = Array.from({ length: 20 }, (_, i) => wireInstanceId(`inst-mp-${String(i).padStart(2, "0")}`));
  const grants = Array.from({ length: 3 }, (_, i) => ({ fromMeshId: `m-${i}`, fromTenantId: `t-${i}`, resourceKinds: ["terminal"] }));
  const fx = makeClientFixture({
    enrolmentMeta: { revokedInstances: revokedList, grants, stateRevision: 3 },
    initialRows: [sampleRow("n-a", wireInstanceId("inst-mp-00")), sampleRow("n-b", "inst-B")]
  });
  try {
    assert.equal(fx.client.start().ok, true);
    const conn = fx.peer.allConnections()[0];
    const parts = conn.decodedServerRecords.filter((r) => r.t === "state.part");
    assert.equal(parts.length, 3);
    assert.equal(parts[0].kind, "revocations");
    assert.equal(parts[1].kind, "revocations");
    assert.equal(parts[2].kind, "grants");

    fx.peer.sendCredit(conn, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
    fx.peer.sendWatchStart(conn);
    assert.equal(conn.catalogueView?.rows.find((r) => r.sid === "n-a")?.instanceStatus, "revoked");
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }
});

test("R11 inc-6 gate 5: admitInstanceAct returns instance-revoked right after applied (before active) and after state.active", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    createRegisteredInstance(dirs.root, "inst-A");
    const wireA = wireInstanceId("inst-A");
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-act-rev", publicKeyPem: key.publicKeyPem });
    const client = new TrunkClient({
      root: dirs.root,
      env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-act-rev", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir },
      connector: peer.createConnector("act-rev"),
      contract: peer.contract,
      clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(client.start().ok, true);
    const conn = peer.allConnections()[0];
    const entry = { instanceId: wireA, revokedAt: "2026-11-21T10:00:00.000Z", revokedBy: "user" };
    const begin = peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 2, revocationCount: 1, grantCount: 0, partCount: 1 });
    const p0 = peer.sendStatePart(conn, { syncGeneration: 1, part: 0, kind: "revocations", entries: [entry] });
    const end = peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 2, partCount: 1, records: [begin, p0] });
    assert.equal(conn.decodedClientRecords.some((r) => r.t === "state.applied"), true);
    // Before state.active: already refused as instance-revoked!
    assert.deepEqual(client.admitInstanceAct("inst-A"), { ok: false, reason: "instance-revoked" });
    peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 2, imageSha256: end.imageSha256 });
    assert.equal(client.getState(), "ready");
    assert.deepEqual(client.admitInstanceAct("inst-A"), { ok: false, reason: "instance-revoked" });
    client.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 6: drop after one page leaves revision untouched and reconnect requires full sync", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const wireA = wireInstanceId("inst-drop1");
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-drop1", publicKeyPem: key.publicKeyPem });
    const client = new TrunkClient({
      root: dirs.root,
      env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-drop1", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir },
      connector: peer.createConnector("drop1"),
      contract: peer.contract,
      clock,
      random: () => 0.5,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(client.start().ok, true);
    const conn1 = peer.allConnections()[0];
    peer.sendStateBegin(conn1, { syncGeneration: 1, stateRevision: 5, revocationCount: 17, grantCount: 0, partCount: 2 });
    const revs = Array.from({ length: 16 }, (_, i) => ({ instanceId: `${wireA}-${i}`, revokedAt: "2026-11-21T10:00:00.000Z", revokedBy: "user" })).sort((a, b) => (a.instanceId < b.instanceId ? -1 : 1));
    peer.sendStatePart(conn1, { syncGeneration: 1, part: 0, kind: "revocations", entries: revs });
    peer.dropConnection(conn1, "mid-sync-drop");

    const reg = readRevokedInstancesRegistry(dirs.root);
    const scope = `${MESH}|${TENANT}|enr-drop1|${key.nodeId}`;
    assert.equal(reg.entries[scope]?.stateRevision ?? 0, 0);

    clock.advance(1_000);
    const conn2 = peer.allConnections()[1];
    assert.ok(conn2);
    assert.equal(client.getState(), "syncing");
    client.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 7: drop after state.applied before state.active does not activate; reconnect restarts full sync", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-drop-app", publicKeyPem: key.publicKeyPem });
    const client = new TrunkClient({
      root: dirs.root,
      env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-drop-app", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir },
      connector: peer.createConnector("drop-app"),
      contract: peer.contract,
      clock,
      random: () => 0.5,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(client.start().ok, true);
    const conn1 = peer.allConnections()[0];
    const b1 = peer.sendStateBegin(conn1, { syncGeneration: 1, stateRevision: 4, revocationCount: 0, grantCount: 0, partCount: 0 });
    peer.sendStateEnd(conn1, { syncGeneration: 1, stateRevision: 4, partCount: 0, records: [b1] });
    assert.equal(conn1.decodedClientRecords.some((r) => r.t === "state.applied"), true);
    assert.equal(client.getState(), "syncing");
    assert.equal(client.getAuthority(), null);
    peer.dropConnection(conn1, "drop-before-active");
    clock.advance(1_000);
    const conn2 = peer.allConnections()[1];
    assert.ok(conn2);
    assert.equal(client.getState(), "syncing");
    assert.equal(client.getAuthority(), null);
    client.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 8: sync faults send err sync-state-invalid before closing and apply nothing", () => {
  const faults = [
    "bad-sha",
    "skipped-part",
    "unsorted-entry",
    "bad-char-space"
  ];
  for (const fault of faults) {
    const dirs = makeIsolation();
    try {
      const clock = new FakeClock(1_700_000_000_000);
      const key = generateNodeKey({ configDir: dirs.configDir });
      const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
      peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: `enr-f-${fault}`, publicKeyPem: key.publicKeyPem });
      const client = new TrunkClient({
        root: dirs.root,
        env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: `enr-f-${fault}`, nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir },
        connector: peer.createConnector(`f-${fault}`),
        contract: peer.contract,
        clock,
        catalogue: new FakeCatalogueDouble({ clock })
      });
      assert.equal(client.start().ok, true);
      const conn = peer.allConnections()[0];
      if (fault === "bad-sha") {
        peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 2, revocationCount: 0, grantCount: 0, partCount: 0 });
        peer.sendRecord(conn, { t: "state.end", ch: 0, syncGeneration: 1, stateRevision: 2, partCount: 0, imageSha256: "f".repeat(64) });
      } else if (fault === "skipped-part") {
        peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 2, revocationCount: 2, grantCount: 0, partCount: 1 });
        peer.sendStatePart(conn, { syncGeneration: 1, part: 1, kind: "revocations", entries: [{ instanceId: "i-1", revokedAt: "2026-11-21T10:00:00.000Z", revokedBy: "user" }] });
      } else if (fault === "unsorted-entry") {
        peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 2, revocationCount: 2, grantCount: 0, partCount: 1 });
        peer.sendStatePart(conn, {
          syncGeneration: 1, part: 0, kind: "revocations",
          entries: [
            { instanceId: "z-1", revokedAt: "2026-11-21T10:00:00.000Z", revokedBy: "user" },
            { instanceId: "a-1", revokedAt: "2026-11-21T10:00:00.000Z", revokedBy: "user" }
          ]
        });
      } else {
        peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 2, revocationCount: 1, grantCount: 0, partCount: 1 });
        peer.sendStatePart(conn, { syncGeneration: 1, part: 0, kind: "revocations", entries: [{ instanceId: "bad id", revokedAt: "2026-11-21T10:00:00.000Z", revokedBy: "user" }] });
      }
      assert.equal(conn.closed, true, `${fault} must close link`);
      assert.ok(
        conn.decodedClientRecords.some((r) => r.t === "err" && r.ch === 0 && r.code === "sync-state-invalid" && r.retryable === false),
        `${fault} must send err sync-state-invalid before close`
      );
      const reg = readRevokedInstancesRegistry(dirs.root);
      const scope = `${MESH}|${TENANT}|enr-f-${fault}|${key.nodeId}`;
      assert.equal(reg.entries[scope]?.stateRevision ?? 0, 0);
      client.stop();
    } finally {
      cleanup(dirs);
    }
  }
});

test("R11 inc-6 gate 9: max 4096 revocations and 256 grants in 272 pages accepted end-to-end", () => {
  const revsMax = Array.from({ length: 4096 }, (_, i) => ({
    instanceId: `mrev-${String(i).padStart(4, "0")}-${"x".repeat(25)}`,
    revokedAt: "2026-11-21T10:00:00.000Z",
    revokedBy: "org-admin"
  }));
  const grantsMax = Array.from({ length: 256 }, (_, i) => ({
    fromMeshId: `mesh-${String(i).padStart(3, "0")}-${"a".repeat(54)}`,
    fromTenantId: `ten-${String(i).padStart(3, "0")}-${"b".repeat(55)}`,
    resourceKinds: Array.from({ length: 8 }, (_, k) => `kind-${k}-${"c".repeat(9)}`).sort()
  }));
  const fx = makeClientFixture({ enrolmentMeta: { revokedInstances: revsMax, grants: grantsMax, stateRevision: 99 } });
  try {
    assert.equal(fx.client.start().ok, true);
    assert.equal(fx.client.getState(), "ready");
    const conn = fx.peer.allConnections()[0];
    const parts = conn.decodedServerRecords.filter((r) => r.t === "state.part");
    assert.equal(parts.length, 272);
    for (const p of parts) {
      assert.ok(Buffer.byteLength(JSON.stringify(p), "utf8") <= 6656);
    }
    assert.equal(fx.client.getAuthority()?.grants.length, 256);
    assert.equal(fx.client.getAuthority()?.stateRevision, 99);
    fx.client.stop();
  } finally {
    cleanup(fx.dirs);
  }
});

test("R11 inc-6 gate 10: stale revision below persisted floor rejected sync-state-invalid across restart", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer1 = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer1.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-floor", publicKeyPem: key.publicKeyPem, stateRevision: 10 });
    const c1 = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-floor", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer1.createConnector("f1"), contract: peer1.contract, clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(c1.start().ok, true);
    c1.stop();

    const peer2 = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer2.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-floor", publicKeyPem: key.publicKeyPem, stateRevision: 9 });
    const c2 = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-floor", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer2.createConnector("f2"), contract: peer2.contract, clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(c2.start().ok, true);
    const conn2 = peer2.allConnections()[0];
    assert.equal(conn2.closed, true);
    assert.ok(conn2.decodedClientRecords.some((r) => r.t === "err" && r.code === "sync-state-invalid"));
    c2.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 11: relaunch gen=2 rev=6 after gen=1 rev=5 state.applied activates gen=2; stale gen=1 active closes sync-state-invalid", () => {
  for (const mode of ["activate-gen2", "stale-active-gen1", "timeout-after-relaunch"]) {
    const dirs = makeIsolation();
    try {
      let readyCount = 0;
      const clock = new FakeClock(1_700_000_000_000);
      const key = generateNodeKey({ configDir: dirs.configDir });
      const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
      peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-relaunch", publicKeyPem: key.publicKeyPem });
      const client = new TrunkClient({
        root: dirs.root, env: TEST_ENV,
        enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-relaunch", nodeId: key.nodeId },
        nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("relaunch"), contract: peer.contract, clock,
        catalogue: new FakeCatalogueDouble({ clock }),
        terminalConsumer: { onLinkReady: () => { readyCount += 1; }, onOpen: () => ({ ok: true }) }
      });
      assert.equal(client.start().ok, true);
      const conn = peer.allConnections()[0];
      const b1 = peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 5, revocationCount: 0, grantCount: 0, partCount: 0 });
      const e1 = peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 5, partCount: 0, records: [b1] });

      clock.advance(5_000);
      const grantB = { fromMeshId: "m-2", fromTenantId: "t-2", resourceKinds: ["terminal"] };
      const b2 = peer.sendStateBegin(conn, { syncGeneration: 2, stateRevision: 6, revocationCount: 0, grantCount: 1, partCount: 1 });
      if (mode === "stale-active-gen1") {
        peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 5, imageSha256: e1.imageSha256 });
        assert.equal(conn.closed, true);
        assert.ok(conn.decodedClientRecords.some((r) => r.t === "err" && r.code === "sync-state-invalid"));
        client.stop();
        continue;
      }
      const p2 = peer.sendStatePart(conn, { syncGeneration: 2, part: 0, kind: "grants", entries: [grantB] });
      const e2 = peer.sendStateEnd(conn, { syncGeneration: 2, stateRevision: 6, partCount: 1, records: [b2, p2] });
      if (mode === "timeout-after-relaunch") {
        // Relaunch did NOT reset 15s deadline counted from ready (5s elapsed -> 10s left)
        clock.advance(10_000);
        assert.equal(conn.closed, true);
        assert.equal(client.readLinkStatus()?.reason, "sync-timeout");
        client.stop();
        continue;
      }
      peer.sendStateActive(conn, { syncGeneration: 2, stateRevision: 6, imageSha256: e2.imageSha256 });
      assert.equal(client.getState(), "ready");
      assert.equal(readyCount, 1);
      assert.equal(client.getAuthority()?.stateRevision, 6);
      assert.deepEqual(client.getAuthority()?.grants, [grantB]);
      client.stop();
    } finally {
      cleanup(dirs);
    }
  }
});

test("R11 inc-6 gate 12: prop.grant floor=8 sets propagationFenced=true, persists floor 8, clears on sync rev 8, rejects rev 7", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-pg", publicKeyPem: key.publicKeyPem, stateRevision: 5 });
    const client = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-pg", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("pg"), contract: peer.contract, clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(client.start().ok, true);
    const conn = peer.allConnections()[0];
    assert.equal(client.getAuthority()?.propagationFenced, false);

    peer.sendPropGrant(conn, 8);
    assert.equal(client.getAuthority()?.propagationFenced, true);
    assert.equal(client.getAuthority()?.stateRevision, 5);
    const scope = `${MESH}|${TENANT}|enr-pg|${key.nodeId}`;
    assert.equal(readRevokedInstancesRegistry(dirs.root).entries[scope]?.stateRevision, 8);

    // Sync gen 2 rev 8 -> un-fences!
    const b2 = peer.sendStateBegin(conn, { syncGeneration: 2, stateRevision: 8, revocationCount: 0, grantCount: 0, partCount: 0 });
    const e2 = peer.sendStateEnd(conn, { syncGeneration: 2, stateRevision: 8, partCount: 0, records: [b2] });
    peer.sendStateActive(conn, { syncGeneration: 2, stateRevision: 8, imageSha256: e2.imageSha256 });
    assert.equal(client.getAuthority()?.propagationFenced, false);
    assert.equal(client.getAuthority()?.stateRevision, 8);
    client.stop();

    // New link with stateRevision 7 < persisted floor 8 must close with sync-state-invalid
    const peer2 = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer2.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-pg", publicKeyPem: key.publicKeyPem, stateRevision: 7 });
    const client2 = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-pg", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer2.createConnector("pg2"), contract: peer2.contract, clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(client2.start().ok, true);
    const conn2 = peer2.allConnections()[0];
    assert.equal(conn2.closed, true);
    assert.ok(conn2.decodedClientRecords.some((r) => r.t === "err" && r.code === "sync-state-invalid"));
    client2.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 13: stale staging invalidated to discarded by prop.grant rev 8 while terminal/link stay open", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-disc-stage", publicKeyPem: key.publicKeyPem });
    const closedCh = [];
    const client = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-disc-stage", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("ds"), contract: peer.contract, clock,
      catalogue: new FakeCatalogueDouble({ clock }),
      terminalConsumer: { onOpen: () => ({ ok: true }), onClose: (ch) => closedCh.push(ch) }
    });
    assert.equal(client.start().ok, true);
    const conn = peer.allConnections()[0];
    // Activate gen 1 rev 5 + open terminal ch 2
    const b1 = peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 5, revocationCount: 0, grantCount: 0, partCount: 0 });
    const e1 = peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 5, partCount: 0, records: [b1] });
    peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 5, imageSha256: e1.imageSha256 });
    peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });

    // Start staging gen 2 rev 6 -> prop.grant rev 8 arrives mid-staging!
    const b2 = peer.sendStateBegin(conn, { syncGeneration: 2, stateRevision: 6, revocationCount: 0, grantCount: 1, partCount: 1 });
    peer.sendPropGrant(conn, 8);
    // Remaining part + end for gen 2 are ignored without state.applied; link & ch 2 stay open!
    const p2 = peer.sendStatePart(conn, { syncGeneration: 2, part: 0, kind: "grants", entries: [{ fromMeshId: "m-1", fromTenantId: "t-1", resourceKinds: ["session"] }] });
    peer.sendStateEnd(conn, { syncGeneration: 2, stateRevision: 6, partCount: 1, records: [b2, p2] });
    assert.equal(conn.closed, false);
    assert.deepEqual(closedCh, []);
    assert.equal(conn.decodedClientRecords.filter((r) => r.t === "state.applied").length, 1);

    // Gen 3 rev 8 accepted within deadline!
    const b3 = peer.sendStateBegin(conn, { syncGeneration: 3, stateRevision: 8, revocationCount: 0, grantCount: 0, partCount: 0 });
    const e3 = peer.sendStateEnd(conn, { syncGeneration: 3, stateRevision: 8, partCount: 0, records: [b3] });
    peer.sendStateActive(conn, { syncGeneration: 3, stateRevision: 8, imageSha256: e3.imageSha256 });
    assert.equal(client.getAuthority()?.stateRevision, 8);
    assert.equal(client.getAuthority()?.propagationFenced, false);
    client.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 14: stale applied gen=2 rev=6 invalidated to discarded by prop.grant rev 8 or instance.revoked rev 7; late state.active fails", () => {
  for (const invalidator of ["prop.grant", "instance.revoked"]) {
    // Part A: late state.active closes on sync-state-invalid
    {
      const dirs = makeIsolation();
      try {
        const clock = new FakeClock(1_700_000_000_000);
        const key = generateNodeKey({ configDir: dirs.configDir });
        createRegisteredInstance(dirs.root, "inst-A");
        const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
        peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: `enr-da-${invalidator}`, publicKeyPem: key.publicKeyPem });
        const client = new TrunkClient({
          root: dirs.root, env: TEST_ENV,
          enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: `enr-da-${invalidator}`, nodeId: key.nodeId },
          nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("da"), contract: peer.contract, clock,
          catalogue: new FakeCatalogueDouble({ clock })
        });
        assert.equal(client.start().ok, true);
        const conn = peer.allConnections()[0];
        const b1 = peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 5, revocationCount: 0, grantCount: 1, partCount: 1 });
        const gA = { fromMeshId: "m-a", fromTenantId: "t-a", resourceKinds: ["session"] };
        const p1 = peer.sendStatePart(conn, { syncGeneration: 1, part: 0, kind: "grants", entries: [gA] });
        const e1 = peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 5, partCount: 1, records: [b1, p1] });
        peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 5, imageSha256: e1.imageSha256 });

        const b2 = peer.sendStateBegin(conn, { syncGeneration: 2, stateRevision: 6, revocationCount: 0, grantCount: 0, partCount: 0 });
        const e2 = peer.sendStateEnd(conn, { syncGeneration: 2, stateRevision: 6, partCount: 0, records: [b2] });

        if (invalidator === "prop.grant") {
          peer.sendPropGrant(conn, 8);
        } else {
          peer.sendInstanceRevoked(conn, wireInstanceId("inst-A"), "user", 7);
          assert.deepEqual(client.admitInstanceAct("inst-A"), { ok: false, reason: "instance-revoked" });
        }
        assert.equal(client.getAuthority()?.stateRevision, 5);
        assert.deepEqual(client.getAuthority()?.grants, [gA]);

        peer.sendStateActive(conn, { syncGeneration: 2, stateRevision: 6, imageSha256: e2.imageSha256 });
        assert.equal(conn.closed, true);
        assert.ok(conn.decodedClientRecords.some((r) => r.t === "err" && r.code === "sync-state-invalid"));
        client.stop();
      } finally {
        cleanup(dirs);
      }
    }

    // Part B: same start, then gen 3 rev 8 activates cleanly without closing link or terminal
    {
      const dirs = makeIsolation();
      try {
        const clock = new FakeClock(1_700_000_000_000);
        const key = generateNodeKey({ configDir: dirs.configDir });
        createRegisteredInstance(dirs.root, "inst-A");
        const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
        peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: `enr-db-${invalidator}`, publicKeyPem: key.publicKeyPem });
        const closedCh = [];
        const client = new TrunkClient({
          root: dirs.root, env: TEST_ENV,
          enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: `enr-db-${invalidator}`, nodeId: key.nodeId },
          nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("db"), contract: peer.contract, clock,
          catalogue: new FakeCatalogueDouble({ clock }),
          terminalConsumer: { onOpen: () => ({ ok: true }), onClose: (ch) => closedCh.push(ch) }
        });
        assert.equal(client.start().ok, true);
        const conn = peer.allConnections()[0];
        const b1 = peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 5, revocationCount: 0, grantCount: 0, partCount: 0 });
        const e1 = peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 5, partCount: 0, records: [b1] });
        peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 5, imageSha256: e1.imageSha256 });
        peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });

        const b2 = peer.sendStateBegin(conn, { syncGeneration: 2, stateRevision: 6, revocationCount: 0, grantCount: 0, partCount: 0 });
        peer.sendStateEnd(conn, { syncGeneration: 2, stateRevision: 6, partCount: 0, records: [b2] });
        if (invalidator === "prop.grant") peer.sendPropGrant(conn, 8);
        else peer.sendInstanceRevoked(conn, wireInstanceId("inst-A"), "user", 7);

        const b3 = peer.sendStateBegin(conn, { syncGeneration: 3, stateRevision: 8, revocationCount: 0, grantCount: 0, partCount: 0 });
        const e3 = peer.sendStateEnd(conn, { syncGeneration: 3, stateRevision: 8, partCount: 0, records: [b3] });
        peer.sendStateActive(conn, { syncGeneration: 3, stateRevision: 8, imageSha256: e3.imageSha256 });
        assert.equal(conn.closed, false);
        assert.deepEqual(closedCh, []);
        assert.equal(client.getAuthority()?.stateRevision, 8);
        client.stop();
      } finally {
        cleanup(dirs);
      }
    }
  }
});

test("R11 inc-6 gate 15: 15s sync-timeout closes without resetting reconnect backoff (1s, 2s, 4s)", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-to", publicKeyPem: key.publicKeyPem });
    const client = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-to", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("to"), contract: peer.contract, clock,
      random: () => 0.5, catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(client.start().ok, true);
    assert.equal(peer.attemptsFor("to"), 1);

    clock.advance(14_999);
    assert.equal(peer.allConnections()[0].closed, false);
    clock.advance(1);
    assert.equal(peer.allConnections()[0].closed, true);
    assert.equal(client.readLinkStatus()?.reason, "sync-timeout");

    // Backoff 1s -> attempt 2, timeout 15s -> backoff 2s -> attempt 3, timeout 15s -> backoff 4s -> attempt 4
    clock.advance(1_000);
    assert.equal(peer.attemptsFor("to"), 2);
    clock.advance(15_000 + 2_000);
    assert.equal(peer.attemptsFor("to"), 3);
    clock.advance(15_000 + 3_999);
    assert.equal(peer.attemptsFor("to"), 3);
    clock.advance(1);
    assert.equal(peer.attemptsFor("to"), 4);
    client.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 16: live refresh preserves open terminal channel and watched catalogue", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-live-ref", publicKeyPem: key.publicKeyPem });
    const cat = new FakeCatalogueDouble({ clock, initialRows: [sampleRow("n-a", "inst-A")] });
    const closedCh = [];
    const client = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-live-ref", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("lr"), contract: peer.contract, clock,
      catalogue: cat,
      terminalConsumer: { onOpen: () => ({ ok: true }), onClose: (ch) => closedCh.push(ch) }
    });
    assert.equal(client.start().ok, true);
    const conn = peer.allConnections()[0];
    const b1 = peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 1, revocationCount: 0, grantCount: 0, partCount: 0 });
    const e1 = peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 1, partCount: 0, records: [b1] });
    peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 1, imageSha256: e1.imageSha256 });
    peer.sendCredit(conn, 1, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });
    peer.sendWatchStart(conn);
    peer.sendTermOpen(conn, { ch: 2, sid: "n-a" });
    peer.sendCredit(conn, 2, { receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 });

    peer.sendPropGrant(conn, 2);
    assert.equal(client.getAuthority()?.propagationFenced, true);
    const b2 = peer.sendStateBegin(conn, { syncGeneration: 2, stateRevision: 2, revocationCount: 0, grantCount: 0, partCount: 0 });
    const e2 = peer.sendStateEnd(conn, { syncGeneration: 2, stateRevision: 2, partCount: 0, records: [b2] });
    peer.sendStateActive(conn, { syncGeneration: 2, stateRevision: 2, imageSha256: e2.imageSha256 });
    assert.equal(client.getAuthority()?.propagationFenced, false);
    assert.deepEqual(closedCh, []);
    assert.equal(cat.watching, true);
    assert.equal(client.trySendOutput(2, { t: "term.out", sid: "n-a", incarnation: "i1", firstSeq: 1, lastSeq: 1, dataB64: Buffer.from("ok").toString("base64") }, 2), "sent");
    client.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 17: initial getAuthority() is null until active; pending grant B stays hidden behind active A until state.active", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-pend-g", publicKeyPem: key.publicKeyPem });
    const client = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-pend-g", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("pgw"), contract: peer.contract, clock,
      catalogue: new FakeCatalogueDouble({ clock })
    });
    assert.equal(client.getAuthority(), null);
    assert.equal(client.start().ok, true);
    const conn = peer.allConnections()[0];
    assert.equal(client.getAuthority(), null, "initial sync must return null before state.active");

    const grantA = { fromMeshId: "m-a", fromTenantId: "t-a", resourceKinds: ["session"] };
    const b1 = peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 5, revocationCount: 0, grantCount: 1, partCount: 1 });
    const p1 = peer.sendStatePart(conn, { syncGeneration: 1, part: 0, kind: "grants", entries: [grantA] });
    const e1 = peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 5, partCount: 1, records: [b1, p1] });
    assert.equal(client.getAuthority(), null, "initial applied must still return null before state.active");
    peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 5, imageSha256: e1.imageSha256 });
    assert.deepEqual(client.getAuthority(), { stateRevision: 5, grants: [grantA], propagationFenced: false });

    peer.sendPropGrant(conn, 6);
    const grantB = { fromMeshId: "m-b", fromTenantId: "t-b", resourceKinds: ["terminal"] };
    const b2 = peer.sendStateBegin(conn, { syncGeneration: 2, stateRevision: 6, revocationCount: 0, grantCount: 1, partCount: 1 });
    const p2 = peer.sendStatePart(conn, { syncGeneration: 2, part: 0, kind: "grants", entries: [grantB] });
    const e2 = peer.sendStateEnd(conn, { syncGeneration: 2, stateRevision: 6, partCount: 1, records: [b2, p2] });
    assert.deepEqual(client.getAuthority(), { stateRevision: 5, grants: [grantA], propagationFenced: true });

    peer.sendStateActive(conn, { syncGeneration: 2, stateRevision: 6, imageSha256: e2.imageSha256 });
    assert.deepEqual(client.getAuthority(), { stateRevision: 6, grants: [grantB], propagationFenced: false });
    client.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 18: instance.revoked during refresh staging refuses immediately, discards staging without state.applied, keeps link open", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    createRegisteredInstance(dirs.root, "inst-A");
    const wireA = wireInstanceId("inst-A");
    const peer = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV, manualAuthoritySync: true });
    peer.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-rev-stg", publicKeyPem: key.publicKeyPem });
    const cat = new FakeCatalogueDouble({ clock, initialRows: [sampleRow("n-a", "inst-A")] });
    const client = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-rev-stg", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer.createConnector("rs"), contract: peer.contract, clock,
      catalogue: cat
    });
    assert.equal(client.start().ok, true);
    const conn = peer.allConnections()[0];
    const b1 = peer.sendStateBegin(conn, { syncGeneration: 1, stateRevision: 2, revocationCount: 0, grantCount: 0, partCount: 0 });
    const e1 = peer.sendStateEnd(conn, { syncGeneration: 1, stateRevision: 2, partCount: 0, records: [b1] });
    peer.sendStateActive(conn, { syncGeneration: 1, stateRevision: 2, imageSha256: e1.imageSha256 });
    assert.equal(client.bindInstance("inst-A").ok, true);

    const appliedBefore = conn.decodedClientRecords.filter((r) => r.t === "state.applied").length;
    const b2 = peer.sendStateBegin(conn, { syncGeneration: 2, stateRevision: 3, revocationCount: 0, grantCount: 1, partCount: 1 });
    peer.sendInstanceRevoked(conn, wireA, "user", 5);
    assert.deepEqual(client.admitInstanceAct("inst-A"), { ok: false, reason: "instance-revoked" });
    const p2 = peer.sendStatePart(conn, { syncGeneration: 2, part: 0, kind: "grants", entries: [{ fromMeshId: "m-1", fromTenantId: "t-1", resourceKinds: ["session"] }] });
    peer.sendStateEnd(conn, { syncGeneration: 2, stateRevision: 3, partCount: 1, records: [b2, p2] });
    assert.equal(conn.closed, false);
    assert.equal(conn.decodedClientRecords.filter((r) => r.t === "state.applied").length, appliedBefore);

    // Next gen rev 5 carrying no explicit inst-A (or even empty) STILL keeps inst-A revoked in local tombstones!
    const b3 = peer.sendStateBegin(conn, { syncGeneration: 3, stateRevision: 5, revocationCount: 0, grantCount: 0, partCount: 0 });
    const e3 = peer.sendStateEnd(conn, { syncGeneration: 3, stateRevision: 5, partCount: 0, records: [b3] });
    peer.sendStateActive(conn, { syncGeneration: 3, stateRevision: 5, imageSha256: e3.imageSha256 });
    assert.deepEqual(client.admitInstanceAct("inst-A"), { ok: false, reason: "instance-revoked" });
    client.stop();
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-6 gate 19: empty image preserves previously persisted revocation tombstones", () => {
  const dirs = makeIsolation();
  try {
    const clock = new FakeClock(1_700_000_000_000);
    const key = generateNodeKey({ configDir: dirs.configDir });
    const peer1 = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer1.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-tomb", publicKeyPem: key.publicKeyPem, revokedInstances: ["inst-A"], stateRevision: 1 });
    const c1 = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-tomb", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer1.createConnector("t1"), contract: peer1.contract, clock,
      catalogue: new FakeCatalogueDouble({ clock, initialRows: [sampleRow("n-a", "inst-A")] })
    });
    assert.equal(c1.start().ok, true);
    assert.deepEqual(c1.admitInstanceAct("inst-A"), { ok: false, reason: "instance-revoked" });
    c1.stop();

    const peer2 = new FakeBinaryTrunkPeer({ meshId: MESH, tenantId: TENANT, endpoint: ENDPOINT, clock, env: TEST_ENV });
    peer2.registerEnrolment({ nodeId: key.nodeId, enrolmentRef: "enr-tomb", publicKeyPem: key.publicKeyPem, revokedInstances: [], stateRevision: 2 });
    const c2 = new TrunkClient({
      root: dirs.root, env: TEST_ENV,
      enrolment: { meshId: MESH, endpoint: ENDPOINT, tenantId: TENANT, enrolmentRef: "enr-tomb", nodeId: key.nodeId },
      nodeKeyOptions: { configDir: dirs.configDir }, connector: peer2.createConnector("t2"), contract: peer2.contract, clock,
      catalogue: new FakeCatalogueDouble({ clock, initialRows: [sampleRow("n-a", "inst-A")] })
    });
    assert.equal(c2.start().ok, true);
    assert.deepEqual(c2.admitInstanceAct("inst-A"), { ok: false, reason: "instance-revoked" });
    c2.stop();
  } finally {
    cleanup(dirs);
  }
});

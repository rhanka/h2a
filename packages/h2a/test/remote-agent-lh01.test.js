// LH-01 node key store, since LH-W22 increment 6 a keyring indexed by keyId.
// Every case runs under a temporary config dir derived from TMPDIR; no live
// state, no real account and no network are ever touched.

import assert from "node:assert/strict";
import test from "node:test";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

import * as remoteAgent from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/remote-agent/index";
import { computeExpectedWET2Fingerprint } from "./helpers/remote-trunk-peer.js";

const {
  generateNodeKey,
  loadNodeKey,
  readNodeKeyStatus,
  deleteNodeKey,
  nodeKeyFingerprint,
  signTrunkAuthPayload,
  verifyTrunkAuthPayload
} = remoteAgent;

function makeConfigDir() {
  const base = mkdtempSync(join(process.env.TMPDIR, "lh01-"));
  const configDir = join(base, "config");
  mkdirSync(configDir, { recursive: true });
  return { base, configDir };
}

function cleanup(dirs) {
  rmSync(dirs.base, { recursive: true, force: true });
}

function listTree(dir, out = []) {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    if (name.isDirectory()) listTree(p, out);
    else out.push(p);
  }
  return out;
}

const TOKEN_SHAPED = /(token|secret|cookie|bearer|password|api[_-]?key)/i;
const KEY_ID = /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/;
const NODE_FIELDS = ["version", "nodeId", "defaultKeyId", "createdAt"];
const KEY_FIELDS = ["version", "keyId", "algorithm", "publicKeyPem", "privateKeyPem", "createdAt"];

function keyringDir(configDir) {
  return join(configDir, "remote", "keyring");
}

function newPair() {
  const pair = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" }
  });
  return { publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
}

// Clause 24, computed on the raw 32-byte key by the peer double, not by src/.
function expectedKeyId(publicKeyPem) {
  const der = createPublicKey(publicKeyPem).export({ format: "der", type: "spki" });
  return computeExpectedWET2Fingerprint(der.subarray(12));
}

// LH-01 fingerprint: SHA-256 hex of the DER/SPKI bytes.
function legacyFingerprint(publicKeyPem) {
  const der = createPublicKey(publicKeyPem).export({ format: "der", type: "spki" });
  return createHash("sha256").update(der).digest("hex");
}

// Writes an LH-01 `node-key.json`. `fields` overrides stored fields, `body`
// replaces the whole file content.
function writeLegacyKey(configDir, { fields = {}, body } = {}) {
  const pair = newPair();
  const stored = {
    nodeId: "0123456789abcdef0123456789abcdef",
    publicKeyPem: pair.publicKeyPem,
    privateKeyPem: pair.privateKeyPem,
    fingerprint: legacyFingerprint(pair.publicKeyPem),
    createdAt: "2026-11-21T00:00:00.000Z",
    algorithm: "ed25519",
    version: 1,
    ...fields
  };
  const file = join(configDir, "remote", "node-key.json");
  mkdirSync(join(configDir, "remote"), { recursive: true, mode: 0o700 });
  const content = body ?? JSON.stringify(stored, null, 2) + "\n";
  writeFileSync(file, content, { mode: 0o600 });
  return { pair, stored, file, content };
}

// Every file under `dir`: relative path, mode and bytes. Two equal snapshots
// mean nothing was created, modified or removed.
function snapshot(dir) {
  return listTree(dir)
    .sort()
    .map((f) => ({ path: relative(dir, f), mode: statSync(f).mode & 0o777, bytes: readFileSync(f).toString("base64") }));
}

function fieldNames(value, out = []) {
  if (Array.isArray(value)) {
    for (const item of value) fieldNames(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      fieldNames(v, out);
    }
  }
  return out;
}

test("generation creates a 0600 file in a temporary config dir", () => {
  const dirs = makeConfigDir();
  try {
    const key = generateNodeKey({ configDir: dirs.configDir });
    assert.equal(key.state, "present");
    const files = listTree(dirs.configDir);
    assert.equal(files.length >= 1, true, "expected key files on disk");
    for (const f of files) {
      const st = statSync(f);
      assert.equal(st.mode & 0o777, 0o600, `${f} must be 0600, got ${(st.mode & 0o777).toString(8)}`);
    }
  } finally {
    cleanup(dirs);
  }
});

test("second load returns the same node identifier and fingerprint", () => {
  const dirs = makeConfigDir();
  try {
    const first = generateNodeKey({ configDir: dirs.configDir });
    const second = loadNodeKey({ configDir: dirs.configDir });
    assert.equal(second.state, "present");
    assert.equal(second.nodeKey, undefined); // no leak of extra shape
    // compare on the public, non-secret surface
    const a = second.state === "present" ? second : null;
    assert.ok(a !== null);
    assert.equal(a.nodeId, first.nodeId);
    assert.equal(a.fingerprint, first.fingerprint);
    assert.match(a.fingerprint, KEY_ID);
  } finally {
    cleanup(dirs);
  }
});

test("W22 inc-6 clause 24: the node key fingerprint is the keyId of the keyring, 19 characters", () => {
  const dirs = makeConfigDir();
  try {
    const key = generateNodeKey({ configDir: dirs.configDir });
    assert.equal(key.state, "present");
    // equal to the independent computation on the raw key
    const expected = expectedKeyId(key.publicKeyPem);
    assert.equal(key.fingerprint, expected);
    assert.equal(key.fingerprint.length, 19);
    assert.match(key.fingerprint, KEY_ID);
    assert.equal(key.keyId, key.fingerprint);
    // deterministic: same public key -> same fingerprint
    assert.equal(nodeKeyFingerprint(key.publicKeyPem), expected);
    // a different key has a different fingerprint
    const dirs2 = makeConfigDir();
    try {
      const other = generateNodeKey({ configDir: dirs2.configDir });
      assert.equal(other.state, "present");
      assert.notEqual(other.fingerprint, key.fingerprint);
      assert.notEqual(other.nodeId, key.nodeId);
    } finally {
      cleanup(dirs2);
    }
    // verify side: sign/verify round-trips with the node key
    const payload = { nonce: "n", nodeId: key.nodeId, enrolmentRef: "enr", protocolVersions: [1], clientTime: 1 };
    const sig = signTrunkAuthPayload(payload, key.privateKeyPem);
    assert.equal(verifyTrunkAuthPayload(payload, sig, key.publicKeyPem), true);
  } finally {
    cleanup(dirs);
  }
});

test("W22 inc-6 one file per key: generation writes keyring/<keyId>.json and keyring/node.json in 0600 under a 0700 dir", () => {
  const dirs = makeConfigDir();
  try {
    const key = generateNodeKey({ configDir: dirs.configDir });
    assert.equal(key.state, "present");
    const ring = keyringDir(dirs.configDir);
    const keyFile = join(ring, `${key.keyId}.json`);
    const nodeFile = join(ring, "node.json");
    assert.deepEqual(listTree(dirs.configDir).sort(), [keyFile, nodeFile].sort());
    assert.equal(statSync(ring).mode & 0o777, 0o700);
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);
    assert.equal(statSync(nodeFile).mode & 0o777, 0o600);
    assert.equal(existsSync(join(dirs.configDir, "remote", "node-key.json")), false, "no single-key file");

    const node = JSON.parse(readFileSync(nodeFile, "utf8"));
    assert.deepEqual(Object.keys(node), NODE_FIELDS);
    assert.equal(node.version, 1);
    assert.equal(node.nodeId, key.nodeId);
    assert.equal(node.defaultKeyId, key.keyId);

    const stored = JSON.parse(readFileSync(keyFile, "utf8"));
    assert.deepEqual(Object.keys(stored), KEY_FIELDS);
    assert.equal(stored.version, 2);
    assert.equal(stored.keyId, key.keyId);
    assert.equal(stored.algorithm, "ed25519");
    assert.equal(stored.publicKeyPem, key.publicKeyPem);
    assert.equal(stored.privateKeyPem, key.privateKeyPem);

    assert.deepEqual(remoteAgent.loadKeyring({ configDir: dirs.configDir }), {
      state: "present",
      nodeId: key.nodeId,
      defaultKeyId: key.keyId,
      createdAt: node.createdAt
    });
    assert.deepEqual(remoteAgent.listKeyIds({ configDir: dirs.configDir }), [key.keyId]);
    const loaded = remoteAgent.loadKey(key.keyId, { configDir: dirs.configDir });
    assert.equal(loaded.state, "present");
    assert.equal(loaded.privateKeyPem, key.privateKeyPem);
    assert.equal(remoteAgent.loadKey("AAAA-AAAA-AAAA-AAAA", { configDir: dirs.configDir }).state, "missing");
    assert.equal(remoteAgent.loadKey("../node", { configDir: dirs.configDir }).state, "missing");
  } finally {
    cleanup(dirs);
  }
});

test("W22 inc-6 two keys: a rotation adds a file under another keyId; the first file and the nodeId do not change", () => {
  const dirs = makeConfigDir();
  try {
    const first = generateNodeKey({ configDir: dirs.configDir });
    assert.equal(first.state, "present");
    const ring = keyringDir(dirs.configDir);
    const firstFile = join(ring, `${first.keyId}.json`);
    const firstBytes = readFileSync(firstFile);
    const nodeBytes = readFileSync(join(ring, "node.json"));

    const rotated = remoteAgent.rotateKey({ configDir: dirs.configDir });
    assert.equal(rotated.ok, true);
    assert.match(rotated.key.keyId, KEY_ID);
    assert.notEqual(rotated.key.keyId, first.keyId);
    assert.equal(rotated.key.keyId, expectedKeyId(rotated.key.publicKeyPem));
    assert.equal(rotated.nodeId, first.nodeId, "the nodeId survives a rotation");
    const secondFile = join(ring, `${rotated.key.keyId}.json`);
    assert.equal(statSync(secondFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(firstFile).equals(firstBytes), true, "the first key file is byte-identical");
    assert.equal(readFileSync(join(ring, "node.json")).equals(nodeBytes), true, "node.json does not move");
    assert.deepEqual(listTree(dirs.configDir).sort(), [firstFile, secondFile, join(ring, "node.json")].sort());

    // the default key stays the first key created
    const again = loadNodeKey({ configDir: dirs.configDir });
    assert.equal(again.state, "present");
    assert.equal(again.keyId, first.keyId);
    assert.equal(again.nodeId, first.nodeId);
    assert.deepEqual(remoteAgent.listKeyIds({ configDir: dirs.configDir }), [first.keyId, rotated.key.keyId].sort());

    // each key is loaded by its keyId and signs for itself
    const second = remoteAgent.loadKey(rotated.key.keyId, { configDir: dirs.configDir });
    assert.equal(second.state, "present");
    const payload = { nonce: "n", nodeId: first.nodeId, enrolmentRef: "enr", protocolVersions: [1], clientTime: 1 };
    const sig = signTrunkAuthPayload(payload, second.privateKeyPem);
    assert.equal(verifyTrunkAuthPayload(payload, sig, second.publicKeyPem), true);
    assert.equal(verifyTrunkAuthPayload(payload, sig, first.publicKeyPem), false);

    // a rotation needs a keyring: it never creates the node
    const empty = makeConfigDir();
    try {
      assert.deepEqual(remoteAgent.rotateKey({ configDir: empty.configDir }), { ok: false, reason: "keyring-missing" });
      assert.deepEqual(readdirSync(empty.configDir), []);
    } finally {
      cleanup(empty);
    }
  } finally {
    cleanup(dirs);
  }
});

test("W22 inc-6 never overwrite: creating a key whose file already exists fails and changes nothing", () => {
  const dirs = makeConfigDir();
  try {
    const first = generateNodeKey({ configDir: dirs.configDir });
    assert.equal(first.state, "present");
    const same = { publicKeyPem: first.publicKeyPem, privateKeyPem: first.privateKeyPem };
    const before = snapshot(dirs.configDir);

    assert.deepEqual(remoteAgent.rotateKey({ configDir: dirs.configDir, keyPairSource: () => same }), {
      ok: false,
      reason: "key-exists"
    });
    assert.deepEqual(snapshot(dirs.configDir), before);

    // a private key of another pair never rides under this keyId
    const mixed = { publicKeyPem: first.publicKeyPem, privateKeyPem: newPair().privateKeyPem };
    assert.deepEqual(remoteAgent.rotateKey({ configDir: dirs.configDir, keyPairSource: () => mixed }), {
      ok: false,
      reason: "invalid-key-pair"
    });
    assert.deepEqual(snapshot(dirs.configDir), before);

    // generation over an existing keyring is refused and returns the existing key
    assert.deepEqual(remoteAgent.generateDefaultKey({ configDir: dirs.configDir }), { ok: false, reason: "keyring-present" });
    assert.equal(generateNodeKey({ configDir: dirs.configDir }).keyId, first.keyId);
    assert.deepEqual(snapshot(dirs.configDir), before);

    // same rule for the default key: a key file left without node.json is not replaced
    rmSync(join(keyringDir(dirs.configDir), "node.json"));
    const orphan = snapshot(dirs.configDir);
    assert.deepEqual(remoteAgent.generateDefaultKey({ configDir: dirs.configDir, keyPairSource: () => same }), {
      ok: false,
      reason: "key-exists"
    });
    assert.deepEqual(snapshot(dirs.configDir), orphan);
  } finally {
    cleanup(dirs);
  }
});

test("W22 inc-6 legacy format: a valid node-key.json is taken over once; an invalid one is left untouched", () => {
  const dirs = makeConfigDir();
  try {
    const legacy = writeLegacyKey(dirs.configDir);
    const keyId = expectedKeyId(legacy.pair.publicKeyPem);
    const loaded = loadNodeKey({ configDir: dirs.configDir });
    assert.equal(loaded.state, "present");
    assert.equal(loaded.nodeId, legacy.stored.nodeId);
    assert.equal(loaded.keyId, keyId, "the key enters the keyring under its clause 24 keyId");
    assert.equal(loaded.fingerprint, keyId);
    assert.equal(loaded.publicKeyPem, legacy.pair.publicKeyPem);
    assert.equal(loaded.privateKeyPem, legacy.pair.privateKeyPem);
    assert.equal(loaded.createdAt, legacy.stored.createdAt);

    const ring = keyringDir(dirs.configDir);
    assert.equal(existsSync(legacy.file), false, "the old file is removed");
    assert.deepEqual(listTree(dirs.configDir).sort(), [join(ring, `${keyId}.json`), join(ring, "node.json")].sort());
    const node = JSON.parse(readFileSync(join(ring, "node.json"), "utf8"));
    assert.equal(node.nodeId, legacy.stored.nodeId, "the nodeId moves to node.json");
    assert.equal(node.defaultKeyId, keyId);
    for (const f of listTree(dirs.configDir)) assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.equal(statSync(ring).mode & 0o777, 0o700);

    // replaying changes nothing
    const after = snapshot(dirs.configDir);
    assert.deepEqual(loadNodeKey({ configDir: dirs.configDir }), loaded);
    assert.deepEqual(generateNodeKey({ configDir: dirs.configDir }), loaded);
    assert.deepEqual(snapshot(dirs.configDir), after);
  } finally {
    cleanup(dirs);
  }

  // an invalid old file: state `invalid`, nothing taken over, nothing erased
  const invalid = [
    ["not JSON", { body: "not-json" }],
    ["fingerprint of another encoding", { fields: { fingerprint: "0".repeat(64) } }],
    ["field outside the list", { fields: { sessionToken: "fixture" } }],
    ["nodeId outside the wire forms", { fields: { nodeId: "node:not-a-valid-uuid" } }],
    ["private key of another pair", { fields: { privateKeyPem: newPair().privateKeyPem } }]
  ];
  for (const [label, shape] of invalid) {
    const bad = makeConfigDir();
    try {
      writeLegacyKey(bad.configDir, shape);
      const before = snapshot(bad.configDir);
      assert.equal(loadNodeKey({ configDir: bad.configDir }).state, "invalid", label);
      assert.equal(readNodeKeyStatus({ configDir: bad.configDir }), "invalid", label);
      assert.equal(generateNodeKey({ configDir: bad.configDir }).state, "invalid", `${label}: never a silent re-key`);
      assert.deepEqual(snapshot(bad.configDir), before, `${label}: nothing taken over, nothing erased`);
    } finally {
      cleanup(bad);
    }
  }
});

test("W22 inc-6 interrupted takeover: the next load finishes it without duplicating the key", () => {
  const dirs = makeConfigDir();
  try {
    const legacy = writeLegacyKey(dirs.configDir);
    const done = loadNodeKey({ configDir: dirs.configDir });
    assert.equal(done.state, "present");
    const ring = keyringDir(dirs.configDir);
    const keyFile = join(ring, `${done.keyId}.json`);
    const nodeFile = join(ring, "node.json");
    const keyBytes = readFileSync(keyFile);
    const nodeBytes = readFileSync(nodeFile);

    const assertFinished = (label) => {
      assert.deepEqual(loadNodeKey({ configDir: dirs.configDir }), done, label);
      assert.deepEqual(remoteAgent.listKeyIds({ configDir: dirs.configDir }), [done.keyId], `${label}: one key`);
      assert.deepEqual(listTree(dirs.configDir).sort(), [keyFile, nodeFile].sort(), `${label}: old file removed`);
      assert.equal(readFileSync(keyFile).equals(keyBytes), true, `${label}: key file untouched`);
      assert.equal(readFileSync(nodeFile).equals(nodeBytes), true, `${label}: same node.json`);
    };

    // stopped after the key file: no node.json yet, old file still present
    rmSync(nodeFile);
    writeFileSync(legacy.file, legacy.content, { mode: 0o600 });
    assertFinished("after the key file");

    // stopped before the removal: keyring written, old file still present
    writeFileSync(legacy.file, legacy.content, { mode: 0o600 });
    assertFinished("before the removal");

    // an old file of another node never merges into an existing keyring
    writeLegacyKey(dirs.configDir, { fields: { nodeId: "fedcba9876543210fedcba9876543210" } });
    const before = snapshot(dirs.configDir);
    assert.equal(loadNodeKey({ configDir: dirs.configDir }).state, "invalid");
    assert.deepEqual(snapshot(dirs.configDir), before);
  } finally {
    cleanup(dirs);
  }
});

test("delete removes key material and status reports missing", () => {
  const dirs = makeConfigDir();
  try {
    const before = readNodeKeyStatus({ configDir: dirs.configDir });
    assert.equal(before, "missing");
    generateNodeKey({ configDir: dirs.configDir });
    assert.equal(readNodeKeyStatus({ configDir: dirs.configDir }), "present");
    const deleted = deleteNodeKey({ configDir: dirs.configDir });
    assert.equal(deleted, true);
    assert.equal(readNodeKeyStatus({ configDir: dirs.configDir }), "missing");
    assert.equal(loadNodeKey({ configDir: dirs.configDir }).state, "missing");
    assert.deepEqual(listTree(dirs.configDir), []);
    assert.equal(deleteNodeKey({ configDir: dirs.configDir }), false);
  } finally {
    cleanup(dirs);
  }
});

test("key loss is a named state requiring new enrolment, never a silent re-key", () => {
  // no keyring: `missing`, and reading creates nothing
  const none = makeConfigDir();
  try {
    assert.equal(readNodeKeyStatus({ configDir: none.configDir }), "missing");
    const missing = loadNodeKey({ configDir: none.configDir });
    assert.equal(missing.state, "missing");
    assert.equal(missing.requiresEnrolment, true);
    assert.deepEqual(readdirSync(none.configDir), []);
  } finally {
    cleanup(none);
  }

  // an unreadable node.json or key file: `invalid`
  for (const victim of ["node.json", "key file"]) {
    const dirs = makeConfigDir();
    try {
      const key = generateNodeKey({ configDir: dirs.configDir });
      // corrupt the material on disk (loss)
      const file = join(keyringDir(dirs.configDir), victim === "node.json" ? "node.json" : `${key.keyId}.json`);
      writeFileSync(file, "not-json");
      const status = readNodeKeyStatus({ configDir: dirs.configDir });
      assert.equal(status, "invalid", victim);
      const loaded = loadNodeKey({ configDir: dirs.configDir });
      assert.equal(loaded.state, "invalid", victim);
      assert.equal(loaded.requiresEnrolment, true);
      // load never regenerates, and generation never re-keys over it
      const before = snapshot(dirs.configDir);
      assert.equal(generateNodeKey({ configDir: dirs.configDir }).state, "invalid", victim);
      assert.equal(readNodeKeyStatus({ configDir: dirs.configDir }), "invalid", victim);
      assert.deepEqual(snapshot(dirs.configDir), before, victim);
    } finally {
      cleanup(dirs);
    }
  }

  // a default key file that is gone is a loss too, not an empty keyring
  const gone = makeConfigDir();
  try {
    const key = generateNodeKey({ configDir: gone.configDir });
    rmSync(join(keyringDir(gone.configDir), `${key.keyId}.json`));
    assert.equal(readNodeKeyStatus({ configDir: gone.configDir }), "invalid");
    const before = snapshot(gone.configDir);
    assert.equal(generateNodeKey({ configDir: gone.configDir }).state, "invalid");
    assert.deepEqual(snapshot(gone.configDir), before);
  } finally {
    cleanup(gone);
  }
});

test("no token-shaped field is written in the keyring, and a field outside the list makes a file invalid", () => {
  const dirs = makeConfigDir();
  try {
    const key = generateNodeKey({ configDir: dirs.configDir });
    const rotated = remoteAgent.rotateKey({ configDir: dirs.configDir });
    assert.equal(rotated.ok, true);
    const files = listTree(dirs.configDir);
    assert.equal(files.length, 3);
    for (const f of files) {
      // every keyring file is one JSON object whose keys come from a small
      // list; values are PEM material and node metadata only.
      const obj = JSON.parse(readFileSync(f, "utf8"));
      for (const k of fieldNames(obj)) {
        assert.equal(TOKEN_SHAPED.test(k), false, `token-shaped field ${k} in ${f}`);
      }
      assert.deepEqual(Object.keys(obj), basename(f) === "node.json" ? NODE_FIELDS : KEY_FIELDS, `fields of ${f}`);
    }

    // any field outside the list makes the file refused, then accepted again once removed
    const ring = keyringDir(dirs.configDir);
    const defaultKeyState = () => loadNodeKey({ configDir: dirs.configDir }).state;
    const rotatedKeyState = () => remoteAgent.loadKey(rotated.key.keyId, { configDir: dirs.configDir }).state;
    const cases = [
      ["node.json", defaultKeyState],
      [`${key.keyId}.json`, defaultKeyState],
      [`${rotated.key.keyId}.json`, rotatedKeyState]
    ];
    for (const [name, state] of cases) {
      const file = join(ring, name);
      const original = readFileSync(file, "utf8");
      assert.equal(state(), "present", name);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(original), sessionToken: "fixture" }, null, 2) + "\n");
      assert.equal(state(), "invalid", `${name} with a field outside the list`);
      writeFileSync(file, original);
      assert.equal(state(), "present", name);
    }
  } finally {
    cleanup(dirs);
  }
});

test("R11 inc-2 nodeId: fresh key uses 32 hex chars, legacy node:<uuid> is taken over as its 36-char UUID, other forms invalid", () => {
  const dirs = makeConfigDir();
  try {
    const fresh = generateNodeKey({ configDir: dirs.configDir });
    assert.equal(fresh.state, "present");
    assert.match(fresh.nodeId, /^[0-9a-f]{32}$/);
    const reloaded = loadNodeKey({ configDir: dirs.configDir });
    assert.equal(reloaded.state, "present");
    assert.equal(reloaded.nodeId, fresh.nodeId);

    // Legacy file with node:<uuid> -> the keyring keeps the 36-char UUID
    const legacyDirs = makeConfigDir();
    try {
      const uuid = "12345678-1234-4123-8123-123456789abc";
      const legacy = writeLegacyKey(legacyDirs.configDir, { fields: { nodeId: `node:${uuid}` } });
      const legacyLoaded = loadNodeKey({ configDir: legacyDirs.configDir });
      assert.equal(legacyLoaded.state, "present");
      assert.equal(legacyLoaded.nodeId, uuid);
      assert.equal(legacyLoaded.publicKeyPem, legacy.pair.publicKeyPem);
      const node = JSON.parse(readFileSync(join(keyringDir(legacyDirs.configDir), "node.json"), "utf8"));
      assert.equal(node.nodeId, uuid);
      assert.equal(loadNodeKey({ configDir: legacyDirs.configDir }).nodeId, uuid);
    } finally {
      cleanup(legacyDirs);
    }

    // Invalid nodeId shape -> invalid, file bytes untouched
    const badDirs = makeConfigDir();
    try {
      const bad = writeLegacyKey(badDirs.configDir, { fields: { nodeId: "node:not-a-valid-uuid" } });
      assert.equal(loadNodeKey({ configDir: badDirs.configDir }).state, "invalid");
      assert.equal(readFileSync(bad.file, "utf8"), bad.content);
    } finally {
      cleanup(badDirs);
    }
  } finally {
    cleanup(dirs);
  }
});

// W-1 (decision-dossier return flow, contracts C7 + C8 + C11): the root provisions its own
// transport-only relay identity. Isolated roots under the worktree tmp/ only; every key is
// generated inside the test root and every instance is fictitious. No real ~/.h2a, no token store.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createEnvelope, createLocalStore, signEnvelope, verifyEnvelopeSignature } from "../dist/index.js";
import { identityKeyPaths } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/live";
import { dossierReturnRelayInstance, ensureDossierReturnRelay } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/focus-dossier-relay";

const MODULE = fileURLToPath(new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/mcp/focus-dossier-relay.js", import.meta.url));
const INDEX = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const REQUESTER = "workstation-a:fixture";

function fixture(t) {
  const base = join(realpathSync(process.cwd()), "tmp");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "w1-relay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, ".h2a");
  return { root, store: createLocalStore({ root }) };
}

function keys() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString()
  };
}

const registrations = (root, instance) => readFileSync(join(root, "registry", "instances.jsonl"), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.instance === instance);

function preRegister(store, instance, role, publicKeyPem) {
  store.registerInstance({
    id: instance, instance, roles: [role], scopes: ["scope:default"], capabilities: [],
    endpoints: [{ kind: "local-files", uri: "file:///fixture" }], publicKeys: [publicKeyPem],
    acceptedPolicies: [], createdAt: "2026-12-19T10:00:00.000Z"
  });
}

test("W-1: the relay instance uses the H-2 ledger formula focus:dossier-return:<hash12(root)>", (t) => {
  const { root, store } = fixture(t);
  const expected = `focus:dossier-return:${createHash("sha256").update(store.paths.root).digest("hex").slice(0, 12)}`;
  assert.equal(dossierReturnRelayInstance(store.paths.root), expected);
  assert.equal(dossierReturnRelayInstance(root), expected);
});

test("W-1: the first call registers the relay as AGENTS only, key at mode 0600; the second reuses it", (t) => {
  const { root, store } = fixture(t);
  const first = ensureDossierReturnRelay(store);
  const relay = dossierReturnRelayInstance(store.paths.root);
  assert.equal(first.instance, relay);
  const reg = store.findInstance(relay);
  assert.deepEqual(reg.roles, ["AGENTS"]);
  assert.deepEqual(reg.scopes, ["scope:default"]);
  assert.deepEqual(reg.capabilities, []);
  assert.deepEqual(reg.endpoints, [{ kind: "local-files", uri: `file://${store.paths.root}` }]);
  const { privateKeyPath } = identityKeyPaths(store.paths.root, relay);
  assert.equal(statSync(privateKeyPath).mode & 0o777, 0o600);
  assert.equal(readFileSync(privateKeyPath, "utf8"), first.privateKeyPem);

  const second = ensureDossierReturnRelay(createLocalStore({ root }));
  assert.deepEqual(second, first);
  assert.equal(registrations(store.paths.root, relay).length, 1);
  assert.equal(store.listInstanceKeys(relay).length, 1);
});

test("W-1: two concurrent processes produce one registration and one key", async (t) => {
  const { store } = fixture(t);
  const script = `import { createLocalStore } from ${JSON.stringify(INDEX)};
import { ensureDossierReturnRelay } from ${JSON.stringify(MODULE)};
const r = ensureDossierReturnRelay(createLocalStore({ root: process.argv[1] }));
process.stdout.write(JSON.stringify(r));`;
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, store.paths.root], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}: ${err}`))));
  });
  const [a, b] = await Promise.all([run(), run()]);
  assert.deepEqual(a, b);
  const relay = dossierReturnRelayInstance(store.paths.root);
  assert.equal(registrations(store.paths.root, relay).length, 1);
  assert.equal(store.listInstanceKeys(relay).length, 1);
});

test("W-1: a relay registered without its private key is refused, and no key is generated", (t) => {
  const { store } = fixture(t);
  const relay = dossierReturnRelayInstance(store.paths.root);
  preRegister(store, relay, "AGENTS", keys().publicKeyPem);
  assert.throws(() => ensureDossierReturnRelay(store), /dossier_return_relay_key_mismatch/);
  assert.throws(() => statSync(identityKeyPaths(store.paths.root, relay).privateKeyPath), /ENOENT/);
});

test("W-1: a private key that matches no active registered key is refused", (t) => {
  const { store } = fixture(t);
  const relay = dossierReturnRelayInstance(store.paths.root);
  ensureDossierReturnRelay(store);
  const { privateKeyPath } = identityKeyPaths(store.paths.root, relay);
  unlinkSync(privateKeyPath);
  writeFileSync(privateKeyPath, keys().privateKeyPem, { mode: 0o600 });
  assert.throws(() => ensureDossierReturnRelay(store), /dossier_return_relay_key_mismatch/);
});

test("W-1: a relay pre-registered as PRINCIPAL is refused", (t) => {
  const { store } = fixture(t);
  const relay = dossierReturnRelayInstance(store.paths.root);
  const k = keys();
  preRegister(store, relay, "PRINCIPAL", k.publicKeyPem);
  const { privateKeyPath } = identityKeyPaths(store.paths.root, relay);
  mkdirSync(join(store.paths.root, "keys"), { recursive: true });
  writeFileSync(privateKeyPath, k.privateKeyPem, { mode: 0o600 });
  assert.throws(() => ensureDossierReturnRelay(store), /dossier_return_relay_not_agents/);
});

test("W-1: the returned signer deposits an envelope that verifies against the registered relay key", (t) => {
  const { root, store } = fixture(t);
  const signer = ensureDossierReturnRelay(store);
  const envelope = signEnvelope(createEnvelope({
    id: "dra:fixture000000000000000001", type: "event", target: { instance: REQUESTER },
    actor: { instance: signer.instance, role: "AGENTS", scope: "scope:default" },
    body: { kind: "decision-answer", v: 1 }, createdAt: "2026-12-19T10:00:00.000Z"
  }), { by: signer.instance, privateKeyPem: signer.privateKeyPem });
  store.putInboxMessage(REQUESTER, envelope);
  const [received] = createLocalStore({ root }).readInbox(REQUESTER);
  assert.equal(received.actor.role, "AGENTS");
  const active = store.listInstanceKeys(signer.instance);
  assert.ok(active.some((key) => verifyEnvelopeSignature(received, key, { by: signer.instance })));
  assert.equal(verifyEnvelopeSignature(received, keys().publicKeyPem, { by: signer.instance }), false);
});

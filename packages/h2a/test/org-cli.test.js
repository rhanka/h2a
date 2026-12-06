import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runCli } from "../dist/index.js";
import { signEnvelope, verifyEnvelopeSignature } from "@sentropic/h2a";

function run(argv) {
  let stdout = "";
  let stderr = "";
  const rc = runCli(argv, {
    stdout: { write: (c) => void (stdout += c) },
    stderr: { write: (c) => void (stderr += c) }
  });
  return { rc, stdout, stderr };
}

const VALID = `scope: org:acme
instances:
  - instance: claude:lead
    role: PRINCIPAL
    scopes: [org:acme]
  - instance: claude:coach
    role: CONDUCTOR
    scopes: [org:acme]
  - instance: codex:dev-1
    role: AGENTS
    scopes: [org:acme]
commEdges:
  - from: claude:coach
    to: codex:dev-1
`;

// missing PRINCIPAL → invariant failure
const NO_PRINCIPAL = `scope: org:acme
instances:
  - instance: codex:dev-1
    role: AGENTS
    scopes: [org:acme]
`;

function writeManifest(text) {
  const dir = mkdtempSync(join(tmpdir(), "h2a-org-"));
  const file = join(dir, "org.h2a.yaml");
  writeFileSync(file, text, "utf8");
  return { dir, file };
}

test("org validate → ok on a valid manifest", () => {
  const { dir, file } = writeManifest(VALID);
  try {
    const r = run(["org", "validate", "--file", file]);
    assert.equal(r.rc, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, true);
    assert.deepEqual(out.errors, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("org validate → exit 1 + no-principal on an invalid manifest", () => {
  const { dir, file } = writeManifest(NO_PRINCIPAL);
  try {
    const r = run(["org", "validate", "--file", file]);
    assert.equal(r.rc, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.ok(out.errors.includes("no-principal"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("org validate → exit 1 + parse error on malformed YAML", () => {
  const { dir, file } = writeManifest("scope: org:x\ninstances:\n\t- bad\n");
  try {
    const r = run(["org", "validate", "--file", file]);
    assert.equal(r.rc, 1);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.ok(out.errors.some((e) => /tab indentation/.test(e)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("org validate → exit 3 when the file is unreadable", () => {
  const r = run(["org", "validate", "--file", join(tmpdir(), "does-not-exist-h2a.yaml")]);
  assert.equal(r.rc, 3);
  assert.match(r.stderr, /cannot read/);
});

test("org show → normalized manifest + validation block", () => {
  const { dir, file } = writeManifest(VALID);
  try {
    const r = run(["org", "show", "--file", file]);
    assert.equal(r.rc, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.scope, "org:acme");
    assert.equal(out.instances.length, 3);
    assert.equal(out.validation.ok, true);
    assert.equal(out.commEdges.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("org diff → reports drift against the live registry, then inSync", () => {
  const { dir, file } = writeManifest(VALID);
  const root = join(dir, ".h2a");
  try {
    run(["init", "--root", root]);

    // nothing registered yet → all declared instances are missing
    const before = JSON.parse(run(["org", "diff", "--root", root, "--file", file]).stdout);
    assert.equal(before.scope, "org:acme");
    assert.equal(before.inSync, false);
    assert.equal(before.missing.length, 3);

    // register the three declared instances with matching roles + scope
    for (const [instance, role] of [
      ["claude:lead", "PRINCIPAL"],
      ["claude:coach", "CONDUCTOR"],
      ["codex:dev-1", "AGENTS"]
    ]) {
      const reg = {
        id: `reg-${instance}`,
        instance,
        roles: [role],
        scopes: ["org:acme"],
        capabilities: [],
        endpoints: [],
        publicKeys: [],
        acceptedPolicies: [],
        createdAt: "2026-05-29T00:00:00.000Z"
      };
      const r = run(["register", "--root", root, "--json", JSON.stringify(reg)]);
      assert.equal(r.rc, 0, r.stderr);
    }

    const after = JSON.parse(run(["org", "diff", "--root", root, "--file", file]).stdout);
    assert.equal(after.inSync, true, JSON.stringify(after));
    assert.equal(after.matched.length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coach propose → unsigned org-proposal envelope", () => {
  const { dir, file } = writeManifest(VALID);
  try {
    const r = run(["coach", "propose", "--file", file, "--as", "claude:coach"]);
    assert.equal(r.rc, 0, r.stderr);
    const env = JSON.parse(r.stdout);
    assert.equal(env.type, "event");
    assert.equal(env.body.kind, "org-proposal");
    assert.equal(env.actor.instance, "claude:coach");
    assert.equal(env.actor.role, "CONDUCTOR"); // default coach role
    assert.equal(env.actor.scope, "org:acme"); // default = manifest scope
    assert.equal(env.body.manifest.instances.length, 3);
    assert.ok(env.id.startsWith("org-"));
    assert.equal(env.signature, undefined); // read-only: unsigned
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const PROVISION = `scope: org:acme
instances:
  - instance: claude:lead
    role: PRINCIPAL
    scopes: [org:acme, org:acme/ops]
  - instance: codex:dev-1
    role: AGENTS
    scopes: [org:acme]
`;

// The same manifest `PROVISION` parses to — so a hand-crafted envelope isolates
// the signature/authority guard instead of tripping the `--file` drift check.
const FULL_MANIFEST = {
  scope: "org:acme",
  instances: [
    { instance: "claude:lead", role: "PRINCIPAL", scopes: ["org:acme", "org:acme/ops"] },
    { instance: "codex:dev-1", role: "AGENTS", scopes: ["org:acme"] }
  ]
};

// S2: a membership grant is accepted ONLY against a detached PRINCIPAL-signed
// `org-ratified` envelope. These helpers mint a REAL one (throwaway keys, per
// test run) — never a bypass.
function principalKey(instance = "claude:lead") {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    instance,
    publicPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    privatePem: privateKey.export({ format: "pem", type: "pkcs8" }).toString()
  };
}

function registerPrincipal(root, key, { roles = ["PRINCIPAL"], scopes = ["org:acme"] } = {}) {
  const reg = {
    id: `reg-${key.instance.replace(/[^a-z0-9]+/gi, "-")}`,
    instance: key.instance,
    roles,
    scopes,
    capabilities: [],
    endpoints: [],
    publicKeys: [key.publicPem],
    acceptedPolicies: [],
    createdAt: "2026-05-29T00:00:00.000Z"
  };
  return run(["register", "--root", root, "--json", JSON.stringify(reg)]);
}

function ratify(dir, manifestFile, key) {
  const out = run(["coach", "ratify", "--file", manifestFile, "--as", key.instance, "--private-key", writeKey(dir, key)]);
  assert.equal(out.rc, 0, out.stderr);
  return out.stdout;
}

function writeKey(dir, key) {
  const path = join(dir, `${key.instance.replace(/[^a-z0-9]+/gi, "-")}.pem`);
  writeFileSync(path, key.privatePem, "utf8");
  return path;
}

/** A provision fixture: temp dir + PROVISION on disk + an initialised store. */
function fixture(init) {
  const dir = mkdtempSync(join(tmpdir(), "h2a-org-"));
  const file = join(dir, "provision.h2a.yaml");
  const root = join(dir, ".h2a");
  writeFileSync(file, PROVISION, "utf8");
  run(["init", "--root", root]);
  return { dir, file, root, ...(init?.(root) ?? {}) };
}

/** `org provision` on a fixture, applying `payload` as the `--ratified` envelope. */
function provision({ dir, file, root }, payload) {
  const ratifiedPath = join(dir, "ratified.json");
  writeFileSync(ratifiedPath, JSON.stringify(payload), "utf8");
  return run(["org", "provision", "--root", root, "--file", file, "--ratified", ratifiedPath]);
}

/** `org provision` without `--file`: the ratified envelope is the only manifest. */
function provisionOnly({ dir, root }, payload) {
  const ratifiedPath = join(dir, "ratified-only.json");
  writeFileSync(ratifiedPath, JSON.stringify(payload), "utf8");
  return run(["org", "provision", "--root", root, "--ratified", ratifiedPath]);
}

/** A structurally valid `org-ratified` envelope (signature deliberately absent). */
function ratifiedEnvelope(actor) {
  return { id: "org-test", protocol: "sentropic.h2a", version: "0.1.0", type: "event",
    createdAt: "2026-05-29T00:00:00.000Z", actor, body: { kind: "org-ratified", manifest: FULL_MANIFEST } };
}

test("org provision → grants for keyed instances, pending for unregistered, idempotent", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-org-"));
  const file = join(dir, "provision.h2a.yaml");
  const root = join(dir, ".h2a");
  writeFileSync(file, PROVISION, "utf8");
  try {
    run(["init", "--root", root]);
    // register only claude:lead, with a subset of its declared scopes
    const lead = principalKey();
    assert.equal(registerPrincipal(root, lead).rc, 0);
    const ratified = ratify(dir, file, lead);
    const ratifiedFile = join(dir, "ratified.json");
    writeFileSync(ratifiedFile, ratified, "utf8");

    const p = run(["org", "provision", "--root", root, "--file", file, "--ratified", ratifiedFile]);
    assert.equal(p.rc, 0, p.stderr);
    const out = JSON.parse(p.stdout);
    assert.equal(out.ok, true);
    assert.equal(out.applied.length, 1);
    assert.equal(out.applied[0].instance, "claude:lead");
    assert.deepEqual(out.applied[0].grantedScopes, ["org:acme/ops"]);
    assert.equal(out.pending.length, 1);
    assert.equal(out.pending[0].instance, "codex:dev-1"); // unregistered → not fabricated

    // diff now sees claude:lead matched (grant took effect); codex:dev-1 still missing
    const diff = JSON.parse(run(["org", "diff", "--root", root, "--file", file]).stdout);
    assert.ok(diff.matched.includes("claude:lead"));
    assert.equal(diff.missing.length, 1);
    assert.equal(diff.missing[0].instance, "codex:dev-1");

    // idempotent: re-provision grants nothing new
    const again = JSON.parse(run(["org", "provision", "--root", root, "--file", file, "--ratified", ratifiedFile]).stdout);
    assert.equal(again.applied.length, 0);
    assert.ok(again.unchanged.includes("claude:lead"));
    assert.equal(again.pending.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("org provision → provenance (by, ratifiedId, ratifiedHash) is recorded on the grant (S2)", () => {
  const f = fixture((root) => ({ lead: principalKey() }));
  try {
    registerPrincipal(f.root, f.lead);
    const envelope = JSON.parse(ratify(f.dir, f.file, f.lead));
    const p = provision(f, envelope);
    assert.equal(p.rc, 0, p.stderr);
    const rows = readFileSync(join(f.root, "registry", "org-membership.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].by, "claude:lead");
    assert.equal(rows[0].ratifiedId, envelope.id);
    assert.match(rows[0].ratifiedHash, /^sha256:[0-9a-f]{64}$/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision → refuses without --ratified (exit 1, no grant)", () => {
  const f = fixture();
  try {
    const p = run(["org", "provision", "--root", f.root, "--file", f.file]);
    assert.equal(p.rc, 1);
    assert.match(p.stderr, /--ratified/);
    assert.equal(existsSync(join(f.root, "registry", "org-membership.jsonl")), false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision → refuses a non-PRINCIPAL ratifier (exit 2, no grant)", () => {
  // The grant TARGET must be registered, else the loop never reaches the gate.
  const f = fixture((root) => ({ target: registerPrincipal(root, principalKey("claude:lead")) }));
  try {
    assert.equal(f.target.rc, 0, f.target.stderr);
    const coach = principalKey("claude:coach");
    registerPrincipal(f.root, coach, { roles: ["CONDUCTOR"] });
    // `coach ratify` is locked to PRINCIPAL: the role is not a caller choice.
    const forced = run(["coach", "ratify", "--file", f.file, "--as", coach.instance,
      "--role", "EXECUTIF", "--private-key", writeKey(f.dir, coach)]);
    assert.equal(forced.rc, 1);
    assert.match(forced.stderr, /must be PRINCIPAL/);
    // A hand-signed CONDUCTOR ratification is refused by the store gate too.
    const forged = signEnvelope(ratifiedEnvelope({ instance: coach.instance, role: "CONDUCTOR", scope: "org:acme" }),
      { by: coach.instance, privateKeyPem: coach.privatePem });
    const p = provision(f, forged);
    assert.equal(p.rc, 2);
    assert.match(p.stderr, /not-principal/);
    assert.equal(existsSync(join(f.root, "registry", "org-membership.jsonl")), false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision → refuses an unsigned, revoked or drifted ratification (exit 2 or 1)", () => {
  const f = fixture((root) => ({ lead: principalKey() }));
  try {
    registerPrincipal(f.root, f.lead);
    // (a) structurally valid but unsigned
    const a = provision(f, ratifiedEnvelope({ instance: f.lead.instance, role: "PRINCIPAL", scope: "org:acme" }));
    assert.equal(a.rc, 2);
    assert.match(a.stderr, /unsigned/);

    // (b) correctly signed, but the signer's key has since been revoked
    const envelope = JSON.parse(ratify(f.dir, f.file, f.lead));
    const pubPath = join(f.dir, "lead.pub.pem");
    writeFileSync(pubPath, f.lead.publicPem, "utf8");
    assert.equal(run(["keys", "revoke", "--root", f.root, "--instance", f.lead.instance, "--public-key", pubPath]).rc, 0);
    const b = provision(f, envelope);
    assert.equal(b.rc, 2);
    assert.match(b.stderr, /unsigned/);

    // (c) --file drifted away from the ratified manifest
    writeFileSync(f.file, PROVISION.replace("org:acme/ops", "org:acme/other"), "utf8");
    const c = provision(f, envelope);
    assert.equal(c.rc, 1);
    assert.match(c.stderr, /drift/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("grantOrgMembership → unsigned call throws (fail-closed, S2)", async () => {
  const f = fixture((root) => ({ lead: registerPrincipal(root, principalKey()) }));
  try {
    assert.equal(f.lead.rc, 0, f.lead.stderr);
    const { createLocalStore } = await import("../dist/runtime/local-files/index.js");
    const store = createLocalStore({ root: f.root });
    assert.throws(
      () => store.grantOrgMembership({ instance: "claude:lead", role: "PRINCIPAL", scope: "org:acme", at: new Date().toISOString() }, undefined),
      /org-membership-unsigned/
    );
    assert.deepEqual(store.listOrgMembership(), []);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("discover --scope reflects a provisioned grant (effective-view gating)", () => {
  const dir = mkdtempSync(join(tmpdir(), "h2a-org-"));
  const file = join(dir, "provision.h2a.yaml");
  const root = join(dir, ".h2a");
  writeFileSync(file, PROVISION, "utf8"); // claude:lead declared in org:acme + org:acme/ops
  try {
    run(["init", "--root", root]);
    const lead = principalKey();
    registerPrincipal(root, lead);

    // before provisioning: not a member of org:acme/ops
    const before = JSON.parse(run(["discover", "--root", root, "--scope", "org:acme/ops"]).stdout);
    assert.equal(before.length, 0);

    writeFileSync(join(dir, "ratified.json"), ratify(dir, file, lead), "utf8");
    run(["org", "provision", "--root", root, "--file", file, "--ratified", join(dir, "ratified.json")]);

    // after provisioning: the grant makes it discoverable in the granted scope
    const after = JSON.parse(run(["discover", "--root", root, "--scope", "org:acme/ops"]).stdout);
    assert.equal(after.length, 1);
    assert.equal(after[0].instance, "claude:lead");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coach propose --deliver drops the org-proposal into declared inboxes", () => {
  const { dir, file } = writeManifest(VALID);
  const root = join(dir, ".h2a");
  try {
    run(["init", "--root", root]);
    const r = run(["coach", "propose", "--root", root, "--file", file, "--as", "claude:coach", "--deliver"]);
    assert.equal(r.rc, 0, r.stderr);
    // each declared instance received the proposal in its inbox
    const inbox = JSON.parse(run(["inbox", "read", "--root", root, "--instance", "codex:dev-1"]).stdout);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].body.kind, "org-proposal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coach ratify → PRINCIPAL-signed org-ratified envelope, signature verifies", () => {
  const { dir, file } = writeManifest(VALID);
  const keyPath = join(dir, "principal.pkcs8.pem");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }).toString(), "utf8");
  const publicPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  try {
    const r = run(["coach", "ratify", "--file", file, "--as", "claude:lead", "--private-key", keyPath]);
    assert.equal(r.rc, 0, r.stderr);
    const env = JSON.parse(r.stdout);
    assert.equal(env.type, "event");
    assert.equal(env.body.kind, "org-ratified");
    assert.equal(env.actor.instance, "claude:lead");
    assert.equal(env.actor.role, "PRINCIPAL"); // default ratifier role
    assert.equal(env.signatures.length, 1, "ratified envelope must carry one signature");
    // the signature verifies against the signer's public key
    assert.equal(verifyEnvelopeSignature(env, publicPem, { by: "claude:lead" }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coach ratify → requires --private-key (exit 1)", () => {
  const { dir, file } = writeManifest(VALID);
  try {
    const r = run(["coach", "ratify", "--file", file, "--as", "claude:lead"]);
    assert.equal(r.rc, 1);
    assert.match(r.stderr, /--private-key/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coach propose → --as is required (exit 1)", () => {
  const { dir, file } = writeManifest(VALID);
  try {
    const r = run(["coach", "propose", "--file", file]);
    assert.equal(r.rc, 1);
    assert.match(r.stderr, /--as <coach-instance> is required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coach propose → refuses an invalid manifest (exit 1)", () => {
  const { dir, file } = writeManifest(NO_PRINCIPAL);
  try {
    const r = run(["coach", "propose", "--file", file, "--as", "claude:coach"]);
    assert.equal(r.rc, 1);
    assert.match(r.stderr, /refusing to propose an invalid org/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coach propose → rejects a non-canonical role (exit 1)", () => {
  const { dir, file } = writeManifest(VALID);
  try {
    const r = run(["coach", "propose", "--file", file, "--as", "x", "--role", "BOSS"]);
    assert.equal(r.rc, 1);
    assert.match(r.stderr, /--role must be one of/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S2 review BLOCK 1/2 — authority, offboard and active keys MUST be resolved on
// ONE coherent registration record. A registration is identified by its `id`
// (first row wins); `instance` is an attribute of that same row. A row whose
// `instance` names one registration must never lend its keys or roles to
// another, and an offboard/revocation recorded against either name must apply
// to the same row.
// ---------------------------------------------------------------------------

/** Register a raw registration row (bypassing the `registerPrincipal` shape). */
function registerRaw(root, row) {
  return run(["register", "--root", root, "--json", JSON.stringify({
    capabilities: [], endpoints: [], acceptedPolicies: [],
    createdAt: "2026-05-29T00:00:00.000Z", ...row
  })]);
}

/** A hand-signed `org-ratified` envelope for `manifest`, by `key`. */
function signRatification(key, manifest, id = `org-${key.instance.replace(/[^a-z0-9]+/gi, "-")}`) {
  return signEnvelope(
    {
      id, protocol: "sentropic.h2a", version: "0.1.0", type: "event",
      actor: { instance: key.instance, role: "PRINCIPAL", scope: manifest.scope },
      body: { kind: "org-ratified", manifest },
      createdAt: "2026-05-29T00:00:00.000Z"
    },
    { by: key.instance, privateKeyPem: key.privatePem }
  );
}

const EVE_MANIFEST = {
  scope: "org:acme",
  instances: [
    { instance: "claude:lead", role: "PRINCIPAL", scopes: ["org:acme", "org:acme/ops"] },
    { instance: "eve", role: "CONTROL", scopes: ["org:acme"] }
  ]
};

test("org provision → refuses a ratification signed by an OFFBOARDED principal (BLOCK 1)", () => {
  const f = fixture((root) => ({ lead: principalKey() }));
  try {
    assert.equal(registerPrincipal(f.root, f.lead).rc, 0);
    // The ratified envelope is minted while the principal still holds the key,
    // then the principal is offboarded: the tombstone lands under its `id`.
    const envelope = JSON.parse(ratify(f.dir, f.file, f.lead));
    assert.equal(run(["nhi", "offboard", "--root", f.root, "--instance", f.lead.instance, "--reason", "gone"]).rc, 0);
    const p = provision(f, envelope);
    assert.equal(p.rc, 2, p.stdout);
    assert.match(p.stderr, /signer-offboarded/);
    assert.equal(existsSync(join(f.root, "registry", "org-membership.jsonl")), false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision → refuses a FORGED key lent across registrations (BLOCK 2)", () => {
  // An AGENTS row whose `id` is another registration's `instance` carries Eve's
  // key; the genuine PRINCIPAL row declares `id: reg-lead`. Resolving authority
  // and active keys on different rows lets Eve sign as PRINCIPAL.
  const f = fixture();
  try {
    const eve = principalKey("eve");
    assert.equal(registerRaw(f.root, {
      id: "claude:lead", instance: "eve", roles: ["AGENTS"], scopes: ["org:acme"],
      publicKeys: [eve.publicPem]
    }).rc, 0);
    assert.equal(registerRaw(f.root, {
      id: "reg-lead", instance: "claude:lead", roles: ["PRINCIPAL"], scopes: ["org:acme"],
      publicKeys: []
    }).rc, 0);
    const p = provisionOnly(f, signRatification(eve, EVE_MANIFEST));
    assert.equal(p.rc, 2, p.stdout);
    assert.match(p.stderr, /org-ratification-refused: (not-principal|unsigned|registry-ambiguous)/);
    assert.equal(existsSync(join(f.root, "registry", "org-membership.jsonl")), false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision → refuses an ambiguous registry claiming one instance twice (fail-closed)", () => {
  // Two rows claim the same live `instance`: which one bears authority is
  // undecidable, so the registry is refused rather than resolved arbitrarily.
  const f = fixture();
  try {
    const lead = principalKey();
    const eve = principalKey("eve");
    assert.equal(registerRaw(f.root, {
      id: "reg-lead-a", instance: "claude:lead", roles: ["PRINCIPAL"], scopes: ["org:acme"],
      publicKeys: [lead.publicPem]
    }).rc, 0);
    assert.equal(registerRaw(f.root, {
      id: "reg-lead-b", instance: "claude:lead", roles: ["AGENTS"], scopes: ["org:acme"],
      publicKeys: [eve.publicPem]
    }).rc, 0);
    const p = provisionOnly(f, signRatification(eve, EVE_MANIFEST));
    assert.equal(p.rc, 2, p.stdout);
    assert.match(p.stderr, /org-ratification-refused: (registry-ambiguous|signer-unregistered|not-principal)/);
    assert.equal(existsSync(join(f.root, "registry", "org-membership.jsonl")), false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision → a revoked PRINCIPAL key is refused (no grant)", () => {
  const f = fixture((root) => ({ lead: principalKey() }));
  try {
    assert.equal(registerPrincipal(f.root, f.lead).rc, 0);
    const envelope = JSON.parse(ratify(f.dir, f.file, f.lead));
    const pubPath = join(f.dir, "lead.pub.pem");
    writeFileSync(pubPath, f.lead.publicPem, "utf8");
    assert.equal(run(["keys", "revoke", "--root", f.root, "--instance", f.lead.instance, "--public-key", pubPath]).rc, 0);
    const p = provision(f, envelope);
    assert.equal(p.rc, 2, p.stdout);
    assert.equal(existsSync(join(f.root, "registry", "org-membership.jsonl")), false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision → a no-op (all pending/unchanged) still verifies --ratified", () => {
  // Everything is already in sync, so the loop never reaches the store gate:
  // an invalid ratification must still be refused, not exit 0.
  const f = fixture((root) => ({ lead: principalKey() }));
  try {
    assert.equal(registerPrincipal(f.root, f.lead, { scopes: ["org:acme", "org:acme/ops"] }).rc, 0);
    const unsigned = ratifiedEnvelope({ instance: f.lead.instance, role: "PRINCIPAL", scope: "org:acme" });
    const p = provision(f, unsigned);
    assert.equal(p.rc, 2, p.stdout);
    assert.match(p.stderr, /unsigned|not-|refused/);
    // and a missing --ratified stays exit 1
    const missing = run(["org", "provision", "--root", f.root]);
    assert.equal(missing.rc, 1);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision → refuses an unreadable --ratified path (typed I/O refusal)", () => {
  const f = fixture((root) => ({ lead: principalKey() }));
  try {
    assert.equal(registerPrincipal(f.root, f.lead).rc, 0);
    // `@` forces the file interpretation: a plain path is also a legal inline
    // JSON payload, so only the prefix distinguishes "read this file" from "this
    // is the envelope".
    const p = run(["org", "provision", "--root", f.root, "--ratified", `@${join(f.root, "absent.json")}`]);
    assert.equal(p.rc, 3, p.stdout);
    assert.match(p.stderr, /cannot read --ratified/);
    assert.equal(existsSync(join(f.root, "registry", "org-membership.jsonl")), false);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision replay → a consumed ratification is refused for a different grant set", () => {
  const f = fixture((root) => ({ lead: principalKey() }));
  try {
    assert.equal(registerPrincipal(f.root, f.lead).rc, 0);
    assert.equal(registerRaw(f.root, { id: "dev", instance: "codex:dev-1", roles: ["AGENTS"], scopes: ["org:acme"], publicKeys: [] }).rc, 0);
    const restrictive = {
      scope: "org:acme",
      instances: [
        { instance: "claude:lead", role: "PRINCIPAL", scopes: ["org:acme", "org:acme/ops"] },
        { instance: "codex:dev-1", role: "AGENTS", scopes: ["org:acme"] }
      ]
    };
    const wider = {
      scope: "org:acme",
      instances: [
        { instance: "claude:lead", role: "PRINCIPAL", scopes: ["org:acme", "org:acme/ops"] },
        { instance: "codex:dev-1", role: "CONTROL", scopes: ["org:acme"] }
      ]
    };
    // The PRINCIPAL ratifies the RESTRICTIVE manifest (AGENTS, not CONTROL)...
    const consumed = signRatification(f.lead, restrictive, "org-replay");
    const firstRun = provisionOnly(f, consumed);
    assert.equal(firstRun.rc, 0, firstRun.stderr);
    const path = join(f.root, "registry", "org-membership.jsonl");
    const before = readFileSync(path, "utf8");
    // ...so replaying its ratifiedId for a WIDER grant set is refused.
    const replay = provisionOnly(f, signRatification(f.lead, wider, "org-replay"));
    assert.equal(replay.rc, 2, replay.stdout);
    assert.match(replay.stderr, /replay/);
    assert.equal(readFileSync(path, "utf8"), before, "no grant appended on replay");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("org provision replay → the identical manifest under the same ratifiedId is a no-op", () => {
  const f = fixture((root) => ({ lead: principalKey() }));
  try {
    assert.equal(registerPrincipal(f.root, f.lead).rc, 0);
    assert.equal(registerRaw(f.root, { id: "dev", instance: "codex:dev-1", roles: ["AGENTS"], scopes: ["org:acme"], publicKeys: [] }).rc, 0);
    const manifest = {
      scope: "org:acme",
      instances: [
        { instance: "claude:lead", role: "PRINCIPAL", scopes: ["org:acme", "org:acme/ops"] },
        { instance: "codex:dev-1", role: "CONTROL", scopes: ["org:acme"] }
      ]
    };
    const consumed = signRatification(f.lead, manifest, "org-idem");
    const firstRun = provisionOnly(f, consumed);
    assert.equal(firstRun.rc, 0, firstRun.stderr);
    const path = join(f.root, "registry", "org-membership.jsonl");
    const first = readFileSync(path, "utf8");
    const again = provisionOnly(f, consumed);
    assert.equal(again.rc, 0, again.stderr);
    assert.equal(readFileSync(path, "utf8"), first, "no duplicate grant row");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

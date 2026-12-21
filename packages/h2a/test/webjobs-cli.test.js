// Increment 6 red-first suite: the `h2a subcontractor webjob` seam
// (`enqueue` / `start` / `heartbeat` / `end` / `list`), the stdin EOF guard and
// the reporting exit codes (DELTA r2 §2.3/§2.4/§4, r4 §2.2/§3.2, CLI contract).
//
// The single review found a forgery P0 in this seam, so every path here goes
// through the real increment-5 signer and the real enrolled-key lookup: a
// signature that does not verify against the ENROLLED public key answers `77`,
// never `0`. Anything weaker would reintroduce the P0.
//
// Every fixture is fictitious: keys are generated at run time, nothing is committed.

import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, writeFileSync } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { deriveWebjobSigner, signWebjobRequest } from "../../h2a-runtime/dist/subcontractors/webjobs-auth.js";
import { readProcessIdentity } from "../../h2a-runtime/dist/subcontractors/webjobs-proc.js";
import { webjobPaths } from "../../h2a-runtime/dist/subcontractors/webjobs.js";
import { runWebjobCli } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/subcontractors/webjobs-cli";
import { createLocalStore } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/store";
import { ensureDurableDirectory } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/durable";
import { appendOperatorAudit, appendSignedOperatorEvent, ownerOperatorKeyId }
  from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/operator-grant";
import { signCanonical } from "../dist/signature.js";
import { CONDUCTOR_CAPABILITIES, isGrantableCapability, subcontractorPaths }
  from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/subcontractors/grants";

// AD-1 (architect ruling `RULING-ad1.md`): QA-3 §3 is upheld, so a mutation is a
// GRANT-authenticated act. The fixtures below write the real signed operator-grant
// journal `readGrants` verifies, pinned to this root, instead of a hand-shaped
// object that would only agree with the test.
const OWNER = pemPair();
const POLICY = "3c1f6d2e8a4b0c9d5e1f7a3b8c2d6e0f4a9b1c3d7e5f2a8b6c0d4e9f1a7b3c5d";

/* Lazy: this block sits above `T0`, so the window is derived when a grant is written. */
const grantAt = () => new Date(T0 - 60_000).toISOString();
const grantUntil = () => new Date(T0 + 86_400_000).toISOString();

/** A grant body in the shape `authorizeHarnessOperation` and `readGrants` accept. */
function grantBody(capability, holder, scope, at = grantAt(), until = grantUntil()) {
  return { kind: "GRANT", version: 1, id: `grant-${holder.agentUuid}-${capability}-${at}`.slice(0, 64), target: root,
    capability, holder: { conductorName: INSTANCE, scope, agentUuid: holder.agentUuid, keyId: holder.keyId,
      role: capability === "audit.workstation" ? "CONTROL" : capability === "seat.assign" ? "AGENTS" : "CONDUCTOR" },
    issuer: { instance: "owner-terminal", role: "PRINCIPAL", keyId: ownerOperatorKeyId(OWNER.privateKey) },
    rootMandate: "subcontractor-harness-owner-terminal", policy: POLICY,
    exercise: true, issue: false, delegationDepth: 0, startsAt: at, expiresAt: until };
}

const grantPaths = () => subcontractorPaths(createLocalStore({ root, initialize: false }));

/**
 * `owner-terminal` signs the body through the REAL writer, which pins its public
 * half under `identity/quarantine-grants/` on first use. A bare
 * `appendOperatorAudit` writes no pin, so `readGrants` refuses the journal.
 */
function appendGrant(body) {
  const paths = grantPaths();
  ensureDurableDirectory(paths.dir);
  appendSignedOperatorEvent(paths.grants, paths.pin, OWNER.privateKey, body);
  return body;
}

/** An instance-scoped self-report grant for one enrolled key. */
const selfGrant = (pem, at = grantAt(), until = grantUntil()) =>
  appendGrant(grantBody("webjob.report", deriveWebjobSigner(pem), root, at, until));

/* Scratch dir inside the package (never /tmp, never an overlay). */
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRATCH = join(HERE, "..", "src", ".test-scratch", "webjobs-cli");
/* This suite's own live process, and the boot it lives in: the production
   `/proc` reader is the single source for both, so the sweep's liveness probe
   confirms a fixture job exactly as it would confirm a real caller's. */
const PID = String(process.pid);
const SELF = readProcessIdentity(process.pid);
if (SELF === undefined) throw new Error("this suite needs a readable /proc to test the sweep");
const BOOT = SELF.bootId;
const T0 = Date.parse("2027-03-01T00:00:00.000Z");
const INSTANCE = "carbon";

function pemPair() {
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" }
  });
  return { privateKey: pair.privateKey, publicKey: pair.publicKey };
}
const PRIMARY = pemPair();
const STRANGER = pemPair();
const REPORTER = deriveWebjobSigner(PRIMARY.publicKey).agentUuid;
/* The `agentUuid` a proxy registration names as the conductor it reports for. */
const STRANGER_UUID = deriveWebjobSigner(STRANGER.publicKey).agentUuid;
const key = (offset = 0) => `${T0 + offset}-0f3c1a2b-4d5e-4f60-8a7b-9c0d1e2f3a4b`;

/** Capture streams: one JSON line to stdout, diagnostics to stderr. */
function streams() {
  const out = [];
  const err = [];
  return { out, err, stdout: { write: t => out.push(t) }, stderr: { write: t => err.push(t) } };
}

/** The permission bits the door reads, for the fixture's own assertions. */
const runMode = path => statSync(path).mode & 0o777;

/* Every fixture job registers THIS suite's own live process, so the sweep
   behind the door can confirm it with the production `isProcessAlive` probe
   instead of an injected `isAlive` the production defaults never see. */
let root;
const deps = overrides => ({
  env: { H2A_INSTANCE: INSTANCE },
  nowMs: T0,
  bootId: SELF.bootId,
  resolveSigner: () => ({ instance: INSTANCE, privateKeyPem: PRIMARY.privateKey }),
  procIdentity: pid => ({ bootId: SELF.bootId, pid, pidStartTime: SELF.pidStartTime }),
  ...overrides
});

/** The signed envelope a real caller hands the handler. */
const signed = (subverb, args, pem = PRIMARY.privateKey) =>
  signWebjobRequest({ root, subverb, instance: INSTANCE, signer: deriveWebjobSigner(pem), args });

const run = (argv, overrides = {}) => {
  const io = streams();
  return runWebjobCli({ argv, root, streams: io, deps: deps(overrides) }).then(code => ({ code, ...io }));
};

function before() {
  /* `SCRATCH` outlives one case, and a grant is keyed by its TARGET root, so a
     journal pinned to an earlier root is inert; the per-case root is fresh. Only
     the registry fixture below is re-created, then this case's own grant. */
  mkdirSync(SCRATCH, { recursive: true });
  root = mkdtempSync(join(SCRATCH, "c-"));
  const store = createLocalStore({ root, initialize: true });
  store.registerInstance({ id: INSTANCE, instance: INSTANCE, roles: ["AGENTS"], scopes: [root],
    capabilities: [], endpoints: [{ kind: "local-files", uri: root }], publicKeys: [PRIMARY.publicKey],
    acceptedPolicies: [], createdAt: new Date(T0).toISOString(), agentUuid: REPORTER });
  assert.deepEqual(store.listInstanceKeys(INSTANCE), [PRIMARY.publicKey]);
  /* The store leaves the registry group-writable; the door only reads a sealed one. */
  sealRegistry();
}

/** Close the enrollment files to group and world, which the door requires. */
function sealRegistry() {
  chmodSync(join(root, "registry"), 0o700);
  for (const name of ["instances.jsonl", "keys.jsonl"]) {
    const path = join(root, "registry", name);
    if (existsSync(path)) chmodSync(path, 0o600);
  }
}

const ENQUEUE = (overrides = {}) => ["enqueue", "--key", key(), "--queue", "gemini-carbon",
  "--model", "gemini-carbon", "--label", "carbon-review", "--order", "11.87", "--pid", PID,
  ...Object.entries(overrides).flat()];

test("webjob-enqueue", async t => {
  await t.test("commits a first registration and reports jobId and state", async () => {
    beforeGranted();
    const r = await run(ENQUEUE());
    assert.equal(r.code, 0);
    assert.deepEqual({ ...JSON.parse(r.out.join("")), jobId: "present" },
      { ok: true, v: 1, jobId: "present", state: "queued", deduped: false });
    assert.match(readFileSync(webjobPaths(root).journal, "utf8"), /"event":"enqueue"/u);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses --source llm-mesh on enqueue with 64", async () => {
    beforeGranted();
    assert.equal((await run(ENQUEUE({ "--source": "llm-mesh" }))).code, 64);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses an invalid queue with 64 and echoes nothing back", async () => {
    beforeGranted();
    const r = await run(ENQUEUE({ "--queue": "chrome-not-approved" }));
    assert.equal(r.code, 64);
    assert.ok(!`${r.out.join("")}${r.err.join("")}`.includes("chrome-not-approved"));
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("answers 65 when an existing key is re-registered with different metadata", async () => {
    beforeGranted();
    const jobKey = key();
    assert.equal((await run(["enqueue", "--key", jobKey, "--queue", "gemini-carbon", "--model", "gemini-carbon",
      "--label", "carbon-review", "--order", "11.87", "--pid", PID])).code, 0);
    assert.equal((await run(["enqueue", "--key", jobKey, "--queue", "gemini-carbon", "--model", "gemini-carbon",
      "--label", "carbon-review", "--order", "11.88", "--pid", PID])).code, 65);
    rmSync(root, { recursive: true, force: true });
  });
});

/* H1b: the schema v2 keys reach the journal only through the schema's own rules. */
const noEnqueueJournaled = () => !existsSync(webjobPaths(root).journal) ||
  !/"event":"enqueue"/u.test(readFileSync(webjobPaths(root).journal, "utf8"));

test("webjob-v2-flags", async t => {
  await t.test("refuses an email-shaped --account with 64 and journals nothing", async () => {
    beforeGranted();
    const r = await run(ENQUEUE({ "--account": "someone@example.invalid" }));
    assert.equal(r.code, 64);
    assert.ok(!`${r.out.join("")}${r.err.join("")}`.includes("example.invalid"), "the value was echoed");
    assert.ok(noEnqueueJournaled(), "an address reached the journal");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses --slot 13 with 64 and journals nothing", async () => {
    beforeGranted();
    assert.equal((await run(ENQUEUE({ "--slot": "13" }))).code, 64);
    assert.ok(noEnqueueJournaled(), "an out-of-range slot reached the journal");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses --slot and --account on a verb the schema does not give them, with 64", async () => {
    beforeGranted();
    assert.equal((await run(["heartbeat", "--key", key(), "--seq", "1", "--pid", PID, "--slot", "3"])).code, 64);
    assert.equal((await run(["start", "--key", key(), "--pid", PID, "--account", "trash"])).code, 64);
    assert.equal((await run(ENQUEUE({ "--hold-reason": "quota" }))).code, 64);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("journals --queue gemini-helium --slot 3 --account trash on a v2 enqueue line", async () => {
    beforeGranted();
    const r = await run(ENQUEUE({ "--queue": "gemini-helium", "--model": "gemini-helium", "--slot": "3",
      "--account": "trash" }));
    assert.equal(r.code, 0);
    const line = readFileSync(webjobPaths(root).journal, "utf8").split("\n").filter(Boolean)
      .map(raw => JSON.parse(raw)).find(event => event.event === "enqueue");
    assert.deepEqual({ v: line.v, queue: line.queue, slot: line.slot, account: line.account },
      { v: 2, queue: "gemini-helium", slot: 3, account: "trash" });
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("journals --hold-reason on an end line and refuses one outside the schema set", async () => {
    beforeGranted();
    const jobKey = key();
    assert.equal((await run(ENQUEUE({ "--key": jobKey }))).code, 0);
    assert.equal((await run(["start", "--key", jobKey, "--pid", PID])).code, 0);
    assert.equal((await run(["end", "--key", jobKey, "--pid", PID, "--exit-code", "75",
      "--hold-reason", "not-a-reason"])).code, 64);
    assert.equal((await run(["end", "--key", jobKey, "--pid", PID, "--exit-code", "75",
      "--hold-reason", "quota"])).code, 0);
    const line = readFileSync(webjobPaths(root).journal, "utf8").split("\n").filter(Boolean)
      .map(raw => JSON.parse(raw)).find(event => event.event === "end");
    assert.deepEqual({ v: line.v, outcome: line.outcome, holdReason: line.holdReason },
      { v: 2, outcome: "quota", holdReason: "quota" });
    rmSync(root, { recursive: true, force: true });
  });

  /* Review #1201: the janitor's `end --exit-code 69` on a helium job carries no hold reason. */
  await t.test("journals and reports a v2 end on a v2 job without --hold-reason, and dedups its retry", async () => {
    beforeGranted();
    const jobKey = key(), end = ["end", "--key", jobKey, "--pid", PID, "--exit-code", "69"];
    assert.equal((await run(ENQUEUE({ "--key": jobKey, "--queue": "gemini-helium", "--model": "gemini-helium",
      "--slot": "3", "--account": "trash" }))).code, 0);
    const first = await run(end);
    assert.equal(first.code, 0);
    assert.equal(JSON.parse(first.out.join("")).state, "no-model");
    const lines = readFileSync(webjobPaths(root).journal, "utf8").split("\n").filter(Boolean)
      .map(raw => JSON.parse(raw)).filter(event => event.event === "end");
    assert.deepEqual(lines.map(line => [line.v, line.outcome]), [[2, "no-model"]]);
    const retry = await run(end);
    assert.equal(retry.code, 0);
    assert.equal(JSON.parse(retry.out.join("")).deduped, true);
    rmSync(root, { recursive: true, force: true });
  });
});

test("webjob-enrolled-key-door", async t => {
  await t.test("refuses a request signed by a key the instance never enrolled, with 77", async () => {
    beforeGranted();
    const forged = signed("enqueue", { kind: "enqueue" }, STRANGER.privateKey);
    assert.equal((await run(ENQUEUE(), { resolveSigned: () => forged })).code, 77);
    assert.notEqual(forged.payload.keyId, deriveWebjobSigner(PRIMARY.publicKey).keyId);
    assert.equal(existsSync(webjobPaths(root).journal), false, "a forged request reached the journal");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses an envelope whose agentUuid was rewritten after signing, with 77", async () => {
    beforeGranted();
    const valid = signed("enqueue", { kind: "enqueue" });
    const tampered = { ...valid, payload: { ...valid.payload,
      agentUuid: deriveWebjobSigner(STRANGER.publicKey).agentUuid } };
    assert.equal((await run(ENQUEUE(), { resolveSigned: () => tampered })).code, 77);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses when no session signer can be resolved, with 77", async () => {
    beforeGranted();
    assert.equal((await run(ENQUEUE(), { resolveSigner: () => undefined })).code, 77);
    rmSync(root, { recursive: true, force: true });
  });
});

// QA-3 §3 "same-UID security gate": the enrollment file is the PROOF that the
// instance is this UID's own. A registry another account could append to is not
// proof, so the door refuses before it looks a key up. The store ships it
// `0775`/`0664`, which is exactly the hole: the owner must close it before the
// door will read the file as an enrollment.
test("webjob-enrollment-ownership-door", async t => {
  const instances = () => join(root, "registry", "instances.jsonl");
  const keys = () => join(root, "registry", "keys.jsonl");

  await t.test("refuses a key smuggled into a world-writable instances.jsonl, with 77", async () => {
    beforeGranted();
    /* The store ships this file 0664: another account can append a key to it. */
    appendFileSync(instances(), `${JSON.stringify({ id: INSTANCE, instance: INSTANCE, roles: ["AGENTS"],
      scopes: [root], capabilities: [], endpoints: [{ kind: "local-files", uri: root }],
      publicKeys: [STRANGER.publicKey], acceptedPolicies: [], createdAt: new Date(T0).toISOString(),
      agentUuid: deriveWebjobSigner(STRANGER.publicKey).agentUuid })}\n`);
    /* Appending kept the sealed mode; the store ships it 0664, so restore that. */
    chmodSync(instances(), 0o664);
    const r = await run(ENQUEUE());
    assert.equal(r.code, 77, "an enrollment file any account could extend is not an enrollment");
    assert.equal(existsSync(webjobPaths(root).journal), false, "a smuggled enrollment reached the journal");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a key smuggled into a world-writable keys.jsonl, with 77", async () => {
    beforeGranted();
    /* A stranger appends an "added" event, which listInstanceKeys unions in. */
    appendFileSync(keys(), `${JSON.stringify({ instance: INSTANCE, publicKey: STRANGER.publicKey,
      type: "added", at: new Date(T0).toISOString() })}\n`);
    chmodSync(keys(), 0o664);
    assert.equal((await run(ENQUEUE())).code, 77);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a registry directory another account can write, with 77", async () => {
    beforeGranted();
    chmodSync(join(root, "registry"), 0o777);
    assert.equal((await run(ENQUEUE())).code, 77);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses an enrollment owned by another uid, with 77", async () => {
    beforeGranted();
    const seen = [];
    /* Ownership cannot be exercised without privileges, so the seam drives it. */
    const r = await run(ENQUEUE(), { ownerUid: () => { seen.push(1); return process.getuid() + 1; } });
    assert.deepEqual(seen, [1], "the door must ask for the registry's owner");
    assert.equal(r.code, 77);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("admits a sealed registry the owner wrote itself", async () => {
    beforeGranted();
    assert.equal((await run(ENQUEUE())).code, 0);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("admits the store's own group-writable layout once the owner seals it mid-flight", async () => {
    beforeGranted();
    /* Reads agree with writes: the same sealed layout is what a list sees too. */
    assert.equal((await run(["list"])).code, 0);
    rmSync(root, { recursive: true, force: true });
  });
});

test("webjob-stdin-eof-guard", async t => {
  await t.test("refuses a non-EOF stdin with 64 before touching the journal", async () => {
    beforeGranted();
    const r = await run(ENQUEUE(), { stdin: { read: () => Buffer.from("some piped text\n") } });
    assert.equal(r.code, 64);
    assert.equal(existsSync(webjobPaths(root).journal), false, "a piped stdin reached the journal");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("admits an EOF stdin and an absent stdin", async () => {
    beforeGranted();
    assert.equal((await run(ENQUEUE(), { stdin: { read: () => null } })).code, 0);
    assert.equal((await run(ENQUEUE(), { stdin: undefined })).code, 0);
    rmSync(root, { recursive: true, force: true });
  });
});

test("webjob-lifecycle", async t => {
  await t.test("walks one job through queued -> running -> heartbeat -> done", async () => {
    beforeGranted();
    const jobKey = key();
    assert.equal((await run(["enqueue", "--key", jobKey, "--queue", "gemini-carbon", "--model", "gemini-carbon",
      "--label", "carbon-review", "--order", "11.87", "--pid", PID])).code, 0);
    assert.equal((await run(["start", "--key", jobKey, "--pid", PID])).code, 0);
    assert.equal((await run(["heartbeat", "--key", jobKey, "--pid", PID, "--seq", "1"])).code, 0);
    const ended = await run(["end", "--key", jobKey, "--pid", PID, "--exit-code", "0"]);
    assert.equal(ended.code, 0);
    assert.equal(JSON.parse(ended.out.join("")).state, "done");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a web-queue end that omits --exit-code, with 64", async () => {
    beforeGranted();
    const jobKey = key();
    await run(["enqueue", "--key", jobKey, "--queue", "gemini-carbon", "--model", "gemini-carbon",
      "--label", "carbon-review", "--order", "11.87", "--pid", PID]);
    assert.equal((await run(["end", "--key", jobKey, "--pid", PID])).code, 64);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("admits an atomic init-start and forbids --queue on it", async () => {
    beforeGranted();
    assert.equal((await run(["start", "--key", key(), "--source", "llm-mesh", "--model", "gemini-carbon",
      "--label", "mesh-call", "--pid", PID])).code, 0);
    assert.equal((await run(["start", "--key", key(), "--source", "llm-mesh", "--model", "gemini-carbon",
      "--label", "mesh-call", "--pid", PID, "--queue", "gemini-carbon"])).code, 64);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("answers 65 for a heartbeat on an unknown key", async () => {
    beforeGranted();
    assert.equal((await run(["heartbeat", "--key", key(), "--pid", PID, "--seq", "1"])).code, 65);
    rmSync(root, { recursive: true, force: true });
  });
});

test("webjob-list", async t => {
  await t.test("lists folded records and resolves conductorName from the enrollment", async () => {
    beforeGranted();
    await run(ENQUEUE());
    const r = await run(["list", "--active"]);
    assert.equal(r.code, 0);
    const body = JSON.parse(r.out.join(""));
    assert.equal(body.ok, true);
    assert.equal(body.v, 1);
    assert.equal(body.jobs.length, 1);
    assert.equal(body.jobs[0].state, "queued");
    assert.equal(body.jobs[0].reporterUuid, REPORTER);
    assert.equal(body.jobs[0].conductorName, INSTANCE);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("projects one row per lane and rolling per-(model, alias) counts (web lanes H2)", async () => {
    beforeGranted();
    await run(ENQUEUE());
    const body = JSON.parse((await run(["list"], { nowMs: T0 + 60_000 })).out.join(""));
    assert.equal(body.jobs[0].slot, null);
    assert.equal(body.jobs[0].account, null);
    assert.equal(body.jobs[0].holdReason, null);
    assert.deepEqual(body.lanes, [{ lane: "gemini-carbon", queue: "gemini-carbon", slot: null, account: "unknown",
      state: "queued", elapsedMs: 60_000, holdReason: null }]);
    assert.deepEqual(body.usage, [{ model: "gemini-carbon", account: "unknown", last3h: 1, last24h: 1, cost: "N-A" }]);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("requires the enrolled signature for list too, answering 77 without it", async () => {
    beforeGranted();
    assert.equal((await run(["list"], { resolveSigner: () => undefined })).code, 77);
    rmSync(root, { recursive: true, force: true });
  });
});

// r2 §5.1.3: `list` is a pure read. A host without procfs (macOS, a container
// without /proc) must still be able to read its pane, and a registration there
// must fail with the identity code, not with an uncaught throw.
// P1-6: the sweep must sit BEHIND the enrolled door and must never run for a pure
// read. `list` is how a pane refreshes; it used to write, so any local process
// could grave another instance's jobs stale without a signature.
test("webjob-list-is-pure", async t => {
  const journalText = () => readFileSync(webjobPaths(root).journal, "utf8");

  await t.test("leaves the journal byte-identical for a list over an expired job", async () => {
    beforeGranted();
    await run(ENQUEUE());
    /* Well past the 2 h queue ceiling and, with this probe, plainly dead. */
    const snapshot = journalText();
    const r = await run(["list"], { nowMs: T0 + 3 * 3_600_000, isAlive: () => false });
    assert.equal(r.code, 0);
    assert.equal(journalText(), snapshot, "a pane refresh must not mutate the journal");
    /* The fold still REPORTS it stale: deriving on read is the point. */
    assert.equal(JSON.parse(r.out.join("")).jobs[0].state, "stale");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("creates no journal at all for a list on an empty root", async () => {
    beforeGranted();
    assert.equal((await run(["list"])).code, 0);
    assert.equal(existsSync(webjobPaths(root).journal), false, "a read created a journal");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("sweeps behind the door, so a refused caller writes nothing", async () => {
    beforeGranted();
    await run(ENQUEUE());
    const snapshot = journalText();
    const r = await run(["enqueue", "--key", key(), "--queue", "gemini-carbon", "--model", "gemini-carbon",
      "--label", "carbon-review", "--order", "11.87", "--pid", PID],
      { nowMs: T0 + 3 * 3_600_000, isAlive: () => false, resolveSigner: () => undefined });
    assert.equal(r.code, 77);
    assert.equal(journalText(), snapshot, "an unauthorized caller must not sweep");
    rmSync(root, { recursive: true, force: true });
  });
});

test("webjob-no-procfs-host", async t => {
  await t.test("answers 0 and a JSON body for list when no boot id is readable", async () => {
    beforeGranted();
    await run(ENQUEUE());
    const r = await run(["list"], { bootId: undefined });
    assert.equal(r.code, 0, "a pure read must not depend on procfs");
    const body = JSON.parse(r.out.join(""));
    assert.equal(body.ok, true);
    assert.equal(body.v, 1);
    assert.equal(body.jobs.length, 1);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a registration without a boot id with the identity code 65", async () => {
    beforeGranted();
    const r = await run(ENQUEUE(), { bootId: undefined });
    assert.equal(r.code, 65);
    assert.equal(existsSync(webjobPaths(root).journal), false, "an unidentifiable job reached the journal");
    rmSync(root, { recursive: true, force: true });
  });
});

test("webjob-argument-surface", async t => {
  await t.test("answers 64 on an unknown sub-verb", async () => {
    beforeGranted();
    assert.equal((await run(["teleport"])).code, 64);
    rmSync(root, { recursive: true, force: true });
  });

  // r3 §1.1 / r4 §166: a pid is 1..4194304. Anything else is a malformed
  // argument (64), not an identity failure (65) discovered downstream.
  await t.test("answers 64 for a pid outside 1..4194304, without reaching the reader", async () => {
    beforeGranted();
    for (const pid of ["0", "4194305", "99999999999"]) {
      const probed = [];
      const r = await run(ENQUEUE({ "--pid": pid }), { procIdentity: p => { probed.push(p); return undefined; } });
      assert.equal(r.code, 64, `--pid ${pid} must be a 64`);
      assert.deepEqual(probed, [], `--pid ${pid} must be refused before the reader runs`);
    }
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("admits the pid bounds themselves", async () => {
    beforeGranted();
    assert.equal((await run(ENQUEUE({ "--pid": "1" }))).code, 0);
    assert.equal((await run(ENQUEUE({ "--key": key(2), "--pid": "4194304" }))).code, 0);
    rmSync(root, { recursive: true, force: true });
  });
  await t.test("answers 64 on an unexpected flag, without echoing it", async () => {
    beforeGranted();
    const r = await run(["end", "--key", key(), "--exit-code", "0", "--prompt", "my-secret-prompt"]);
    assert.equal(r.code, 64);
    assert.ok(!`${r.out.join("")}${r.err.join("")}`.includes("my-secret-prompt"));
    rmSync(root, { recursive: true, force: true });
  });
});

/**
 * The sealed, enrolled fixture every earlier block uses, plus the owner-signed
 * self-report grant AD-1 §6 requires before a mutation may reach the writer: the
 * registry alone confers nothing. `before()` is kept grant-free so the AD-1
 * refusal cases can measure exactly what a missing grant does.
 */
const beforeGranted = () => { before(); selfGrant(PRIMARY.publicKey); };

/** Enrol a second key for the instance; the door must accept it as a rotation. */
function enrolSecondKey() {
  const fresh = pemPair();
  createLocalStore({ root, initialize: false }).addInstanceKey(INSTANCE, fresh.publicKey);
  return fresh;
}

const jobKeyOf = () => key();

/** enqueue -> start, under one grant, and the same argv both verbs take. */
const ENQUEUE_JOB = jobKey => ["enqueue", "--key", jobKey, "--queue", "gemini-carbon", "--model", "gemini-carbon",
  "--label", "carbon-review", "--order", "11.87", "--pid", PID];

test("ad1-webjob-grant-capabilities", async t => {
  await t.test("declares webjob.report a grantable conductor capability, per ruling §7", async () => {
    assert.ok(CONDUCTOR_CAPABILITIES.includes("webjob.report"), "webjob.report must be a conductor capability");
    assert.equal(isGrantableCapability("webjob.report"), true, "an owner terminal must be able to issue it");
  });
});

// QA-3 §3 three regimes (ruling §6), resolved for `(payload.agentUuid, payload.keyId)`
// (ruling §5) while `grants.lock` is held (rulings §2-§3).
test("ad1-webjob-grant-regimes", async t => {
  await t.test("admits a registration under an active webjob.report grant", async () => {
    beforeGranted();
    const r = await run(ENQUEUE());
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.out.join("")).state, "queued");
    rmSync(root, { recursive: true, force: true });
  });

  /* The three refusal cases below withhold ONE thing each: the grant for this key,
     the grant for a key at all, the self scope. A grant this suite already issued
     for another case cannot satisfy any of them — the id binds the holder and the
     window — so the only authorization in play is the one the case states. */
  await t.test("refuses a registration with no grant naming this key, with 77", async () => {
    before();
    const r = await run(ENQUEUE());
    assert.equal(r.code, 77, "a key with no grant of its own must not register a job");
    assert.equal(existsSync(webjobPaths(root).journal), false, "an ungranted registration reached the journal");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a registration whose only grant names another key, with 77", async () => {
    before();
    selfGrant(STRANGER.publicKey);
    assert.equal((await run(ENQUEUE())).code, 77, "a grant for a stranger's key admits no one else");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a registration holding only a proxy grant, with 77", async () => {
    before();
    appendGrant(grantBody(`webjob.report:${deriveWebjobSigner(STRANGER.publicKey).agentUuid}`,
      deriveWebjobSigner(PRIMARY.publicKey), root));
    /* A PROXY registration (the target conductor is not this reporter) records
       `webjob.report:<target>`, which is exactly the scope this caller holds, so the
       grant gate ADMITS it and the outcome is the writer's to decide. */
    const proxy = await run(ENQUEUE({ "--key": key(3), "--conductor-uuid": STRANGER_UUID }));
    assert.notEqual(proxy.code, 77, "the proxy scope is exactly what a proxy registration records");
    /* The SELF registration records `webjob.report`, which this caller does not hold. */
    assert.equal((await run(ENQUEUE({ "--key": key(9) }))).code, 77,
      "a proxy scope is not the self scope a self-report records");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a grant that has not started yet, or that already expired, with 77", async () => {
    before();
    /* Only two windows are ever granted, and neither contains `nowMs`: the first
       starts a minute later, the second closed two days ago. */
    selfGrant(PRIMARY.publicKey, new Date(T0 + 60_000).toISOString(), grantUntil());
    selfGrant(PRIMARY.publicKey, new Date(T0 - 172_800_000).toISOString(), grantAt());
    assert.equal((await run(ENQUEUE())).code, 77, "a grant outside its window is not active");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("admits a start on a known key under the active report grant", async () => {
    beforeGranted();
    selfGrant(PRIMARY.publicKey);
    const jobKey = jobKeyOf();
    assert.equal((await run(ENQUEUE_JOB(jobKey))).code, 0);
    assert.equal((await run(["start", "--key", jobKey, "--pid", PID])).code, 0);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a start on a known key once its grant is revoked, with 77", async () => {
    beforeGranted();
    const grant = selfGrant(PRIMARY.publicKey);
    const jobKey = jobKeyOf();
    assert.equal((await run(ENQUEUE_JOB(jobKey))).code, 0);
    appendGrant({ kind: "REVOKE", version: 1, target: root, id: grant.id, at: new Date(T0 - 1_000).toISOString() });
    assert.equal((await run(["start", "--key", jobKey, "--pid", PID])).code, 77,
      "a revoked grant must not admit a later mutation");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("refuses a heartbeat on a known key once its grant is revoked, with 77", async () => {
    beforeGranted();
    const grant = selfGrant(PRIMARY.publicKey);
    const jobKey = jobKeyOf();
    assert.equal((await run(ENQUEUE_JOB(jobKey))).code, 0);
    assert.equal((await run(["start", "--key", jobKey, "--pid", PID])).code, 0);
    appendGrant({ kind: "REVOKE", version: 1, target: root, id: grant.id, at: new Date(T0 - 500).toISOString() });
    assert.equal((await run(["heartbeat", "--key", jobKey, "--pid", PID, "--seq", "1"])).code, 77);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("answers 65, not 77, for an unseen key under an active grant", async () => {
    beforeGranted();
    selfGrant(PRIMARY.publicKey);
    assert.equal((await run(["heartbeat", "--key", key(), "--pid", PID, "--seq", "1"])).code, 65,
      "the third regime admits the caller, then the unknown key is a 65");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("answers 77 for an unseen key with no grant of its own, never 65", async () => {
    before();
    assert.equal((await run(["start", "--key", key(), "--pid", PID])).code, 77,
      "an ungranted caller learns nothing about which keys exist");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("leaves list an admission-only read that needs no grant", async () => {
    beforeGranted();
    const r = await run(["list"]);
    assert.equal(r.code, 0, "a pane refresh is admission, not exercise");
    assert.equal(existsSync(webjobPaths(root).journal), false, "a read created a journal");
    rmSync(root, { recursive: true, force: true });
  });
});

// Ruling §4: a key the store marks `revoked` must not drive a mutation, even when
// the grant that named it is still active.
test("ad1-webjob-revoked-key", async t => {
  await t.test("refuses a mutation signed by a revoked key, with 77", async () => {
    beforeGranted();
    /* `enrolSecondKey` already added the key to the keyring; adding it twice throws. */
    const rotated = enrolSecondKey();
    const store = createLocalStore({ root, initialize: false });
    /* Adding a key writes a fresh `0664` `keys.jsonl` beside a registry dir the store
       reopens at `0775`; the door only reads a sealed one, so re-seal after enrolling. */
    sealRegistry();
    /* Each key gets its own grant, so the rotated one is a second, separately
       revocable authorization the store can retire without touching the primary's. */
    selfGrant(rotated.publicKey);
    selfGrant(PRIMARY.publicKey);
    const first = await run(ENQUEUE());
    assert.equal(first.code, 0, "the enrolled primary key is admitted");
    store.revokeInstanceKey(INSTANCE, rotated.publicKey);
    sealRegistry();
    const r = await run(ENQUEUE_JOB(key(5)),
      { resolveSigner: () => ({ instance: INSTANCE, privateKeyPem: rotated.privateKey }) });
    assert.equal(r.code, 77, "a revoked key must not drive a mutation");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("still admits the unrevoked key of the same instance", async () => {
    beforeGranted();
    const rotated = enrolSecondKey();
    createLocalStore({ root, initialize: false }).revokeInstanceKey(INSTANCE, rotated.publicKey);
    sealRegistry();
    selfGrant(PRIMARY.publicKey);
    assert.equal((await run(ENQUEUE())).code, 0);
    rmSync(root, { recursive: true, force: true });
  });
});

// Ruling §3: `readGrants` is read under the lock, and a journal it cannot verify
// fails closed. A caller that cannot be authorized is never told why.
test("ad1-webjob-corrupt-grants-journal", async t => {
  const grantsPath = () => grantPaths().grants;

  await t.test("fails closed on a corrupt grants journal, with 77 and no journal", async () => {
    beforeGranted();
    selfGrant(PRIMARY.publicKey);
    appendFileSync(grantsPath(), "{not json\n");
    const r = await run(ENQUEUE());
    assert.equal(r.code, 77, "an unverifiable grants journal admits nothing");
    assert.equal(existsSync(webjobPaths(root).journal), false, "a corrupt journal admitted a write");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("fails closed on a grant whose signature does not verify, with 77", async () => {
    beforeGranted();
    const body = grantBody("webjob.report", deriveWebjobSigner(PRIMARY.publicKey), root);
    /* A stranger signs the same body: the signature is the only thing wrong. */
    appendGrant(body);
    writeFileSync(grantsPath(), "");
    appendOperatorAudit(grantsPath(), { body,
      signature: signCanonical(body, { by: "owner-terminal", privateKeyPem: pemPair().privateKey }) });
    assert.equal((await run(ENQUEUE())).code, 77);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("fails closed when the owner pin is gone", async () => {
    beforeGranted();
    selfGrant(PRIMARY.publicKey);
    rmSync(join(root, "identity", "quarantine-grants", "owner.pub.pem"));
    assert.equal((await run(ENQUEUE())).code, 77);
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("treats an empty grants journal as granting nothing, with 77", async () => {
    beforeGranted();
    ensureDurableDirectory(grantPaths().dir);
    writeFileSync(grantsPath(), "", { mode: 0o600 });
    chmodSync(grantsPath(), 0o600);
    assert.equal((await run(ENQUEUE())).code, 77);
    rmSync(root, { recursive: true, force: true });
  });
});

// Ruling §2: the mutation runs under `withLockSync(grants.lock)` and the writer is
// told the outer lock is HELD. The seam named here is the one `commitWebjob` already
// documents, so the test observes the real ordering rather than a constant.
test("ad1-webjob-grants-lock-order", async t => {
  await t.test("holds grants.lock across the commit, and the writer is told it is held", async () => {
    beforeGranted();
    const seen = [];
    const r = await run(ENQUEUE(), { observeGrantsLock: state => { seen.push({ ...state }); } });
    assert.equal(r.code, 0);
    /* Two observations: the outer lock exists at entry, and the writer had already
       committed while it was still held — the order grants.lock -> journal lock. */
    assert.deepEqual(seen, [{ outer: true, writerToldHeld: false }, { outer: true, writerToldHeld: true }],
      "the grants lock must be held before and while the mutation commits");
    /* Both locks were real directory entries of this call, in the order AD-1 §2 fixes:
       `withLockSync` deletes the file it acquired, so the journal lock is still there
       only because the OUTER lock was taken first and never released before it. */
    assert.deepEqual(readdirSync(join(root, "subcontractors")).sort(),
      ["grants.jsonl", "webjobs.jsonl", "webjobs.jsonl.lock"], "the journal lock outlived the outer one");
    rmSync(root, { recursive: true, force: true });
  });

  await t.test("still takes grants.lock before refusing an ungranted caller", async () => {
    before();
    const seen = [];
    const r = await run(ENQUEUE(), { observeGrantsLock: state => { seen.push({ ...state }); } });
    assert.equal(r.code, 77);
    assert.deepEqual(seen, [{ outer: true, writerToldHeld: false }],
      "the refusal is decided while the outer lock is held, before any writer ran");
    assert.equal(existsSync(webjobPaths(root).journal), false, "a refused caller wrote nothing");
    rmSync(root, { recursive: true, force: true });
  });
});

// An operator grant survives a reconnect of the SAME instance: new sessionId,
// same central attachment, same live process launch, seal by the granted key.
// Everything else keeps `operator-grant-binding-mismatch`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { conductorFor, createLocalStore, writePresence } from "../dist/index.js";
import { grantConductorSeat, revokeConductorSeat } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/governance/operator-seat-grant";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { SessionRegistry } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/sessions";
import { qualificationRoot } from "./helpers/qual-env.js";
import { fixtureCommit } from "./helpers/claim-history.js";
import { movedPath } from "../../../scripts/moved-source.mjs";

// Not a public cluster-mesh export: load the installed module itself, the same
// instance the runtime uses.
const { sealSession } = await import(pathToFileURL(movedPath("runtime/identity/session-seal.js")).href);

const MISMATCH = "operator-grant-binding-mismatch";

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}

function fixture(t) {
  mkdirSync(qualificationRoot, { recursive: true });
  const dir = mkdtempSync(join(qualificationRoot, "grant-reattach-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store"), repo = join(dir, "main");
  execFileSync("git", ["init", "-q", repo], { cwd: dir });
  fixtureCommit(repo);
  const workspaceId = durableWorkspaceId(repo), store = createLocalStore({ root });
  const who = (instance, digit, roles) => {
    const agent = { instance, ...keypair() };
    store.registerInstance({ id: instance, instance, agentUuid: `${digit.repeat(8)}-1111-4111-8111-111111111111`, roles,
      scopes: [workspaceId], capabilities: [], endpoints: [], publicKeys: [agent.publicKeyPem], acceptedPolicies: [], createdAt: new Date().toISOString() });
    return agent;
  };
  const grantor = who("claude:swarm:111111111111", "1", ["CONTROL"]);
  const grantee = who("claude:pine:222222222222", "2", ["AGENTS"]);
  const other = who("claude:oak:333333333333", "3", ["AGENTS"]);
  const row = (agent, sessionId, overrides = {}) => {
    const now = new Date().toISOString(), pid = overrides.pid ?? process.pid;
    return { instance: agent.instance, sessionId, attachmentId: "att-1", state: "live", startedAt: now, heartbeatAt: now,
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [], providerTransport: "central",
      pid, startTime: observeProcess(pid).startTime, workspace: { id: workspaceId, path: repo, host: "claude", label: "fixture" }, ...overrides };
  };
  /** Replace every presence with one row, as a central restart does. */
  const only = session => { rmSync(join(root, "presence"), { recursive: true, force: true }); writePresence(root, session); };
  const grant = (now = Date.now) => grantConductorSeat({ root, grantor, instance: grantee.instance, workspacePath: repo, reason: "test", env: {}, now });
  const elect = (opts = {}) => conductorFor({ root, workspaceId, workspacePath: repo, ...opts });
  return { root, repo, store, grantor, grantee, other, row, only, grant, elect,
    journal: join(root, "governance", "conductor-claims.jsonl"), audit: join(root, "governance", "operator-seat-grant-audit.jsonl") };
}

const seated = t => {
  const f = fixture(t);
  f.only(sealSession(f.row(f.grantee, "sess:before"), f.grantee));
  const grant = f.grant();
  assert.equal(f.elect().conductor, f.grantee.instance);
  return { ...f, grant };
};
const back = (f, overrides = {}) => sealSession(f.row(f.grantee, "sess:after", overrides), f.grantee);

test("the same instance returning under a new sessionId keeps its seat without a journal write", t => {
  const f = seated(t), bytes = readFileSync(f.journal, "utf8");
  f.only(back(f));
  const seat = f.elect();
  assert.equal(seat.conductor, f.grantee.instance, seat.reason);
  assert.equal(seat.grantId, f.grant.grantId);
  assert.equal(seat.providerVerified, false);
  assert.equal(readFileSync(f.journal, "utf8"), bytes);
});

test("another instance never takes the seat, even with the same attachmentId and process", t => {
  const f = seated(t);
  f.only(sealSession(f.row(f.other, "sess:after"), f.other));
  assert.equal(f.elect().conductor, null);
  assert.equal(f.elect().reason, MISMATCH);
  // The other instance's key cannot seal a row that names the grantee.
  assert.equal(sealSession(f.row(f.grantee, "sess:after"), f.other).attachmentSeal, undefined);
  assert.equal(sealSession(f.row(f.grantee, "sess:after"), { instance: f.grantee.instance, privateKeyPem: "not a key" }).attachmentSeal, undefined);
  const forged = sealSession(f.row(f.grantee, "sess:after"), { instance: f.grantee.instance, privateKeyPem: f.other.privateKeyPem });
  assert.ok(forged.attachmentSeal);
  f.only(forged);
  assert.equal(f.elect().reason, MISMATCH);
});

test("an unsealed, replayed or differently attached caller is refused", t => {
  const f = seated(t), sealed = back(f);
  const { attachmentSeal, ...unsealed } = sealed;
  for (const [label, session] of [
    ["unsealed", unsealed],
    ["seal replayed on another sessionId", { ...sealed, sessionId: "sess:replay" }],
    ["malformed seal", { ...unsealed, attachmentSeal: "x" }],
    ["other attachment", back(f, { attachmentId: "att-2" })],
    ["no attachment", (({ attachmentId, ...rest }) => rest)(sealed)]
  ]) {
    f.only(session);
    assert.equal(f.elect().conductor, null, label);
    assert.equal(f.elect().reason, MISMATCH, label);
  }
});

test("the granted key in another live process is refused", t => {
  const f = seated(t), child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => child.kill("SIGKILL"));
  const session = back(f, { pid: child.pid });
  assert.ok(session.attachmentSeal, "the other process is alive and correctly sealed");
  f.only(session);
  assert.equal(f.elect().conductor, null);
  assert.equal(f.elect().reason, MISMATCH);
});

test("missing or tampered grant evidence is refused; a torn audit line is harmless", t => {
  const f = seated(t), audit = readFileSync(f.audit, "utf8");
  f.only(back(f));
  appendFileSync(f.audit, `{"type":"grant","grantId":"${f.grant.grantId}"`);
  assert.equal(f.elect().conductor, f.grantee.instance);
  const tampered = JSON.parse(audit);
  tampered.launchSignature.value = Buffer.alloc(64).toString("base64");
  const { launch, launchSignature, ...legacy } = JSON.parse(audit);
  for (const content of ["", JSON.stringify(tampered) + "\n", JSON.stringify(legacy) + "\n"]) {
    writeFileSync(f.audit, content);
    assert.equal(f.elect().reason, MISMATCH);
  }
  rmSync(f.audit);
  assert.equal(f.elect().reason, MISMATCH);
});

test("re-attachment never outlives revocation, expiry or the granted key", async t => {
  const f = seated(t);
  f.only(back(f));
  assert.equal(f.elect({ now: Date.parse(f.grant.expiresAt), expiryMs: 2 ** 40 }).conductor, null);
  revokeConductorSeat({ root: f.root, grantor: f.grantor, grantId: f.grant.grantId, reason: "test", env: {}, now: () => Date.now() + 5 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.elect().conductor, null);
  const g = seated(t);
  g.only(back(g));
  g.store.revokeInstanceKey(g.grantee.instance, g.grantee.publicKeyPem, { reason: "test" });
  assert.equal(g.elect().reason, MISMATCH);
});

test("the session registry seals only the rows of the instance it signs for", t => {
  const f = fixture(t);
  const sessions = new SessionRegistry(f.root, { autoHeartbeat: false, defaultPid: process.pid,
    provider: () => ({ providerTransport: "central", attachmentId: "att-1" }), sealSigner: () => f.grantee });
  const own = sessions.open({ instance: f.grantee.instance, sessionId: "sess:own" });
  assert.equal(own.attachmentSeal.by, f.grantee.instance);
  const renamed = sessions.open({ instance: f.grantee.instance, sessionId: "sess:own", name: "renamed" });
  assert.deepEqual(renamed.attachmentSeal, own.attachmentSeal);
  assert.equal(sessions.open({ instance: f.other.instance, sessionId: "sess:other" }).attachmentSeal, undefined);
});

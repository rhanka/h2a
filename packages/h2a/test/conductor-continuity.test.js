import { fixtureCommit, fixtureAttachment, fixtureProvider, seedVerifiedClaim } from "./helpers/claim-history.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { appendConductorClaim, conductorFor, createLocalStore, listConductorClaims, reassertHeldConductorClaim, runCli, writePresence } from "../dist/index.js";
import { deletePresence } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/presence";
import { observeProcess } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/admission";
import { establishWriterControl, updateWriterControl } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";
import { durableWorkspaceId } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/identity/workspace-id";
import { handleConductor, handleConductorAsync, handleConductorClaim, handleConductorRelease } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/handlers";

const first = "claude:pine:aaaaaaaaaaaa", second = "muse:oak:bbbbbbbbbbbb";
const at = "2026-01-01T00:00:00.000Z";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "continuity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store"), path = join(dir, "main"), clone = join(dir, "clone");
  const git = (args, input) => execFileSync("git", args, { cwd: dir, input, encoding: "utf8" }).trim();
  git(["init", "-q", path]);
  fixtureCommit(path);
  git(["clone", "-q", "--local", path, clone]);
  const workspaceId = durableWorkspaceId(path), gitCommonDir = join(path, ".git");
  assert.match(workspaceId, /^ws:[a-f0-9]{64}$/);
  assert.equal(durableWorkspaceId(clone), workspaceId);
  const store = createLocalStore({ root });
  const file = join(root, "governance", "conductor-claims.jsonl");
  const event = instance => ({ type: "claim", workspaceId, instance, at, gitCommonDir });
  function seed(...rows) {
    mkdirSync(join(root, "governance"), { recursive: true, mode: 0o700 });
    writeFileSync(file, rows.map(row => JSON.stringify(row) + "\n").join(""));
  }
  function live(instance, checkout = path, role = "AGENTS", attachment = fixtureAttachment(instance)) {
    const now = new Date().toISOString();
    store.registerInstance({ id: instance, instance, roles: [role], scopes: [workspaceId], capabilities: [],
      endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: now });
    writePresence(root, { ...attachment, instance, sessionId: "sess:" + instance, state: "live", startedAt: now, heartbeatAt: now,
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [], pid: process.pid, ...observeProcess(process.pid),
      workspace: { id: workspaceId, path: checkout, host: instance.split(":")[0], label: "fixture" } });
  }
  const args = instance => [root, { instance, workspacePath: path }, { provider: fixtureProvider, env: { H2A_SESSION_CLASS: "human" },
    identity: { state: "identity_ready", instance, sessionId: "sess:" + instance } }];
  const elect = () => conductorFor({ root, workspaceId, gitCommonDir });
  return { root, path, clone, workspaceId, file, event, seed, live, args, elect };
}

test("unmanagedClaimRaceHasOneWinner", async t => {
  const f = fixture(t);
  const workers = [first, second].map(instance => {
    f.live(instance);
    const args = f.args(instance);
    delete args[2].provider;
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.url).then(({ handleConductorClaim }) => {
        workerData.args[2].provider = s => s.providerEvidence;
        parentPort.once("message", () => parentPort.postMessage(handleConductorClaim(...workerData.args)));
        parentPort.postMessage("ready");
      });
    `, { eval: true, workerData: { args, url: new URL("../../../node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/mcp/handlers.js", import.meta.url).href } });
    t.after(() => worker.terminate());
    return { worker, ready: once(worker, "message") };
  });
  await Promise.all(workers.map(w => w.ready));
  const results = await Promise.all(workers.map(({ worker }) => {
    const result = once(worker, "message");
    worker.postMessage("go");
    return result.then(([value]) => value);
  }));
  assert.equal(results.filter(r => !r.error).length, 1, JSON.stringify(results));
  const events = listConductorClaims(f.root);
  assert.equal(events.length, 1);
  assert.equal(f.elect().claimedBy, events[0].instance);
  assert.ok(handleConductorClaim(...f.args(events[0].instance === first ? second : first)).error);
  assert.equal(listConductorClaims(f.root).length, 1);
});

test("tornLogBlocksRoleFallback", t => {
  const f = fixture(t);
  f.live(first, f.path, "CONDUCTOR");
  f.seed();
  for (const bad of ['{"type":', JSON.stringify(f.event(first)), '{}\n', '{"type":"decision","version":99}\n', 'null\n']) {
    writeFileSync(f.file, bad);
    assert.equal(f.elect().conductor, null);
    assert.match(f.elect().reason, /journal|reconcil/);
    assert.throws(() => listConductorClaims(f.root));
    assert.ok(handleConductorClaim(...f.args(first)).error);
    assert.equal(readFileSync(f.file, "utf8"), bad);
  }
});

test("twoStandingClaimsRequireReconciliation", t => {
  const f = fixture(t);
  f.live(first);
  f.seed(f.event(first), f.event(second));
  const result = f.elect();
  assert.equal(result.conductor, null);
  assert.equal(result.claimedBy, null);
  assert.match(result.reason, /multiple|reconcil/);
  assert.deepEqual(result.standing.map(c => c.instance), [first, second]);
  assert.ok(handleConductorClaim(...f.args(first)).error);
  f.seed(f.event(second));
  assert.ok(handleConductorClaim(...f.args(first)).error, "absence does not create a vacancy");
});

test("wrongCloneCannotContinue", async t => {
  const f = fixture(t);
  f.live(first, f.path);
  f.live(second, f.clone);
  seedVerifiedClaim(f.root, { ...f.event(first), sessionId: "sess:" + first });
  for (const lookup of [handleConductor, handleConductorAsync]) {
    assert.equal((await lookup(f.root, { workspacePath: f.clone })).conductor, null);
    assert.equal((await lookup(f.root, { workspacePath: f.path })).claimedBy, first);
    assert.equal((await lookup(f.root, { workspaceId: f.workspaceId })).conductor, null);
  }
  let out = "";
  assert.equal(runCli(["conductor", "--root", f.root, "--workspace", f.clone],
    { stdout: { write: s => out += s }, stderr: { write: assert.fail } }), 0);
  assert.equal(JSON.parse(out).conductor, null);
  f.seed({ ...f.event(first), gitCommonDir: undefined });
  assert.equal(f.elect().conductor, null, "legacy claims cannot prove the clone");
});

test("unverified writes cannot release or repair a standing claim", t => {
  const f = fixture(t);
  f.live(first);
  f.seed(f.event(first));
  const [root, args] = f.args(first);
  assert.ok(handleConductorRelease(root, args).error);
  assert.throws(() => appendConductorClaim(root, { ...f.event(first), type: "release" }));
  reassertHeldConductorClaim({ root, instance: first, workspaceId: f.workspaceId, isLive: () => false, append: assert.fail });
  assert.equal(listConductorClaims(root).length, 1);
});

test("managed admission and journal revisions fence decisions", t => {
  const f = fixture(t);
  f.live(first);
  establishWriterControl(f.root, join(f.root, "state"));
  updateWriterControl(f.root, { gate: "CLOSED" });
  assert.ok(handleConductorClaim(...f.args(first)).error);
  assert.deepEqual(listConductorClaims(f.root), []);
  updateWriterControl(f.root, { gate: "OPEN" });
  const before = f.elect().revision;
  const result = handleConductorClaim(...f.args(first));
  assert.equal(result.claimedBy, first, JSON.stringify(result));
  assert.notEqual(result.revision, before);
  const line = readFileSync(f.file, "utf8");
  assert.equal(JSON.parse(line).version, 1);
  appendFileSync(f.file, line);
  assert.throws(() => listConductorClaims(f.root), "replayed decision has a stale revision");
  assert.equal(f.elect().conductor, null);
});

test("attended release rechecks both participants and reserves the vacancy", async t => {
  const { runtimeFixture, source, muse, scope } = await import("./helpers/agent-switch.js");
  const { switchAgent } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/agent-switch");
  const f = fixture(t), exchange = runtimeFixture();
  const store = createLocalStore({ root: f.root });
  for (const s of exchange.sessions) {
    s.launchContext.cwd = f.path;
    Object.assign(s, fixtureAttachment(s.instance), { workspace: { id: f.workspaceId, path: f.path, host: s.host, label: "fixture" },
      startedAt: at, heartbeatAt: new Date().toISOString(), interests: { scopes: [], negotiations: [] },
      subscribedTopics: [], pid: process.pid, ...observeProcess(process.pid) });
    store.registerInstance({ id: s.instance, instance: s.instance, scopes: [f.workspaceId], roles: ["AGENTS"],
      publicKeys: [exchange.keys[s.instance].publicKey], endpoints: [], capabilities: [], acceptedPolicies: [], createdAt: at });
    writePresence(f.root, s);
  }
  const [sender, , receiver] = exchange.sessions;
  const claim = s => handleConductorClaim(f.root, { instance: s.instance, workspacePath: f.path },
    { provider: fixtureProvider, env: exchange.env, identity: { state: "identity_ready", instance: s.instance, sessionId: s.sessionId } });
  assert.equal(claim(sender).claimedBy, source);
  const ref = f.elect().standing[0].at;
  exchange.clock.now = Date.now();
  const document = exchange.handover(source, ref, exchange.id).replace(scope, f.workspaceId);
  const deps = { store, provider: fixtureProvider, file: () => Buffer.from(document), registry: () => ({ state: "ok",
    entries: exchange.registry.map(row => ({ ...row, cwd: f.path })) }), inbox: exchange.deps.inbox, send: exchange.deps.send };
  const turn = (s, action) => switchAgent({ agent: s.instance, ...action }, f.root, deps, exchange.env,
    () => ({ sessionId: s.sessionId, signer: { instance: s.instance, privateKeyPem: exchange.keys[s.instance].privateKey } }));
  const last = () => exchange.messages.at(-1).id;
  const offer = await turn(sender, { to: muse, handover: exchange.id });
  assert.equal(offer.phase, "OFFER", offer.error);
  const ready = await turn(receiver, { ready: last() });
  assert.equal(ready.phase, "READY", ready.error);
  const released = await turn(sender, { release: last() });
  assert.equal(released.phase, "RELEASED", released.error);
  assert.equal(f.elect().claimedBy, null);
  assert.match(claim(sender).error, /reserved/);
  assert.match(claim(receiver).error, /reserved/);
  const claimed = await turn(receiver, { claim: last() });
  assert.equal(claimed.phase, "CLAIMED", claimed.error);
  assert.equal(f.elect().claimedBy, muse);
  assert.equal(listConductorClaims(f.root).at(-1).providerEvidence.host, "muse");
  assert.deepEqual(listConductorClaims(f.root).map(e => e.type), ["claim", "release", "claim"]);
});

test("a normalized clone path preserves the attended release reservation", t => {
  const f = fixture(t);
  f.live(first);
  const prior = f.event(first);
  f.seed(prior);
  f.seed(prior, { ...prior, type: "release", at: "2026-01-01T00:00:01.000Z",
    gitCommonDir: prior.gitCommonDir + "/.", version: 1, decisionId: "fixture-release",
    revision: f.elect().revision, sessionId: "sess:" + first, receiver: second, switchId: "fixture-switch" });
  assert.match(handleConductorClaim(...f.args(first)).error, /reserved/);
  assert.equal(listConductorClaims(f.root).length, 2);
});

test("a replacement session cannot exercise or duplicate the standing assignment", t => {
  const f = fixture(t);
  f.live(first);
  const claimed = handleConductorClaim(...f.args(first));
  assert.equal(claimed.claimedBy, first);
  deletePresence(f.root, "sess:" + first);
  const { root, workspaceId, path } = f;
  const now = new Date().toISOString();
  writePresence(root, { instance: first, state: "live", sessionId: "sess:replacement",
    startedAt: now, heartbeatAt: now, interests: { scopes: [], negotiations: [] }, subscribedTopics: [],
    pid: process.pid, ...observeProcess(process.pid), workspace: { id: workspaceId, path, host: "claude", label: "fixture" } });
  assert.equal(f.elect().claimedBy, null);
  const args = f.args(first);
  args[2].identity.sessionId = "sess:replacement";
  assert.match(handleConductorClaim(...args).error, /dormant/);
  assert.equal(f.elect().revision, claimed.revision);
});

test("contested governance and registry locks leave the journal untouched", async t => {
  const { withLockSync } = await import("@sentropic/cluster-mesh/workstation/local/h2a/runtime/local-files/locks");
  const f = fixture(t);
  f.live(first);
  for (const dir of ["governance", "registry"]) {
    withLockSync(join(f.root, dir, ".lock"), () => {
      assert.equal(handleConductorClaim(...f.args(first)).code, "lock_timeout");
      assert.deepEqual(listConductorClaims(f.root), []);
      if (dir === "governance") assert.throws(() => deletePresence(f.root, "sess:" + first), /LockTimeoutError/);
    });
  }
  assert.equal(handleConductorClaim(...f.args(first)).claimedBy, first);
});

test("losing the direct provider at commit leaves no decision", t => {
  const f = fixture(t);
  f.live(first);
  const args = f.args(first);
  let reads = 0;
  args[2].provider = s => ++reads === 1 ? fixtureProvider(s) : undefined;
  assert.ok(handleConductorClaim(...args).error);
  assert.equal(reads, 2);
  assert.deepEqual(listConductorClaims(f.root), []);
});

test("central cannot reuse a prior direct session ID to exercise a claim", t => {
  const f = fixture(t);
  f.live(first);
  assert.equal(handleConductorClaim(...f.args(first)).claimedBy, first);
  f.live(first, f.path, "AGENTS", { providerTransport: "central" });
  assert.equal(f.elect().claimedBy, null);
  assert.equal(f.elect().reason, "attachment-provider-unverified");
  assert.equal(listConductorClaims(f.root).length, 1);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { appendConductorClaim, conductorFor, createLocalStore, listConductorClaims, reassertHeldConductorClaim, runCli, writePresence } from "../dist/index.js";
import { observeProcess } from "../dist/runtime/handover/admission.js";
import { establishWriterControl, updateWriterControl } from "../dist/runtime/handover/mutation.js";
import { durableWorkspaceId } from "../dist/runtime/identity/workspace-id.js";
import { handleConductor, handleConductorAsync, handleConductorClaim, handleConductorRelease } from "../dist/runtime/mcp/handlers.js";

const first = "claude:pine:aaaaaaaaaaaa", second = "muse:oak:bbbbbbbbbbbb";
const at = "2026-01-01T00:00:00.000Z";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "continuity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "store"), path = join(dir, "main"), clone = join(dir, "clone");
  const git = (args, input) => execFileSync("git", args, { cwd: dir, input, encoding: "utf8" }).trim();
  git(["init", "-q", path]);
  const tree = git(["-C", path, "mktree"], "");
  const person = "Fixture <fixture@example.invalid> 1700000000 +0000";
  const commit = git(["-C", path, "hash-object", "-t", "commit", "-w", "--stdin"],
    `tree ${tree}\nauthor ${person}\ncommitter ${person}\n\nfixture\n`);
  git(["-C", path, "update-ref", "HEAD", commit]);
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
  function live(instance, checkout = path, role = "AGENTS") {
    const now = new Date().toISOString();
    store.registerInstance({ id: instance, instance, roles: [role], scopes: [workspaceId], capabilities: [],
      endpoints: [], publicKeys: [], acceptedPolicies: [], createdAt: now });
    writePresence(root, { instance, sessionId: "sess:" + instance, state: "live", startedAt: now, heartbeatAt: now,
      interests: { scopes: [], negotiations: [] }, subscribedTopics: [], pid: process.pid, ...observeProcess(process.pid),
      workspace: { id: workspaceId, path: checkout, host: instance.split(":")[0], label: "fixture" } });
  }
  const args = instance => [root, { instance, workspacePath: path }, { env: { H2A_SESSION_CLASS: "human" },
    identity: { state: "identity_ready", instance, sessionId: "sess:" + instance } }];
  const elect = () => conductorFor({ root, workspaceId, gitCommonDir });
  return { root, path, clone, workspaceId, file, event, seed, live, args, elect };
}

test("unmanagedClaimRaceHasOneWinner", async t => {
  const f = fixture(t);
  const workers = [first, second].map(instance => {
    f.live(instance);
    const worker = new Worker(`
      const { parentPort, workerData } = require("node:worker_threads");
      import(workerData.url).then(({ handleConductorClaim }) => {
        parentPort.once("message", () => parentPort.postMessage(handleConductorClaim(...workerData.args)));
        parentPort.postMessage("ready");
      });
    `, { eval: true, workerData: { args: f.args(instance), url: new URL("../dist/runtime/mcp/handlers.js", import.meta.url).href } });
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
  f.live(first);
  f.live(second, f.clone);
  f.seed(f.event(first));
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

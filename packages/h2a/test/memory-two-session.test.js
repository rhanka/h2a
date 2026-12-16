// MEM-C2 acceptance against the ISOLATED fake memory service. The same proof
// against the deployed C1 artifact is the merge gate and is not claimed here.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMcpServer } from "../dist/index.js";
import { startFakeMemoryService } from "./helpers/fake-memory-service.mjs";

const DECISION = "Use a segmented LRU eviction policy for the demo index cache.";
const SOURCE_REF = "fixture:meeting-notes/7";

async function withFixture(fn) {
  const workspaceRoot = realpathSync(process.cwd());
  mkdirSync(join(workspaceRoot, "tmp"), { recursive: true });
  const workspace = mkdtempSync(join(workspaceRoot, "tmp", ".h2a-memory-test-"));
  execFileSync("git", ["init", "-q", workspace]);
  const state = mkdtempSync(join(tmpdir(), "h2a-memory-state-"));
  const mesh = startFakeMemoryService(join(state, "memory.json"));
  let sessions = 0;
  /** One independent h2a server per session: nothing is shared but the service. */
  const launch = async (principal, prompt, calls = []) => {
    const name = `session-${++sessions}`;
    let launched;
    const server = createMcpServer({
      root: mkdtempSync(join(state, `${name}-`)), workspaceRoot,
      memoryService: mesh.port(principal, calls),
      runExecutor: request => {
        launched = request;
        return { ok: true, state: "started", launchId: request.name, session: { id: request.name, pid: 4242 } };
      }
    });
    const result = await server.callTool("h2a_run", {
      profile: "codex", name, workspace, prompt, background: true, gateway: "off", headless: true, h2aSidecar: false, memory: "engram"
    });
    assert.equal(result.error, undefined, JSON.stringify(result));
    return { memory: result.memory, prompt: launched.prompt, calls };
  };
  try { return await fn({ mesh, launch, workspace }); }
  finally {
    await mesh.stop();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
}

test("freshH2aSessionRecallsAdmittedDecisionAfterMeshRestart", { timeout: 30_000 }, async () => withFixture(async ({ mesh, launch }) => {
  await mesh.request("enroll", { principal: "owner@demo", workspace: "workspace-demo", enrolled: true });
  const question = "Which eviction policy applies to the demo index cache?";

  // 1-2. Session A opts in, records a real work event and captures a sourced decision.
  const a = await launch("agent@demo", "Compare eviction policies for the demo index cache.");
  assert.equal(a.memory.effective, "engram");
  assert.equal(a.memory.recall.results, 0);
  assert.equal(a.prompt, "Compare eviction policies for the demo index cache.", "an empty recall adds nothing to the brief");
  const { openMemoryClient } = await import("../dist/memory/client.js");
  const sessionA = await openMemoryClient(mesh.port("agent@demo"), a.memory.session);
  const event = { entryId: "entry-1", ordinal: 1, text: "Benchmarked three eviction policies on the demo index." };
  const eventReceipt = await sessionA.recordEvent(event);
  assert.equal((await sessionA.recordEvent(event)).commitId, eventReceipt.commitId, "a retried event is committed once");
  const decision = { decisionId: "decision-1", text: DECISION, sourceRef: SOURCE_REF, locator: { scheme: "line", value: "12" }, at: Date.UTC(2026, 11, 15, 21) };
  const captured = await sessionA.captureDecision(decision);
  assert.equal(captured.status, "committed_pending");
  assert.equal((await sessionA.captureDecision(decision)).status, "duplicate_exact", "a retried capture is stored once");
  assert.equal((await sessionA.requestAdmission(captured.candidate_id)).outcome.status, "pending_adjudication");

  // 3. A pending decision is not recallable, and the agent cannot admit it.
  assert.equal((await launch("agent@demo", question)).memory.recall.results, 0);
  await assert.rejects(mesh.request("admit", { principal: "agent@demo", candidateId: captured.candidate_id }), { code: "unauthorized" });
  const admission = await mesh.request("admit", { principal: "reviewer@demo", candidateId: captured.candidate_id });
  assert.equal(admission.status, "accepted");

  // 4. The service process dies and a new one starts on the same storage.
  const before = await mesh.request("status");
  await mesh.restart();
  const after = await mesh.request("status");
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.generation, before.generation + 1);
  assert.equal(Object.values(after.events).filter(item => item.commitId === eventReceipt.commitId).length, 1);

  // 5. Session B is a different session of the same scope; its brief names no decision.
  assert.ok(!question.includes("segmented"));
  const b = await launch("agent@demo", question);
  assert.equal(b.memory.effective, "engram");
  assert.notEqual(b.memory.session.sessionPseudoId, a.memory.session.sessionPseudoId);
  assert.equal(b.memory.session.derivedWorktreeId, a.memory.session.derivedWorktreeId);
  assert.deepEqual(b.calls, ["resolveSession", "engram_memory_search", "engram_memory_get"]);
  assert.ok(b.prompt.startsWith(question), "the brief itself is untouched");
  assert.ok(b.prompt.includes(DECISION));
  assert.ok(b.prompt.includes(SOURCE_REF), "the decision arrives with its attribution");
  assert.ok(b.prompt.includes(admission.record_id));
  assert.ok(!b.prompt.includes(event.text), "session A's transcript never reaches session B");

  // 6. Negative controls: another scope, then removal of the admitted decision.
  await mesh.request("enroll", { principal: "owner@demo", workspace: "workspace-other", enrolled: true });
  const other = await launch("other@demo", question);
  assert.equal(other.memory.recall.results, 0);
  assert.equal(other.prompt, question);
  const otherClient = await openMemoryClient(mesh.port("other@demo"), other.memory.session);
  await assert.rejects(otherClient.get(admission.record_id), { code: "NOT_FOUND" });
  // `withdraw` only leaves `pending`; an admitted record leaves recall through `forget`.
  const sessionB = await openMemoryClient(mesh.port("agent@demo"), b.memory.session);
  await assert.rejects(sessionB.withdraw(captured.candidate_id, "fixture:reason"), { code: "ILLEGAL_TRANSITION" });
  assert.equal((await sessionB.forget(admission.record_id, "fixture:reason")).receipt.to_state, "tombstoned");
  const late = await launch("agent@demo", question);
  assert.equal(late.memory.recall.results, 0);
  assert.equal(late.prompt, question);
}));

test("a withdrawn candidate is never recalled and a borrowed session gets no binding", { timeout: 30_000 }, async () => withFixture(async ({ mesh, launch }) => {
  await mesh.request("enroll", { principal: "owner@demo", workspace: "workspace-demo", enrolled: true });
  const a = await launch("agent@demo", "Compare eviction policies for the demo index cache.");
  const { openMemoryClient } = await import("../dist/memory/client.js");
  const client = await openMemoryClient(mesh.port("agent@demo"), a.memory.session);
  const captured = await client.captureDecision({ decisionId: "decision-2", text: DECISION, sourceRef: SOURCE_REF, locator: { scheme: "line", value: "12" }, at: 0 });
  assert.equal((await client.withdraw(captured.candidate_id, "fixture:reason")).receipt.to_state, "withdrawn");
  await assert.rejects(mesh.request("admit", { principal: "reviewer@demo", candidateId: captured.candidate_id }), { code: "unauthorized" });
  assert.equal((await launch("agent@demo", "Which eviction policy applies to the demo index cache?")).memory.recall.results, 0);
  await assert.rejects(openMemoryClient(mesh.port("other@demo"), a.memory.session), { reason: "memory-binding-unavailable" });
}));

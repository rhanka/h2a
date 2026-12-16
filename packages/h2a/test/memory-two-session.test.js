// MEM-C2 acceptance against the ISOLATED fake memory service. The same proof
// against the deployed C1 artifact is the merge gate and is not claimed here.
import assert from "node:assert/strict";
import test from "node:test";

import { mandate, withMemoryFixture } from "./helpers/memory-session-fixture.mjs";

const DECISION = "Use a segmented LRU eviction policy for the demo index cache.";
const EVENT = "Benchmarked three eviction policies on the demo index.";

test("freshH2aSessionRecallsAdmittedDecisionAfterMeshRestart", { timeout: 60_000 }, async () => withMemoryFixture(async f => {
  const { openMemoryClient } = await import("../dist/memory/client.js");
  const question = "Which eviction policy applies to the demo index cache?";
  /** One independent launch, then the launched session's own attachment. */
  const session = async (name, prompt, principal = "agent@demo") => {
    const calls = [];
    const { result, request } = await f.launch(f.attachment({ instance: "claude:conductor", calls, principals: () => principal }), name, { prompt });
    const instance = `claude:${name}`;
    f.store.putInboxMessage(instance, mandate(f.issuer, instance));
    const own = f.attachment({ instance, principals: () => principal, native: f.nativeOf(request, { conversationId: `conv-${name}` }) });
    return { memory: result.memory, prompt: request.prompt, calls, server: own.server };
  };

  // 1-2. Session A opts in, records a real work event and captures a sourced decision.
  const a = await session("session-a", "Compare eviction policies for the demo index cache.");
  assert.equal(a.memory.effective, "engram");
  assert.equal(a.memory.recall.results, 0);
  assert.equal(a.prompt, "Compare eviction policies for the demo index cache.", "an empty recall adds nothing to the brief");
  const event = (await f.append(a.server, { kind: "note", text: EVENT })).memory.event;
  assert.equal(event.delivered, true);
  const captured = (await f.append(a.server, { kind: "decision", text: DECISION })).memory.decision;
  assert.equal(captured.status, "committed_pending");

  // A retry after a lost answer stores nothing twice.
  const retry = await openMemoryClient(f.mesh.port("agent@demo"), a.memory.session, {
    header: () => undefined
  });
  await assert.rejects(retry.recordEvent({ entryId: "entry-1", ordinal: 1, text: EVENT }), { reason: "memory-authority-absent" });
  assert.equal((await retry.requestAdmission(captured.candidate_id)).outcome.status, "pending_adjudication");

  // 3. A pending decision is not recallable, and the agent cannot admit it.
  assert.equal((await session("session-p", question)).memory.recall.results, 0);
  await assert.rejects(f.mesh.request("admit", { principal: "agent@demo", candidateId: captured.candidate_id }), { code: "unauthorized" });
  const admission = await f.mesh.request("admit", { principal: "reviewer@demo", candidateId: captured.candidate_id });
  assert.equal(admission.status, "accepted");

  // 4. The service process dies and a new one starts on the same storage.
  const before = await f.mesh.request("status");
  await f.mesh.restart();
  const after = await f.mesh.request("status");
  assert.notEqual(after.pid, before.pid);
  assert.equal(after.generation, before.generation + 1);
  assert.equal(Object.values(after.events).filter(item => item.commitId === event.commit_id).length, 1);

  // 5. Session B is a different session of the same scope; its brief names no decision.
  assert.ok(!question.includes("segmented"));
  const b = await session("session-b", question);
  assert.equal(b.memory.effective, "engram");
  assert.notEqual(b.memory.session.sessionPseudoId, a.memory.session.sessionPseudoId);
  assert.equal(b.memory.session.derivedWorktreeId, a.memory.session.derivedWorktreeId);
  assert.deepEqual(b.calls, ["resolveSession", "engram_memory_search", "engram_memory_get"]);
  assert.ok(b.prompt.startsWith(question), "the brief itself is untouched");
  assert.ok(b.prompt.includes(DECISION));
  assert.ok(b.prompt.includes(captured.source_ref), "the decision arrives with its attribution");
  assert.ok(b.prompt.includes(admission.record_id));
  assert.ok(!b.prompt.includes(EVENT), "session A's transcript never reaches session B");

  // 6. Negative controls: another scope, then removal of the admitted decision.
  await f.mesh.request("enroll", { principal: "owner@demo", workspace: "workspace-other", enrolled: true });
  const other = await session("session-o", question, "other@demo");
  assert.equal(other.memory.recall.results, 0);
  assert.equal(other.prompt, question);
  const otherClient = await openMemoryClient(f.mesh.port("other@demo"), other.memory.session);
  await assert.rejects(otherClient.get(admission.record_id), { code: "NOT_FOUND" });
  // `withdraw` only leaves `pending`; an admitted record leaves recall through `forget`.
  const sessionB = await openMemoryClient(f.mesh.port("agent@demo"), b.memory.session);
  await assert.rejects(sessionB.withdraw(captured.candidate_id, "fixture:reason"), { code: "ILLEGAL_TRANSITION" });
  await f.mesh.request("projectionSurfaces", { proven: true });
  const forgotten = await sessionB.forget(admission.record_id, "fixture:reason");
  assert.equal(forgotten.receipt.to_state, "tombstoned");
  assert.equal(forgotten.projection_invalidation, "complete");
  await assert.rejects(sessionB.get(admission.record_id), { code: "NOT_FOUND" }, "a direct get no longer finds it");
  assert.deepEqual((await sessionB.search(question, 8)).records, [], "neither does a search");
  const late = await session("session-l", question);
  assert.equal(late.memory.recall.results, 0);
  assert.equal(late.prompt, question);
}));

test("a withdrawn candidate is never recalled and a borrowed session gets no binding", { timeout: 60_000 }, async () => withMemoryFixture(async f => {
  const { openMemoryClient } = await import("../dist/memory/client.js");
  const { mandateHeader } = await import("../dist/memory/mandate.js");
  const conductor = f.attachment({ instance: "claude:conductor" });
  const a = await f.launch(conductor, "session-a");
  const client = await openMemoryClient(f.mesh.port("agent@demo"), a.result.memory.session, { header: () => mandateHeader(mandate(f.issuer, "claude:session-a")) });
  const decision = { decisionId: "decision-2", text: DECISION, at: 0, source: { sourceRef: "fixture:meeting-notes/7", locator: { scheme: "line", value: "12" }, bytes: "Notes.\n" } };
  const captured = await client.captureDecision(decision);
  assert.equal((await client.captureDecision(decision)).status, "duplicate_exact", "a retried capture is stored once");
  assert.equal((await client.withdraw(captured.candidate_id, "fixture:reason")).receipt.to_state, "withdrawn");
  await assert.rejects(f.mesh.request("admit", { principal: "reviewer@demo", candidateId: captured.candidate_id }), { code: "unauthorized" });
  assert.equal((await f.launch(conductor, "session-b", { prompt: "Which eviction policy applies to the demo index cache?" })).result.memory.recall.results, 0);
  await assert.rejects(openMemoryClient(f.mesh.port("other@demo"), a.result.memory.session), { reason: "memory-binding-unavailable" });
}));

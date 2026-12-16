// MEM-C2 round 2: what a memory answer must prove before h2a relies on it, and
// what a captured decision may cite.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
import { findMemoryTool } from "@sentropic/mcp-platform/memory";

import { acceptSessionBinding } from "../dist/memory/binding.js";
import { openMemoryClient } from "../dist/memory/client.js";
import { mandateHeader } from "../dist/memory/mandate.js";
import { startFakeMemoryService } from "./helpers/fake-memory-service.mjs";
import { ISSUER, keyPair, mandate } from "./helpers/memory-session-fixture.mjs";

const CALLER = { sessionPseudoId: `session:${"1".repeat(64)}`, derivedWorktreeId: `wt:${"2".repeat(64)}` };
const sha256 = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const binding = () => ({ tenant_id: "tenant-demo", workspace_id: "workspace-demo", derived_worktree_id: CALLER.derivedWorktreeId,
  session_pseudo_id: CALLER.sessionPseudoId, reader_is_local: false, reader_content_authorized: false });
const enrollment = () => ({ enrolled: true, workspace_id: "workspace-demo" });
const KEYS = keyPair(), AUTHORITY = { header: () => mandateHeader(mandate(KEYS, "claude:demo")) };

/** A service whose answers are the real fixture's, changed by `change(name, answer)`. */
async function withClient(fn, change = (_name, answer) => answer) {
  const state = mkdtempSync(join(tmpdir(), "h2a-memory-evidence-"));
  const mesh = startFakeMemoryService(join(state, "memory.json"));
  const sent = [], answers = [];
  try {
    await mesh.request("trust", { instance: ISSUER, publicKeyPem: KEYS.publicKey });
    await mesh.request("enroll", { principal: "owner@demo", workspace: "workspace-demo", enrolled: true });
    const real = mesh.port("agent@demo");
    const service = { ...real, resolveSession: async () => ({ binding: binding(), enrollment: enrollment() }),
      callTool: async (name, args, call) => {
        sent.push({ name, args });
        const answer = change(name, await real.callTool(name, args, call));
        answers.push({ name, answer });
        return answer;
      },
      ingest: async input => { sent.push({ name: "ingest", input }); return change("ingest", { commitId: "commit-1", journalCursor: "7", citation: input.citation, degraded: false, pendingOutboxUnits: 0 }); } };
    return await fn(await openMemoryClient(service, CALLER, AUTHORITY), { mesh, sent, answers });
  } finally { await mesh.stop(); rmSync(state, { recursive: true, force: true }); }
}
const SOURCE = { sourceRef: "fixture:meeting-notes/7", locator: { scheme: "line", value: "12" }, bytes: "Notes: segmented LRU won the benchmark.\n" };
const DECISION = { decisionId: "decision-1", text: "Use a segmented LRU for the demo cache.", at: Date.UTC(2026, 11, 15, 21), source: SOURCE };

test("a binding answer is read through own properties only", () => {
  const accepted = answer => acceptSessionBinding(answer, CALLER);
  assert.equal(accepted({ binding: binding(), enrollment: enrollment() }).workspace_id, "workspace-demo");
  const invalid = { reason: "memory-response-invalid" };
  for (const field of Object.keys(binding())) {
    const { [field]: value, ...own } = binding();
    assert.throws(() => accepted({ binding: Object.assign(Object.create({ [field]: value }), own), enrollment: enrollment() }), invalid, `inherited ${field}`);
  }
  assert.throws(() => accepted({ binding: binding(), enrollment: Object.assign(Object.create({ enrolled: true }), { workspace_id: "workspace-demo" }) }), invalid);
  assert.throws(() => accepted(Object.assign(Object.create({ enrollment: enrollment() }), { binding: binding() })), invalid);
  // A validator looked up through the prototype would accept this foreign field.
  assert.throws(() => accepted({ binding: { ...binding(), hasOwnProperty: "role_ref" }, enrollment: enrollment() }), invalid);
});

test("a decision cites the digest of its verified source bytes, never of its own text", async () => withClient(async (client, { sent }) => {
  const captured = await client.captureDecision(DECISION);
  assert.equal(captured.status, "committed_pending");
  const { payload, evidence } = sent.at(-1).args;
  assert.equal(payload.citations[0].content_digest, sha256(SOURCE.bytes));
  assert.equal(evidence.evidence_digest, sha256(SOURCE.bytes));
  assert.notEqual(payload.citations[0].content_digest, sha256(DECISION.text));
  assert.equal((await client.captureDecision({ ...DECISION, decisionId: "decision-2", source: { ...SOURCE, digest: sha256(SOURCE.bytes) } })).status, "committed_pending");

  const before = sent.length, refused = { reason: "memory-citation-unverified" };
  for (const source of [undefined, { ...SOURCE, bytes: undefined }, { ...SOURCE, bytes: "" }, { ...SOURCE, digest: sha256(DECISION.text) }, { ...SOURCE, digest: "sha256:short" }]) {
    await assert.rejects(client.captureDecision({ ...DECISION, decisionId: "decision-3", source }), refused);
  }
  await assert.rejects(client.captureDecision({ ...DECISION, sourceDigest: sha256(SOURCE.bytes), source: undefined }), refused);
  assert.equal(sent.length, before, "an unverified citation never leaves h2a");
}));

test("an ingest receipt must echo the exact citation and keep its delivery status", async () => {
  const event = { entryId: "entry-1", ordinal: 1, text: "Benchmarked three eviction policies." };
  await withClient(async client => {
    const receipt = await client.recordEvent(event);
    assert.deepEqual(receipt, { commitId: "commit-1", journalCursor: "7", contentDigest: sha256(event.text), degraded: true, pendingOutboxUnits: 3 });
  }, (_name, answer) => ({ ...answer, degraded: true, pendingOutboxUnits: 3 }));
  const broken = [
    receipt => ({ commitId: receipt.commitId }),
    receipt => ({ ...receipt, citation: { ...receipt.citation, entryId: "entry-2" } }),
    receipt => ({ ...receipt, citation: { ...receipt.citation, contentDigest: sha256("other") } }),
    receipt => ({ ...receipt, citation: { ...receipt.citation, forked: true } }),
    receipt => ({ ...receipt, journalCursor: undefined }),
    receipt => ({ ...receipt, journalCursor: "latest" }),
    receipt => ({ ...receipt, degraded: "no" }),
    receipt => ({ ...receipt, pendingOutboxUnits: -1 }),
    receipt => ({ ...receipt, commitId: "" })
  ];
  for (const change of broken) {
    await withClient(client => assert.rejects(client.recordEvent(event), { reason: "memory-response-invalid" }, String(change)), (_name, answer) => change(answer));
  }
});

test("each tool answer is checked against its own published contract and its request", async () => {
  const invalid = { reason: "memory-response-invalid" };
  const edit = change => (_name, answer) => { const copy = structuredClone(answer); if (copy.ok) change(copy.output.value, copy); return copy; };
  const cases = [
    ["search", client => client.search("eviction", 8), value => { delete value.rank_receipt; }],
    ["search", client => client.search("eviction", 8), value => { value.scope = "forged"; }],
    ["capture", client => client.captureDecision(DECISION), value => { value.status = "accepted"; }],
    ["capture", client => client.captureDecision(DECISION), value => { delete value.transaction_receipt_digest; }]
  ];
  for (const [name, run, change] of cases) await withClient(client => assert.rejects(run(client), invalid, `${name}: ${change}`), edit(change));

  await withClient(async (client, { mesh }) => {
    const { candidate_id } = await client.captureDecision(DECISION);
    await assert.rejects(client.requestAdmission(candidate_id), invalid, "an admission answer for another candidate");
    const { record_id } = await mesh.request("admit", { principal: "reviewer@demo", candidateId: candidate_id });
    await assert.rejects(client.get(record_id), invalid, "a read receipt for another record");
  }, edit(value => {
    if (value.outcome) value.outcome.candidate_id = "candidate-other";
    if (value.read_receipt) value.read_receipt.record_id = "mem_other";
  }));
});

test("the isolated fixture answers with contract-valid published envelopes", async () => withClient(async (client, { mesh, answers }) => {
  const { candidate_id } = await client.captureDecision(DECISION);
  await client.requestAdmission(candidate_id);
  const { record_id } = await mesh.request("admit", { principal: "reviewer@demo", candidateId: candidate_id });
  assert.equal((await client.search("segmented demo cache", 8)).records.length, 1);
  await client.get(record_id);
  await client.forget(record_id, "fixture:reason");
  await client.withdraw((await client.captureDecision({ ...DECISION, decisionId: "decision-2" })).candidate_id, "fixture:reason");
  const ajv = new Ajv2020({ strict: false });
  assert.deepEqual([...new Set(answers.map(item => item.name))].sort(),
    ["capture", "forget", "get", "request_admission", "search", "withdraw"].map(name => `engram_memory_${name}`));
  for (const { name, answer } of answers) {
    const valid = ajv.validate(structuredClone(findMemoryTool(name).outputSchema), answer);
    assert.ok(valid, `${name}: ${ajv.errorsText()}`);
  }
}));

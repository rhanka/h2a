// MEM-C2 regressions: memory off means zero memory calls, an outage is reported
// without touching the launch, and recall stays inside its fixed bounds.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildH2aRunInvocation, createLocalStore, createMcpServer, validateH2aRunRequest } from "../dist/index.js";
import { readyIdentity, register } from "./helpers/memory-session-fixture.mjs";

const PROMPT = "Review the demo index.";

async function withWorkspace(fn) {
  const workspaceRoot = realpathSync(process.cwd());
  mkdirSync(join(workspaceRoot, "tmp"), { recursive: true });
  const workspace = mkdtempSync(join(workspaceRoot, "tmp", ".h2a-memory-test-"));
  execFileSync("git", ["init", "-q", workspace]);
  const state = mkdtempSync(join(tmpdir(), "h2a-memory-state-"));
  let names = 0;
  const args = extra => ({ profile: "codex", name: `lane-${++names}`, workspace, prompt: PROMPT, background: true, gateway: "off", headless: true, h2aSidecar: false, ...extra });
  const launch = async (extra, service, identity = readyIdentity("claude:demo"), receipt = {}) => {
    const launched = [], root = mkdtempSync(join(state, "store-")), store = createLocalStore({ root });
    register(store, "claude:demo", ["AGENTS"]);
    const server = createMcpServer({
      root, store, workspaceRoot, identity,
      ...(service ? { memoryService: principalRef => { assert.equal(principalRef, "claude:demo"); return service; } } : {}),
      runExecutor: request => { launched.push(request); return { ok: true, state: "started", launchId: request.name, session: { id: request.name, pid: 4242 }, ...receipt }; }
    });
    const input = args(extra);
    const result = await server.callTool("h2a_run", input);
    return { input, result, launched, again: () => server.callTool("h2a_run", { name: input.name }) };
  };
  try { return await fn({ workspaceRoot, workspace, state, args, launch }); }
  finally {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
}

const envelope = value => ({ ok: true, output: { schema_version: 1, value }, auditId: "audit-fixture", redactionClass: "high" });
const refusal = code => ({ ok: false, auditId: "audit-fixture", redactionClass: "high", error: { code, message: "secret-detail", retriable: false } });
const DIGEST = `sha256:${"0".repeat(64)}`, ISSUED_AT = "2026-12-15T22:00:00.000Z";
/** Contract-valid search and read answers. Scores contradict the order on purpose: only the provider's order counts. */
const found = records => envelope({
  records: records.map((item, index) => ({ record: item, redacted_fields: [], redaction_receipt_digest: DIGEST, score: index, rank: index + 1 })),
  rank_receipt: { request_digest: DIGEST, authorization_receipt_digest: DIGEST, profile: "offline_lexical_v1", profile_version: "1", profile_config_digest: DIGEST,
    valid_as_of: 0, system_as_of: "1", snapshot_id: "snapshot-1", snapshot_digest: DIGEST, candidate_count: records.length, candidate_ids_digest: DIGEST,
    scoring_formula_ref: "fixture:order", ordered_ids_digest: DIGEST, revalidation_receipt_digest: DIGEST, projection_receipt_digests: [DIGEST], issued_at: ISSUED_AT, receipt_digest: DIGEST },
  response_digest: DIGEST
});
const read = item => envelope({ record: item, redacted_fields: [], redaction_receipt_digest: DIGEST, packet_digest: DIGEST,
  read_receipt: { record_id: item.record_id, record_digest: DIGEST, valid_as_of: 0, system_as_of: "1", validated_through_cursor: "1", authorization_receipt_digest: DIGEST,
    revalidation_receipt_digest: DIGEST, checked_at: ISSUED_AT, receipt_digest: DIGEST } });
const record = (index, text) => ({
  record_id: `mem_${"abcdefghijkl"[index]}`, recorded_at: "2026-12-15T22:00:00.000Z", primary_component_id: "decision",
  components: [{ component_id: "decision", kind: "decision", text, citation_ids: ["source"] }],
  citations: [{ citation_id: "source", source_ref: `fixture:note/${index}`, locator: { scheme: "line", value: "1" }, content_digest: `sha256:${"0".repeat(64)}` }]
});

/** A trusted host port that answers from memory and logs every call it receives. */
function port({ records = [], ...overrides } = {}) {
  const calls = [];
  const answers = {
    resolveSession: ({ meta }) => {
      const caller = meta["sentropic.h2a.session"];
      assert.deepEqual(Object.keys(caller).sort(), ["derivedWorktreeId", "sessionPseudoId"], "the carrier holds exactly the two published fields");
      return {
        binding: { tenant_id: "tenant-demo", workspace_id: "workspace-demo", derived_worktree_id: caller.derivedWorktreeId,
          session_pseudo_id: caller.sessionPseudoId, reader_is_local: false, reader_content_authorized: false },
        enrollment: { enrolled: true, workspace_id: "workspace-demo" }
      };
    },
    engram_memory_search: () => found(records),
    engram_memory_get: args => read(records.find(item => item.record_id === args.record_id)),
    ...overrides
  };
  return {
    calls, hostScope: "host-demo", purposeRef: "purpose-demo", timeoutMs: 250,
    resolveSession: async call => { calls.push({ name: "resolveSession" }); return answers.resolveSession(call); },
    callTool: async (name, args, call) => { calls.push({ name, args }); return answers[name](args, call); },
    ingest: async () => { calls.push({ name: "ingest" }); return null; }
  };
}

test("memory is off by default: zero memory calls and an unchanged launch", async () => withWorkspace(async ({ launch, args, workspaceRoot }) => {
  for (const extra of [{}, { memory: "off" }]) {
    const service = port();
    const baseline = await launch({}), run = await launch(extra, service);
    assert.deepEqual(service.calls, []);
    assert.equal(run.launched.length, 1);
    assert.equal(run.launched[0].prompt, PROMPT);
    assert.equal("memory" in run.result, false);
    assert.deepEqual(Object.keys(run.result).sort(), Object.keys(baseline.result).sort());
  }
  const off = validateH2aRunRequest(args({ name: "same" }), workspaceRoot);
  const on = validateH2aRunRequest(args({ name: "same", memory: "engram" }), workspaceRoot);
  assert.equal("memory" in off, false);
  assert.deepEqual(buildH2aRunInvocation(on), buildH2aRunInvocation(off), "memory never reaches the native arguments");
}));

test("an unknown mode or a caller-asserted scope is refused before any memory call", async () => withWorkspace(async ({ launch }) => {
  for (const extra of [{ memory: "graphify" }, { memory: true }, { memory: "engram", tenant_id: "forged" }, { memory: "engram", workspace_id: "forged" },
    { memory: "engram", session_binding: {} }, { memory: "engram", enrolled: true }, { memory: "engram", prompt: "x".repeat(65_000) }]) {
    const service = port();
    const { result, launched } = await launch(extra, service);
    assert.match(result.error, /h2a_run: (?:'memory' must be off\|engram|unknown field|'prompt' exceeds)/);
    assert.deepEqual(service.calls, []);
    assert.equal(launched.length, 0);
  }
}));

test("unavailable memory is reported with its reason while the launch is unchanged", async () => withWorkspace(async ({ launch }) => {
  const base = meta => ({
    binding: { tenant_id: "tenant-demo", workspace_id: "workspace-demo", derived_worktree_id: meta["sentropic.h2a.session"].derivedWorktreeId,
      session_pseudo_id: meta["sentropic.h2a.session"].sessionPseudoId, reader_is_local: false, reader_content_authorized: false },
    enrollment: { enrolled: true, workspace_id: "workspace-demo" }
  });
  const changed = change => ({ meta }) => { const answer = base(meta); change(answer); return answer; };
  const cases = [
    ["memory-service-not-bound", undefined, 0],
    ["memory-service-unavailable", port({ resolveSession: () => { throw Object.assign(new Error("secret-detail"), { code: "ECONNREFUSED" }); } }), 1],
    ["memory-timeout", port({ resolveSession: () => new Promise(resolve => setTimeout(resolve, 1_000)) }), 1],
    ["memory-binding-unavailable", port({ resolveSession: () => null }), 1],
    ["memory-enrollment-absent", port({ resolveSession: changed(answer => { answer.enrollment.enrolled = false; }) }), 1],
    ["memory-response-invalid", port({ resolveSession: changed(answer => { answer.binding.session_pseudo_id = "session:someone-else"; }) }), 1],
    ["memory-response-invalid", port({ resolveSession: changed(answer => { answer.enrollment.workspace_id = "workspace-other"; }) }), 1],
    ["memory-response-invalid", port({ resolveSession: changed(answer => { answer.binding.scope = "forged"; }) }), 1],
    ["memory-response-invalid", port({ resolveSession: changed(answer => { answer.enrollment.enrolled = "yes"; }) }), 1],
    ["memory-service-unavailable", port({ engram_memory_search: () => refusal("STORE_UNAVAILABLE") }), 2],
    ["memory-response-invalid", port({ engram_memory_search: () => envelope({ records: "none" }) }), 2],
    ["memory-service-unavailable", port({ records: [record(0, "A decision.")], engram_memory_get: () => refusal("STORE_UNAVAILABLE") }), 3]
  ];
  for (const [reason, service, calls] of cases) {
    const { result, launched } = await launch({ memory: "engram" }, service);
    assert.equal(result.state, "started", reason);
    assert.equal(launched.length, 1);
    assert.equal(launched[0].prompt, PROMPT);
    assert.equal("memory" in launched[0], false, "the native launcher never sees the mode");
    assert.equal(result.memory.requested, "engram");
    assert.equal(result.memory.effective, "unavailable");
    assert.equal(result.memory.reason, reason);
    assert.equal(service?.calls.length ?? 0, calls, `${reason}: no retry and no other provider`);
    assert.ok(!JSON.stringify(result).includes("secret-detail"), "a service message is never echoed");
  }
  // The service is scoped to a verified principal: without one nothing is asked.
  const service = port(), known = readyIdentity("claude:demo"), unsigned = { ...known, status: () => ({ ...known.status(), signingAvailable: false }) };
  const { result } = await launch({ memory: "engram" }, service, unsigned);
  assert.deepEqual(result.memory, { requested: "engram", effective: "unavailable", reason: "memory-binding-unavailable", code: "identity_unverified" }, JSON.stringify(result));
  assert.deepEqual(service.calls, []);
}));

test("startup recall keeps the provider order inside eight results, four details and 4096 bytes", async () => withWorkspace(async ({ launch }) => {
  const records = Array.from({ length: 12 }, (_, index) => record(index, `Decision ${index}.`));
  const service = port({ records });
  const { result, launched } = await launch({ memory: "engram" }, service);
  const search = service.calls.find(call => call.name === "engram_memory_search");
  assert.deepEqual(search.args, { query: PROMPT, purpose_ref: "purpose-demo", limit: 8 });
  assert.deepEqual(service.calls.filter(call => call.name === "engram_memory_get").map(call => call.args.record_id), ["mem_a", "mem_b", "mem_c", "mem_d"]);
  const recalled = launched[0].prompt.slice(PROMPT.length);
  assert.deepEqual([...recalled.matchAll(/"record_id":"(mem_[a-z])"/g)].map(match => match[1]), ["mem_a", "mem_b", "mem_c", "mem_d", "mem_e", "mem_f", "mem_g", "mem_h"]);
  assert.ok(recalled.includes("Decision 3.") && !recalled.includes("Decision 4."), "only the first four carry their detail");
  assert.deepEqual({ ...result.memory.recall, bytes: 0 }, { results: 8, details: 4, omitted: 0, bytes: 0 });
  assert.equal(result.memory.recall.bytes, Buffer.byteLength(recalled, "utf8"));

  for (const text of ["é".repeat(5_000), "🧠".repeat(5_000), "\n\"\\".repeat(3_000)]) {
    const large = port({ records: [record(0, text), record(1, "Second.")] });
    const run = await launch({ memory: "engram" }, large);
    const block = run.launched[0].prompt.slice(PROMPT.length);
    assert.ok(Buffer.byteLength(block, "utf8") <= 4_096);
    assert.ok(Buffer.byteLength(block, "utf8") > 3_500, "the budget is used, not abandoned");
    const line = JSON.parse(block.split("\n").find(entry => entry.startsWith("{")));
    assert.equal(line.truncated, true);
    assert.ok(text.startsWith(line.text) && !line.text.includes("�"), "a cut never splits a character");
    assert.equal(run.result.memory.recall.omitted, 1, "a lower result never replaces one that did not fit");
  }
}));

test("a record removed between search and get is dropped, and a poll never recalls twice", async () => withWorkspace(async ({ launch }) => {
  const records = [record(0, "Removed."), record(1, "Kept.")];
  const service = port({ records, engram_memory_get: args => args.record_id === "mem_a" ? refusal("NOT_FOUND") : read(records[1]) });
  const run = await launch({ memory: "engram" }, service);
  assert.ok(!run.launched[0].prompt.includes("mem_a"));
  assert.ok(run.launched[0].prompt.includes("Kept."));
  const calls = service.calls.length;
  const polled = await run.again();
  assert.deepEqual(polled.memory, run.result.memory);
  assert.equal(service.calls.length, calls);
  assert.equal(run.launched.length, 1);

  const substituted = port({ records, engram_memory_get: () => read(records[1]) });
  assert.equal((await launch({ memory: "engram" }, substituted)).result.memory.reason, "memory-response-invalid", "an answer for another record is refused");
}));

test("a native resume is bound to its conversation and recalls only when it carries a brief", async () => withWorkspace(async ({ workspace, state }) => {
  const { runMemoryHook } = await import("../dist/run/memory-hook.js");
  const service = port({ records: [record(0, "Kept.")] });
  const host = { root: join(state, "h2a"), principalRef: "claude:demo", service: () => service };
  const resume = { phase: "resume", workspace, host: "claude", conversationId: "conversation-demo" };
  const silent = await runMemoryHook(resume, host);
  assert.deepEqual(service.calls, [{ name: "resolveSession" }], "no query is invented for a resume without a brief");
  assert.equal("prompt" in silent, false);
  assert.equal(silent.report.effective, "engram");
  assert.equal("recall" in silent.report, false);

  const briefed = await runMemoryHook({ ...resume, prompt: PROMPT }, host);
  assert.ok(briefed.prompt.startsWith(PROMPT) && briefed.prompt.includes("Kept."));
  assert.deepEqual(briefed.report.session, silent.report.session, "one conversation keeps one pseudonym");
  assert.ok(!JSON.stringify(briefed.report).includes("conversation-demo"), "the native id is never exposed");
  const other = await runMemoryHook({ ...resume, conversationId: "conversation-other" }, host);
  assert.notEqual(other.report.session.sessionPseudoId, silent.report.session.sessionPseudoId);

  const calls = service.calls.length;
  const outside = await runMemoryHook({ ...resume, workspace: state, prompt: PROMPT }, host);
  assert.deepEqual(outside, { prompt: PROMPT, report: { requested: "engram", effective: "unavailable", reason: "memory-binding-unavailable", code: "worktree_unresolved" } });
  assert.equal(service.calls.length, calls, "an unresolved worktree is never sent to the service");
}));

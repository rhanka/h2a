// MEM-C2 round 3: h2a against the published C1 host contract,
// `sentropic.h2a-memory-host/v1` of @sentropic/cluster-mesh 0.30.25.
// Every host here is an isolated fake that follows that contract.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { findMemoryTool } from "@sentropic/mcp-platform/memory";
import { trackRegistryPackageManifest } from "@sentropic/track/registry/manifest";

import { openMemoryClient } from "../dist/memory/client.js";
import * as hostAdapter from "../dist/memory/host-adapter.js";
import { provisionBridgeLock, readBridgeLock } from "../dist/registry/bridge-lock.js";
import { cmdRegistry } from "../dist/registry/cli-registry.js";
import { validateRegistryEntry } from "../dist/registry/descriptors.js";
import { registryPackageManifest } from "../dist/registry/manifest.js";
import { configureMcpServerRegistry } from "../dist/registry/sentropic-daemon.js";
import { runMemoryHook } from "../dist/run/memory-hook.js";
import { createCentralProtocolServer } from "../dist/runtime/mcp-central.js";
import { configuration, entry, fixture, MEMORY_ID } from "./helpers/engram-memory-contract.js";
import { fakeHostBindings } from "./helpers/fake-memory-service.mjs";
import { CAPTURE_RIGHTS, mandate, withMemoryFixture } from "./helpers/memory-session-fixture.mjs";

const { configuredMemoryRegistry, refusedMemoryService } = hostAdapter;
const limit = { timeout: 60_000 };
const POLICY = { hostScope: "host-demo", purposeRef: "purpose-demo" };
const CALLER = { sessionPseudoId: `session:${"1".repeat(64)}`, derivedWorktreeId: `wt:${"2".repeat(64)}` };
const DIGEST = `sha256:${"a".repeat(64)}`;
const coded = (code, retriable = false) => Object.assign(new Error("secret-detail"), { code, retriable });
const envelope = value => ({ ok: true, output: { schema_version: 1, value }, auditId: "audit-fixture", redactionClass: "high" });
const receipt = input => ({ commitId: "commit-1", journalCursor: "1", citation: input.citation, degraded: false, pendingOutboxUnits: 0 });
const EVENT = { entryId: "entry-1", ordinal: 1, text: "Benchmarked three eviction policies." };

/** A host port whose operations can be replaced, with every call it received. */
function port(overrides = {}) {
  const calls = [];
  const answers = {
    resolveSession: () => ({ binding: { tenant_id: "tenant-demo", workspace_id: "workspace-demo", derived_worktree_id: CALLER.derivedWorktreeId,
      session_pseudo_id: CALLER.sessionPseudoId, reader_is_local: false, reader_content_authorized: false }, enrollment: { workspace_id: "workspace-demo", enrolled: true } }),
    callTool: () => { throw new Error("unexpected tool call"); },
    ingest: receipt, ...overrides };
  return { calls, ...POLICY, timeoutMs: 2_000,
    resolveSession: async call => { calls.push({ operation: "resolveSession" }); return answers.resolveSession(call); },
    callTool: async (name, args, call) => { calls.push({ operation: name, args }); return answers.callTool(name, args, call); },
    ingest: async (input, call) => { calls.push({ operation: "ingest", input }); return answers.ingest(input, call); } };
}
const client = service => openMemoryClient(service, CALLER, { header: () => "signed-mandate" });

test("the central opens memory only from a bound host, and an unbound one is named in every launch", limit, async () => withMemoryFixture(async f => {
  const env = { HOME: f.state }, directory = join(f.state, ".config", "sentropic", "h2a"), hosts = fakeHostBindings();
  mkdirSync(directory, { recursive: true });
  const configure = memory => writeFileSync(join(directory, "config.json"), JSON.stringify({ h2a: { memory } }));
  configure({ ...POLICY, hostBindingRef: "memory-pilot" });

  const unbound = await configuredMemoryRegistry(env, hosts.create).then(() => undefined, error => error);
  assert.equal(unbound?.code, "memory_host_unbound");
  const launch = service => runMemoryHook({ phase: "launch", workspace: f.workspace, host: "claude", prompt: "Review the demo index." }, { root: f.root, principalRef: "claude:demo", service });
  assert.deepEqual(await launch(refusedMemoryService(unbound)), { prompt: "Review the demo index.",
    report: { requested: "engram", effective: "unavailable", reason: "memory-service-not-bound", code: "memory_host_unbound" } });
  assert.equal((await launch(refusedMemoryService(new Error("secret-detail")))).report.code, undefined, "only a short code is reported");

  const unregister = hosts.register("memory-pilot", () => f.mesh.adapter({ entry, builtin: fixture().memory.builtin, principals: () => "agent@demo" }));
  assert.equal((await launch((await configuredMemoryRegistry(env, hosts.create)).memory.service)).report.effective, "engram");
  unregister();
  await assert.rejects(configuredMemoryRegistry(env, hosts.create), { code: "memory_host_unbound" });

  for (const bad of [{ hostBindingRef: "Memory-Pilot" }, { hostBindingRef: "../host" }, { hostBindingRef: "a".repeat(129) }, { hostScope: " " }, { purposeRef: "\t" }]) {
    configure({ ...POLICY, hostBindingRef: "memory-pilot", ...bad });
    await assert.rejects(configuredMemoryRegistry(env, () => assert.fail("nothing opens on an invalid configuration")), { code: "invalid_parameters" }, JSON.stringify(bad));
  }
}));

test("each coded refusal of the host keeps its code and gets the reason it stands for", async () => {
  const expected = {
    memory_host_unbound: "memory-service-not-bound",
    memory_session_carrier_invalid: "memory-binding-unavailable",
    memory_caller_unverified: "memory-binding-unavailable",
    memory_session_unverified: "memory-binding-unavailable",
    session_caller_mismatch: "memory-binding-unavailable",
    memory_workspace_not_enrolled: "memory-enrollment-absent",
    memory_journal_disabled: "memory-enrollment-absent",
    memory_authority_absent: "memory-authority-absent",
    authority_unverified: "memory-authority-refused",
    memory_tool_unknown: "memory-service-unavailable",
    invalid_schema: "memory-service-unavailable",
    memory_journal_conflict: "memory-service-unavailable",
    commit_guard_failed: "memory-service-unavailable",
    session_db_refused: "memory-service-unavailable",
    memory_store_permanent: "memory-service-unavailable",
    constructor: "memory-service-unavailable"
  };
  for (const [code, reason] of Object.entries(expected)) {
    const service = port({ ingest: () => { throw coded(code); }, callTool: () => { throw coded(code); } }), opened = await client(service);
    for (const run of [() => opened.recordEvent(EVENT), () => opened.search("eviction", 8)]) {
      await assert.rejects(run(), error => error.reason === reason && error.code === code && !error.message.includes("secret-detail"), code);
    }
    assert.equal(service.calls.length, 3, `${code} is permanent: nothing is sent twice`);
    await assert.rejects(client(port({ resolveSession: () => { throw coded(code); } })), { reason, code });
  }
  await assert.rejects(client(port({ resolveSession: () => null })), { reason: "memory-binding-unavailable", code: undefined });
});

test("a transient storage fault is retried once with the same body and key", async () => {
  const failing = times => { let left = times; return answer => { if (left-- > 0) throw coded("cluster_mesh_memory_degraded", true); return answer; }; };
  const ingest = failing(1), service = port({ ingest: input => ingest(receipt(input)) });
  assert.equal((await (await client(service)).recordEvent(EVENT)).commitId, "commit-1");
  const sent = service.calls.filter(call => call.operation === "ingest").map(call => call.input);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);

  const lasting = port({ ingest: failing(5) });
  await assert.rejects((await client(lasting)).recordEvent(EVENT), { reason: "memory-service-unavailable", code: "cluster_mesh_memory_degraded" });
  assert.equal(lasting.calls.filter(call => call.operation === "ingest").length, 2, "one retry, never a loop");
  // The host decides what is transient: the same code without its flag is final.
  const final = port({ ingest: () => { throw coded("cluster_mesh_memory_degraded"); } });
  await assert.rejects((await client(final)).recordEvent(EVENT), { code: "cluster_mesh_memory_degraded" });
  assert.equal(final.calls.filter(call => call.operation === "ingest").length, 1);
});

test("a write needs an idempotency key the engine accepts, and h2a's own keys are", limit, async () => withMemoryFixture(async f => {
  const { call, calls, record } = await session(f);
  const writes = {
    capture: key => ({ idempotency_key: key, payload: {}, evidence: {} }),
    request_admission: key => ({ idempotency_key: key, candidate_id: "candidate-1" }),
    withdraw: key => ({ idempotency_key: key, candidate_id: "candidate-1", reason_ref: "fixture:reason" }),
    forget: key => ({ idempotency_key: key, record_id: "mem_a", reason_ref: "fixture:reason" })
  };
  calls.length = 0;
  for (const [name, args] of Object.entries(writes)) for (const key of ["short-key", "x".repeat(15), undefined]) {
    const { error } = await call(name, args(key));
    assert.match(error, new RegExp(`engram_memory_${name}: memory-idempotency-key-invalid`), `${name} ${key}`);
  }
  assert.ok(calls.every(name => name === "resolveSession"), "a key the engine refuses is never sent");
  assert.match((await call("forget", writes.forget("x".repeat(16)))).error, /NOT_FOUND/, "sixteen characters are enough");
  assert.equal((await record("Use a segmented LRU.")).status, "committed_pending");
}));

test("a removal is reported complete only when the host proves its projection surfaces", limit, async () => withMemoryFixture(async f => {
  const { tool, record } = await session(f);
  const admitted = async text => (await f.mesh.request("admit", { principal: "reviewer@demo", candidateId: (await record(text)).candidate_id })).record_id;
  const forget = async (record_id, key) => tool("forget", { record_id, idempotency_key: `forget:contract:${key}`, reason_ref: "fixture:reason" });

  const pending = await forget(await admitted("Use a segmented LRU."), "0001");
  assert.equal(pending.structuredContent.output.value.projection_invalidation, "pending");
  assert.deepEqual(JSON.parse(pending.content[0].text), pending.structuredContent, "the envelope itself is untouched");
  assert.match(pending.content[1]?.text ?? "", /removal not proven complete/);

  await f.mesh.request("projectionSurfaces", { proven: true });
  const complete = await forget(await admitted("Use a plain LRU."), "0002");
  assert.equal(complete.structuredContent.output.value.projection_invalidation, "complete");
  assert.equal(complete.content.length, 1);

  // `complete` without its coverage receipt proves nothing.
  const { removalProven } = await import("../dist/memory/contract.js");
  assert.equal(removalProven({ projection_invalidation: "complete", coverage_receipt_digest: DIGEST }), true);
  assert.equal(removalProven({ projection_invalidation: "complete" }), false);
  assert.equal(removalProven({ projection_invalidation: "pending", coverage_receipt_digest: DIGEST }), false);
}));

test("a bare envelope of the host reaches a validating MCP client as structured content", limit, async () => withMemoryFixture(async f => {
  const { server } = await session(f), protocol = createCentralProtocolServer(server, { call: async fn => fn() });
  const mcp = new Client({ name: "memory-contract", version: "1" }), [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([protocol.connect(a), mcp.connect(b)]);
    const listed = (await mcp.listTools()).tools.find(item => item.name === "engram_memory_search");
    assert.ok(listed.outputSchema.oneOf, "the client validates against the published schema");
    const found = await mcp.callTool({ name: "engram_memory_search", arguments: { query: "eviction" } });
    assert.equal(found.isError, false, JSON.stringify(found));
    assert.deepEqual(found.structuredContent.output.value.records, []);
    const refused = await mcp.callTool({ name: "engram_memory_get", arguments: { record_id: "mem_a" } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /engram_memory_get: NOT_FOUND/);
  } finally { await mcp.close(); await protocol.close(); }
}));

test("a removal carries the mandate that grants the lifecycle right when the session holds one", limit, async () => withMemoryFixture(async f => {
  const { call, instance, record } = await session(f), remove = key => call("forget", { record_id: "mem_a", idempotency_key: `forget:contract:${key}`, reason_ref: "fixture:reason" });
  const last = async () => (await f.mesh.request("status")).mandates.at(-1);
  await remove("0001");
  assert.deepEqual(await last(), { name: "engram_memory_forget", rights: CAPTURE_RIGHTS });
  const lifecycle = ["memory:context:assemble", "memory:lifecycle"];
  f.store.putInboxMessage(instance, mandate(f.issuer, instance, { rights: lifecycle, createdAt: "2026-12-15T20:00:00.000Z" }));
  await remove("0002");
  assert.deepEqual(await last(), { name: "engram_memory_forget", rights: lifecycle }, "an older mandate is preferred when it grants the removal");
  await call("search", { query: "eviction" });
  assert.deepEqual((await last()).rights, CAPTURE_RIGHTS, "other calls keep the most recent one");
  // Reading both messages ends neither authority: each mandate was used, so each is kept.
  for (const message of f.store.readInbox(instance)) f.store.popInboxMessage(instance, message.id);
  await remove("0003");
  assert.deepEqual((await last()).rights, lifecycle);
  assert.equal((await record("Use a segmented LRU.")).status, "committed_pending");
}));

test("the lock pins the mesh entry, and only an explicit rotation renews it for a new release", async () => {
  const directory = mkdtempSync(join(tmpdir(), "h2a-memory-lock-")), path = join(directory, "lock.json");
  try {
    const trackEntry = trackRegistryPackageManifest.entries.find(item => item.id === "sentropic.track");
    const h2aEntry = registryPackageManifest.entries.find(item => item.id === "sentropic.h2a");
    provisionBridgeLock({ lockPath: path, h2aEntry, trackEntry, memory: { entry, config: configuration } });
    const digest = () => JSON.parse(readFileSync(path, "utf8")).entries[MEMORY_ID].digest;
    assert.equal(readBridgeLock(path, entry).entries[MEMORY_ID].digest, validateRegistryEntry(entry).digest);
    const foreign = { ...entry, publisher: { packageName: "@sentropic/engram", packageVersion: "0.29.3" } };
    assert.throws(() => readBridgeLock(path, foreign), { code: "invalid_entry" }, "the memory provider is published by the mesh");

    const next = { ...entry, publisher: { ...entry.publisher, packageVersion: "0.30.26" } }, pinned = digest();
    assert.throws(() => readBridgeLock(path, next), { code: "integrity_mismatch" });
    // The central names the command that renews it.
    const config = join(directory, ".config", "sentropic", "h2a");
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "config.json"), JSON.stringify({ h2a: { memory: { ...POLICY, hostBindingRef: "memory-pilot", bridgeLockPath: path } } }));
    const builtin = fixture().memory.builtin, operation = async () => null;
    const load = async () => ({ contract: "sentropic.h2a-memory-host/v1", entry: next, builtin, resolveSession: operation, callTool: operation, ingest: operation });
    await assert.rejects(configuredMemoryRegistry({ HOME: directory }, load), error =>
      error.code === "integrity_mismatch" && error.message.includes(`h2a registry bootstrap rotate --host claude --profile default --lock ${path}`));

    const rotate = async (memoryEntry, ...flags) => {
      let out = "", err = "";
      const code = await cmdRegistry(["bootstrap", "rotate", "--host", "claude", "--lock", path, ...flags],
        { stdout: { write: text => { out += text; } }, stderr: { write: text => { err += text; } } }, { memoryEntry });
      return { code, out, err };
    };
    assert.equal((await rotate(async () => next, "--dry-run")).code, 0);
    assert.equal(digest(), pinned, "a dry run writes nothing");
    const rotated = await rotate(async () => next);
    assert.equal(rotated.code, 0, rotated.err);
    assert.equal(digest(), validateRegistryEntry(next).digest);
    assert.deepEqual(readBridgeLock(path, next).entries[MEMORY_ID].config, configuration, "the configuration is kept");
    assert.equal((await configuredMemoryRegistry({ HOME: directory }, load)).lock.entries[MEMORY_ID].digest, digest());

    const refused = await rotate(async () => foreign);
    assert.notEqual(refused.code, 0);
    assert.equal(digest(), validateRegistryEntry(next).digest);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

/** One launched session of the fixture with the six tools selected, as its MCP client uses it. */
async function session(f) {
  const calls = [], instance = "claude:lane-contract";
  const { request } = await f.launch(f.attachment({ instance: "claude:conductor" }), "lane-contract");
  const { server } = f.attachment({ instance, calls, native: f.nativeOf(request, { conversationId: "conv-contract" }) });
  f.store.putInboxMessage(instance, mandate(f.issuer, instance));
  const built = fixture();
  for (const tool of built.definition.manifest.tools) tool.outputSchema = { type: "object", ...structuredClone(findMemoryTool(tool.name).outputSchema) };
  const directory = mkdtempSync(join(f.state, "lock-")), lockPath = join(directory, "lock.json");
  provisionBridgeLock({ lockPath, h2aEntry: registryPackageManifest.entries.find(item => item.id === "sentropic.h2a"),
    trackEntry: trackRegistryPackageManifest.entries.find(item => item.id === "sentropic.track"), memory: { entry, config: configuration } });
  await configureMcpServerRegistry(server, { view: "combined", root: f.root, workspaceRoot: f.workspace, lock: readBridgeLock(lockPath, entry), memory: built.memory });
  const tool = (name, args) => server.callTool(`engram_memory_${name}`, args);
  return { server, calls, instance, tool, call: async (name, args) => { const result = await tool(name, args); return result.error ? result : result.structuredContent.output.value; },
    record: async text => { const { memory } = await f.append(server, { kind: "decision", text }); assert.ok(memory.decision, JSON.stringify(memory)); return memory.decision; } };
}

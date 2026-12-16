// MEM-C2 round 2: one memory session from launch to resume. The association is
// durable, claimed by the launched session only, and every write needs a signed
// mandate. Runs against the ISOLATED fake service, never against deployed C1.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { configureMcpServerRegistry } from "../dist/registry/sentropic-daemon.js";
import { registryPackageManifest } from "../dist/registry/manifest.js";
import { canonicalJson, sha256Hex, validateRegistryEntry } from "../dist/registry/descriptors.js";
import { runMemoryHook } from "../dist/run/memory-hook.js";
import { executeH2aRunWithAsyncSpawn } from "../dist/runtime/mcp/agent-launch.js";
import { configuration, entry, fixture } from "./helpers/engram-memory-contract.js";
import { CAPTURE_RIGHTS, ISSUER, keyPair, mandate, NEGOTIATION, register, withMemoryFixture } from "./helpers/memory-session-fixture.mjs";

const DECISION = "Use a segmented LRU eviction policy for the demo index cache.";
const QUESTION = "Which eviction policy applies to the demo index cache?";
const sha256 = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const limit = { timeout: 60_000 };

/** A conductor launches one Claude lane; the lane's own attachment is returned. */
async function lane(f, name, { conversationId = `conv-${name}`, instance = `claude:${name}`, granted = true, calls = [] } = {}) {
  const launched = await f.launch(f.attachment({ instance: "claude:conductor" }), name);
  const session = f.attachment({ instance, calls, native: f.nativeOf(launched.request, { conversationId }) });
  if (granted) f.store.putInboxMessage(instance, mandate(f.issuer, instance));
  return { ...launched, ...session, instance, pseudo: launched.result.memory.session.sessionPseudoId };
}

test("a running session delivers its journal events and an explicit decision through its own binding", limit, async () => withMemoryFixture(async f => {
  const a = await lane(f, "lane-a");
  assert.equal(a.request.memorySession, a.pseudo, "the launched session receives its association");
  assert.equal("memory" in a.request, false, "the native launcher never sees the mode");

  const plain = await f.append(a.server, { kind: "note", text: "Benchmarked three eviction policies." });
  assert.equal(plain.memory.event.delivered, true, JSON.stringify(plain));
  assert.equal(plain.memory.event.content_digest, plain.entry.contentHash, "the citation is the journal's own content digest");
  assert.equal(plain.memory.event.degraded, true, "committed, but the deployment has not proven its remote yet");
  assert.equal(plain.memory.event.pending_outbox_units, 1);
  assert.equal(plain.memory.decision, undefined, "an ordinary event proposes nothing");
  assert.deepEqual(a.calls, ["resolveSession", "ingest"], "enrollment is revalidated before the write");

  const decided = await f.append(a.server, { kind: "decision", text: DECISION });
  assert.equal(decided.memory.decision.status, "committed_pending");
  const status = await f.mesh.request("status");
  const events = Object.values(status.events);
  assert.equal(events.length, 2);
  assert.ok(events.every(item => item.citation.sessionId === a.pseudo && item.citation.ordinal > 0));
  const { payload } = status.candidates[decided.memory.decision.candidate_id];
  assert.equal(payload.citations[0].content_digest, decided.entry.contentHash);
  assert.notEqual(payload.citations[0].content_digest, sha256(DECISION));
  assert.equal(payload.citations[0].source_ref, `h2a:journal/${NEGOTIATION}/${decided.entry.sequence}`);
  assert.equal(payload.components[0].text, DECISION);

  // A conflict-of-interest declaration carries its own disclosure rules: it stays in h2a.
  const before = a.calls.length;
  await a.server.callTool("h2a_declare_conflit_interet", { negotiationId: NEGOTIATION, declaration: {} });
  assert.equal(a.calls.length, before);

  // A failing service never loses the journal entry, and says why nothing was delivered.
  await f.mesh.stop();
  const offline = await f.append(a.server, { kind: "note", text: "Service stopped." });
  assert.equal(offline.entry.body.text, "Service stopped.");
  assert.deepEqual(offline.memory, { event: { delivered: false, reason: "memory-service-unavailable", code: "ECONNREFUSED" } });
}));

test("without a valid signed mandate capture is disabled explicitly and nothing is sent", limit, async () => withMemoryFixture(async f => {
  const other = keyPair(), instance = "claude:lane-m";
  register(f.store, "agents:rogue", ["AGENTS"], other.publicKey);
  const refused = [
    ["absent", undefined],
    ["expired", mandate(f.issuer, instance, { expiresAt: "2026-01-01T00:00:00.000Z" })],
    ["unreadable expiry", mandate(f.issuer, instance, { expiresAt: "someday" })],
    ["for another instance", mandate(f.issuer, "claude:someone-else")],
    ["signed by another key", mandate(other, instance)],
    ["issued by a role without authority", mandate(other, instance, { issuer: "agents:rogue", role: "AGENTS" })],
    ["issued with an asserted role", mandate(other, instance, { issuer: "agents:rogue", role: "PRINCIPAL" })],
    ["without the capture right", mandate(f.issuer, instance, { rights: ["memory:context:assemble"] })],
    ["for another workspace", mandate(f.issuer, instance, { scope: "workspace-other" })],
    ["altered after signature", (() => { const signed = mandate(f.issuer, instance, { rights: ["read"] }); return { ...signed, body: { ...signed.body, rights: CAPTURE_RIGHTS } }; })()]
  ];
  const a = await lane(f, "lane-m", { instance, granted: false });
  for (const [label, envelope] of refused) {
    if (envelope) f.store.putInboxMessage(instance, envelope);
    const result = await f.append(a.server, { kind: "decision", text: DECISION });
    assert.ok(result.entry, label);
    assert.deepEqual(result.memory, { event: { delivered: false, reason: "memory-authority-absent" } }, label);
    if (envelope) f.store.popInboxMessage(instance, envelope.id);
  }
  assert.ok(!a.calls.includes("ingest") && !a.calls.includes("engram_memory_capture"));

  // Self-issued: a session that holds an issuing role still cannot mandate itself.
  const own = keyPair(), chief = "claude:chief";
  register(f.store, chief, ["PRINCIPAL"], own.publicKey);
  const b = await lane(f, "lane-chief", { instance: chief, granted: false });
  f.store.putInboxMessage(chief, mandate(own, chief, { issuer: chief }));
  assert.equal((await f.append(b.server, { kind: "note", text: "x" })).memory.event.reason, "memory-authority-absent");

  // A verified mandate survives its message being read, and dies with the issuer's key.
  const granted = mandate(f.issuer, instance);
  f.store.putInboxMessage(instance, granted);
  assert.equal((await f.append(a.server, { kind: "note", text: "one" })).memory.event.delivered, true);
  f.store.popInboxMessage(instance, granted.id);
  assert.equal((await f.append(a.server, { kind: "note", text: "two" })).memory.event.delivered, true);
  f.store.revokeInstanceKey(ISSUER, f.issuer.publicKey);
  assert.equal((await f.append(a.server, { kind: "note", text: "three" })).memory.event.reason, "memory-authority-absent");
}));

test("a captured decision needs one mandate that grants both the capture and its context", limit, async () => withMemoryFixture(async f => {
  const a = await lane(f, "lane-a", { granted: false }), decide = () => f.append(a.server, { kind: "decision", text: DECISION });
  const grant = (rights, createdAt) => f.store.putInboxMessage(a.instance, mandate(f.issuer, a.instance, { rights, createdAt }));
  grant(["memory:capture"], "2026-12-15T20:00:00.000Z");
  const eventOnly = await decide();
  assert.equal(eventOnly.memory.event.delivered, true, JSON.stringify(eventOnly));
  assert.deepEqual(eventOnly.memory.decision, { status: "not_captured", reason: "memory-authority-absent" });
  grant(["memory:context:assemble"], "2026-12-15T20:02:00.000Z");
  assert.equal((await decide()).memory.decision.reason, "memory-authority-absent", "two partial mandates are never combined");
  assert.ok(!a.calls.includes("engram_memory_capture"), "nothing is sent that the host must refuse");
  grant(CAPTURE_RIGHTS, "2026-12-15T20:01:00.000Z");
  assert.equal((await decide()).memory.decision.status, "committed_pending", "a later partial mandate does not hide the complete one");
}));

test("only the launched session can use its association; a session without memory makes no call", limit, async () => withMemoryFixture(async f => {
  const a = await lane(f, "lane-a", { granted: false });
  const marker = f.nativeOf(a.request).marker;
  const off = await f.launch(f.attachment({ instance: "claude:conductor" }), "lane-off", { memory: "off" });
  assert.equal("memorySession" in off.request, false);

  const silent = f.attachment({ instance: "claude:lane-off", native: f.nativeOf(off.request, { conversationId: "conv-off" }) });
  const appended = await f.append(silent.server, { kind: "note", text: "no memory here" });
  assert.deepEqual(Object.keys(appended), ["entry"]);
  assert.equal(await silent.server.callMemoryTool("engram_memory_search", { query: QUESTION }), undefined);
  assert.deepEqual(silent.calls, []);

  // First claim by the launched session, then attempts by anyone else.
  f.store.putInboxMessage(a.instance, mandate(f.issuer, a.instance));
  assert.equal((await f.append(a.server, { kind: "note", text: "mine" })).memory.event.delivered, true);
  const attempts = [
    ["a nested session that inherited the marker", { host: "claude", terminal: "h2a-lane-nested", conversationId: "conv-lane-a", marker }],
    ["another conversation in the same terminal", { host: "claude", terminal: "h2a-lane-a", conversationId: "conv-other", marker }],
    ["another instance without a conversation", { host: "claude", terminal: "h2a-lane-a", marker }],
    ["an unknown session", { host: "claude", terminal: "h2a-lane-a", conversationId: "conv-lane-a", marker: `h2a-lane-a:session:${"0".repeat(64)}` }],
    ["a malformed marker", { host: "claude", terminal: "h2a-lane-a", conversationId: "conv-lane-a", marker: "h2a-lane-a:../../escape" }]
  ];
  for (const [label, native] of attempts) {
    const thief = f.attachment({ instance: "claude:thief", native });
    f.store.putInboxMessage("claude:thief", mandate(f.issuer, "claude:thief"));
    const result = await f.append(thief.server, { kind: "note", text: "not mine" });
    assert.deepEqual(result.memory, { event: { delivered: false, reason: "memory-session-unverified" } }, label);
    assert.deepEqual(thief.calls, [], label);
  }
}));

test("a resume recovers the association of its verified conversation and stays distinct from others", limit, async () => withMemoryFixture(async f => {
  const calls = [], host = { root: f.root, principalRef: "h2a:control", service: principalRef => {
    const port = f.mesh.port("agent@demo");
    return { ...port, resolveSession: call => { calls.push(principalRef); return port.resolveSession(call); } };
  } };
  const resume = extra => runMemoryHook({ phase: "resume", workspace: f.workspace, host: "claude", ...extra }, host);
  const a = await lane(f, "lane-a"), b = await lane(f, "lane-b");
  assert.notEqual(a.pseudo, b.pseudo);
  await f.append(a.server, { kind: "note", text: "establishes conversation a" });
  await f.append(b.server, { kind: "note", text: "establishes conversation b" });

  const resumed = await resume({ conversationId: "conv-lane-a" });
  assert.equal(resumed.report.effective, "engram", JSON.stringify(resumed));
  assert.equal(resumed.report.session.sessionPseudoId, a.pseudo, "the first native resume keeps the launch identity");
  assert.equal("prompt" in resumed, false);
  assert.equal(resumed.report.recall, undefined, "no prompt, no search");
  assert.deepEqual(calls, ["claude:conductor"], "one pseudonym keeps the principal that opened it");
  assert.equal((await resume({ conversationId: "conv-lane-b" })).report.session.sessionPseudoId, b.pseudo);

  // The resumed process claims the association again, in its new terminal.
  const again = f.attachment({ instance: "claude:lane-a-again", native: { host: "claude", terminal: "h2a-resumed", conversationId: "conv-lane-a", marker: `h2a-resumed:${a.pseudo}` } });
  f.store.putInboxMessage("claude:lane-a-again", mandate(f.issuer, "claude:lane-a-again"));
  assert.equal((await f.append(again.server, { kind: "note", text: "after resume" })).memory.event.delivered, true);

  // A conversation never seen before gets its own identity, kept from then on.
  const fresh = (await resume({ conversationId: "conv-new" })).report.session.sessionPseudoId;
  assert.ok(![a.pseudo, b.pseudo].includes(fresh));
  assert.equal((await resume({ conversationId: "conv-new" })).report.session.sessionPseudoId, fresh);
  assert.notEqual((await resume({ host: "codex", conversationId: "conv-new" })).report.session.sessionPseudoId, fresh, "conversation ids belong to their host");
  assert.notEqual((await resume({})).report.session.sessionPseudoId, (await resume({})).report.session.sessionPseudoId, "an unknown conversation is never shared");

  // Codex exposes no conversation to its attachment: the run registry names the launch it resumes.
  const codex = await f.launch(f.attachment({ instance: "claude:conductor" }), "lane-codex", { profile: "codex" });
  const launchedAs = codex.request.memorySession;
  assert.equal((await resume({ host: "codex", conversationId: "thread-1", launchedAs })).report.session.sessionPseudoId, launchedAs);
  assert.equal((await resume({ host: "codex", conversationId: "thread-1" })).report.session.sessionPseudoId, launchedAs);
  assert.notEqual((await resume({ host: "codex", conversationId: "thread-2", launchedAs })).report.session.sessionPseudoId, launchedAs,
    "an association already bound to one conversation is never moved to another");

  // An unavailable service changes nothing durable and is reported.
  const files = () => readdirSync(join(f.root, "memory", "sessions")).sort().map(name => [name, readFileSync(join(f.root, "memory", "sessions", name), "utf8")]);
  const before = files();
  await f.mesh.stop();
  const down = await resume({ conversationId: "conv-lane-a" });
  assert.equal(down.report.reason, "memory-service-unavailable");
  assert.deepEqual(files(), before);
}));

test("the launched process receives its own association and never an inherited one", async () => {
  const request = { profile: "codex", name: "lane-a", workspace: process.cwd(), prompt: "x", background: true, gateway: "off", headless: true, h2aSidecar: false };
  const inherited = { PATH: process.env.PATH, H2A_MEMORY_SESSION: `h2a-conductor:session:${"1".repeat(64)}` }, pseudo = `session:${"2".repeat(64)}`;
  const markerOf = async extra => {
    let env, args;
    const spawn = (_command, argv, options) => { ({ env } = options); args = argv; throw new Error("captured"); };
    await assert.rejects(executeH2aRunWithAsyncSpawn({ ...request, ...extra }, spawn, 1_000, inherited), /captured/);
    assert.ok(!args.join(" ").includes("session:"), "the association is never a native argument");
    return env.H2A_MEMORY_SESSION;
  };
  assert.equal(await markerOf({ memorySession: pseudo }), `h2a-lane-a:${pseudo}`);
  assert.equal(await markerOf({}), undefined);
});

const lockWithMemory = () => {
  const entries = [registryPackageManifest.entries.find(item => item.id === "sentropic.h2a"), entry];
  const configs = [{ mode: "shared-central", serviceBindingRef: "h2a-local-central" }, { ...configuration }];
  return { format: "h2a.registry-bridge-lock/v1", lockVersion: 1, revision: 1, host: "claude", profile: "default", bridge: { command: "h2a", args: [] },
    selection: entries.map(item => ({ kind: "mcp", id: item.id, entryVersion: item.entryVersion })),
    entries: Object.fromEntries(entries.map((item, index) => [item.id, { digest: validateRegistryEntry(item).digest, config: configs[index], configDigest: sha256Hex(canonicalJson(configs[index])) }])),
    compatibility: { hostFeatures: ["stdio", "streamable-http"], protocolVersions: ["2025-06-18"] } };
};

test("in-session memory tools are stamped, verify what a capture cites, and a forgotten record is gone from search and get", limit, async () => withMemoryFixture(async f => {
  const a = await lane(f, "lane-a"), builtin = fixture();
  await configureMcpServerRegistry(a.server, { view: "combined", root: f.root, workspaceRoot: f.workspace, lock: lockWithMemory(), memory: builtin.memory });
  const call = async (name, args) => {
    const result = await a.server.callTool(`engram_memory_${name}`, args);
    return result.error ? { error: result.error } : result.structuredContent.output.value;
  };
  const event = await f.append(a.server, { kind: "note", text: "Segmented LRU had the best hit rate." });
  const { source_ref, content_digest } = event.memory.event;
  const capture = (citation, key) => call("capture", { idempotency_key: key,
    payload: { schema_version: 2, valid_time: { t: 0 }, components: [{ component_id: "decision", kind: "decision", text: DECISION, citation_ids: ["source"] }],
      primary_component_id: "decision", primary_event: { at: 0, type_ref: "h2a:decision", citation_id: "source" },
      citations: [{ citation_id: "source", locator: { scheme: "line", value: "1" }, ...citation }] },
    evidence: { evidence_ref: citation.source_ref, evidence_digest: citation.content_digest, citation_ids: ["source"] } });

  mkdirSync(join(f.workspace, "notes"));
  writeFileSync(join(f.workspace, "notes", "meeting.md"), "Segmented LRU was chosen.\n");
  const before = a.calls.length;
  for (const citation of [
    { source_ref, content_digest: sha256(DECISION) },
    { source_ref: `h2a:journal/${NEGOTIATION}/999`, content_digest },
    { source_ref: "https://example.invalid/notes", content_digest },
    { source_ref: "workspace:notes/meeting.md", content_digest: sha256("something else") },
    { source_ref: "workspace:../../../package.json", content_digest }
  ]) assert.match((await capture(citation, `capture:refused:${citation.source_ref}`)).error, /engram_memory_capture: memory-citation-unverified/);
  assert.ok(!a.calls.slice(before).includes("engram_memory_capture"), "an unverified citation never reaches the service");

  const captured = await capture({ source_ref, content_digest }, "capture:lane-a:0001");
  assert.equal(captured.status, "committed_pending");
  assert.equal((await capture({ source_ref: "workspace:notes/meeting.md", content_digest: sha256("Segmented LRU was chosen.\n") }, "capture:lane-a:0002")).status, "committed_pending");
  assert.equal((await call("request_admission", { candidate_id: captured.candidate_id, idempotency_key: "admission:lane-a:0001" })).outcome.status, "pending_adjudication");
  const { record_id } = await f.mesh.request("admit", { principal: "reviewer@demo", candidateId: captured.candidate_id });

  assert.deepEqual((await call("search", { query: QUESTION })).records.map(item => item.record.record_id), [record_id]);
  assert.equal((await call("get", { record_id })).record.record_id, record_id);
  assert.match((await call("search", { query: QUESTION, purpose_ref: "purpose-forged" })).error, /memory-purpose-unapproved/);
  assert.match((await call("withdraw", { candidate_id: captured.candidate_id, idempotency_key: "withdraw:lane-a:0001", reason_ref: "fixture:reason" })).error, /ILLEGAL_TRANSITION/);
  const forgotten = await call("forget", { record_id, idempotency_key: "forget:lane-a:0001", reason_ref: "fixture:reason" });
  assert.equal(forgotten.receipt.to_state, "tombstoned");
  assert.equal(forgotten.projection_invalidation, "pending");
  assert.deepEqual((await call("search", { query: QUESTION })).records, []);
  assert.match((await call("get", { record_id })).error, /NOT_FOUND/);

  assert.equal(builtin.calls.length, 0, "an associated session never uses the unstamped path");
  assert.deepEqual(Object.keys((await f.mesh.request("status")).sessions), [a.pseudo], "every call named this session");

  // A session without an association keeps the round-1 builtin path.
  const off = await f.launch(f.attachment({ instance: "claude:conductor" }), "lane-off", { memory: "off" });
  const plain = f.attachment({ instance: "claude:lane-off", native: f.nativeOf(off.request, { conversationId: "conv-off" }) });
  await configureMcpServerRegistry(plain.server, { view: "combined", root: f.root, workspaceRoot: f.workspace, lock: lockWithMemory(), memory: builtin.memory });
  await plain.server.callTool("engram_memory_search", { query: QUESTION });
  assert.deepEqual(plain.calls, []);
  assert.deepEqual(builtin.calls.map(item => item.capabilityRef), ["engram_memory_search"]);
}));

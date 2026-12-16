// MEM-C2 round 2: both launch surfaces reach memory through the real central.
// The host adapter is an injected stand-in for the one C1 must publish.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { centralMemoryHook } from "../dist/memory/central-client.js";
import { composeMemoryRegistration, configuredMemoryRegistry } from "../dist/memory/host-adapter.js";
import { authenticatedHttpRequest } from "../dist/runtime/handover/authenticated-http.js";
import { startCentralMcpServer } from "../dist/runtime/mcp-central.js";
import { bridgeCentralMcpStdio } from "../dist/runtime/mcp-central-client.js";
import { captureCentralAttachment } from "../dist/runtime/mcp-central-context.js";
import { centralMcpMarkerPath, readCentralClientMarker } from "../dist/runtime/mcp-central-discovery.js";
import { canonicalize } from "../dist/canonical.js";
import { runCentralMcpServe } from "../dist/cli.js";
import * as installedMesh from "@sentropic/cluster-mesh";
import { entry, fixture } from "./helpers/engram-memory-contract.js";
import { mandate, NEGOTIATION, WORKSPACE, withMemoryFixture } from "./helpers/memory-session-fixture.mjs";

const DECISION = "Use a segmented LRU eviction policy for the demo index cache.";
const QUESTION = "Which eviction policy applies to the demo index cache?";
const POLICY = { hostScope: "host-demo", purposeRef: "purpose-demo" };
const limit = { timeout: 120_000 };
/** What an installed mesh answers while no deployment has bound its memory host. */
const UNBOUND = typeof installedMesh.createH2AMemoryHostAdapterV1 === "function" ? "memory_host_unbound" : "missing_binding";

/** A real central on an isolated runtime directory; `memory` is its trusted registration. */
async function withCentral(f, options, fn) {
  const runtimeBase = join(f.state, "runtime"), physicalPrefix = join(f.state, "prefix");
  for (const path of [runtimeBase, physicalPrefix]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const central = await startCentralMcpServer({ root: f.root, runtimeBase, physicalPrefix, env: {}, ...options });
  try { return await fn({ central, paths: { runtimeBase } }); }
  finally { await central.stop(); }
}
const hosted = (f, calls, principals = () => "agent@demo") =>
  composeMemoryRegistration(f.mesh.adapter({ entry, builtin: fixture().memory.builtin, principals, calls }), POLICY);

/** One stdio client bridged to the central by the real shim. */
async function client(f, paths, env, fn) {
  const input = new PassThrough(), output = new PassThrough(), controller = new AbortController(), waiting = new Map();
  let buffer = "", id = 0;
  output.on("data", data => {
    buffer += data;
    for (let newline; (newline = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(newline + 1)) {
      const frame = JSON.parse(buffer.slice(0, newline));
      waiting.get(frame.id)?.(frame); waiting.delete(frame.id);
    }
  });
  const attachment = captureCentralAttachment(f.root, f.workspace, { host: "claude", "auto-open": "true" }, env);
  const serving = bridgeCentralMcpStdio({ ...paths, stdin: input, stdout: output, signal: controller.signal, workspaceRoot: f.workspace, attachment });
  const request = (method, params) => new Promise(resolve => { waiting.set(++id, resolve); input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  const call = async (name, args = {}) => JSON.parse((await request("tools/call", { name, arguments: args })).result.content[0].text);
  try {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "memory-test", version: "1" } });
    let identity;
    for (let attempt = 0; attempt < 200 && identity?.state !== "identity_ready"; attempt++) {
      identity = await call("h2a_identity_status");
      if (identity.state !== "identity_ready") await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(identity.state, "identity_ready", JSON.stringify(identity));
    return await fn(call, identity.instance);
  } finally { controller.abort(); input.end(); await serving; output.destroy(); }
}

test("a CLI launch recalls once through the authenticated central and reports an unreachable one", limit, async () => withMemoryFixture(async f => {
  const calls = [], input = { phase: "launch", workspace: f.workspace, host: "codex", prompt: QUESTION };
  const { paths, first } = await withCentral(f, { registry: { memory: hosted(f, calls) } }, async ({ paths }) => {
    const first = await centralMemoryHook(input, paths);
    assert.equal(first.report.effective, "engram", JSON.stringify(first));
    assert.equal(first.report.recall.results, 0);
    assert.equal(first.prompt, QUESTION);
    assert.deepEqual(calls.map(item => item.name ?? item.method), ["resolveSession", "engram_memory_search"], "one resolution and one recall per launch");
    assert.ok(calls.every(item => item.principalRef === "h2a:control" && item.headers.length === 0));

    // The route belongs to the control principal: no attachment can launch on its behalf.
    const markerPath = centralMcpMarkerPath(paths), marker = readCentralClientMarker(markerPath);
    const refused = await authenticatedHttpRequest(markerPath, marker, new URL("/_h2a-central/memory", marker.endpoint),
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), attachmentId: "attachment-demo" });
    assert.equal(refused.status, 403);
    for (const bad of [{ ...input, phase: "admit" }, { ...input, workspace: "relative" }, { ...input, principalRef: "forged" }, { ...input, launchedAs: "x" }]) {
      assert.deepEqual((await centralMemoryHook(bad, paths)).report, { requested: "engram", effective: "unavailable", reason: "memory-binding-unavailable", code: "launch_invalid" });
    }
    assert.equal(calls.length, 2, "a refused launch reaches nothing");
    return { paths, first };
  });
  const down = await centralMemoryHook(input, paths);
  assert.deepEqual(down, { prompt: QUESTION, report: { requested: "engram", effective: "unavailable", reason: "memory-central-unreachable" } });

  // The association outlives the central that created it.
  await withCentral(f, { registry: { memory: hosted(f, calls) } }, async ({ paths }) => {
    const resumed = await centralMemoryHook({ phase: "resume", workspace: f.workspace, host: "codex", conversationId: "thread-1", launchedAs: first.report.session.sessionPseudoId }, paths);
    assert.equal(resumed.report.session?.sessionPseudoId, first.report.session.sessionPseudoId, JSON.stringify(resumed));
  });
  await withCentral(f, {}, async ({ paths }) => {
    assert.equal((await centralMemoryHook(input, paths)).report.reason, "memory-service-not-bound");
  });
}));

test("freshH2aSessionRecallsThroughTheRealCentralAfterItsRestart", limit, async () => withMemoryFixture(async f => {
  const calls = [], launched = [];
  const options = { registry: { memory: hosted(f, calls) }, runExecutor: request => {
    launched.push(request);
    return { ok: true, state: "started", launchId: request.name, session: { id: request.name, pid: process.pid } };
  } };
  const run = (call, name, prompt) => call("h2a_run", { profile: "claude", name, workspace: f.workspace, prompt, background: true, gateway: "off", headless: true, h2aSidecar: false, memory: "engram" });
  const candidate = await withCentral(f, options, async ({ paths }) => {
    const first = await client(f, paths, { CLAUDE_CODE_SESSION_ID: "conv-conductor" }, async (call, instance) => {
      const result = await run(call, "lane-a", "Compare eviction policies.");
      assert.equal(result.memory?.effective, "engram", JSON.stringify(result));
      assert.ok(calls.every(item => item.principalRef === instance), "the service is scoped to the verified attachment");
      return { instance, pseudo: result.memory.session.sessionPseudoId };
    });
    calls.length = 0;
    const marker = `h2a-lane-a:${launched[0].memorySession}`;
    return client(f, paths, { CLAUDE_CODE_SESSION_ID: "conv-lane-a", H2A_NATIVE_PTY_SESSION: "h2a-lane-a", H2A_MEMORY_SESSION: marker }, async (call, instance) => {
      assert.notEqual(instance, first.instance);
      f.store.putInboxMessage(instance, mandate(f.issuer, instance));
      const result = await call("h2a_append_journal", { negotiationId: NEGOTIATION, payload: { id: "decision-event", type: "event",
        actor: { instance, role: "AGENTS", scope: WORKSPACE }, body: { kind: "decision", text: DECISION }, createdAt: "2026-12-15T21:00:00.000Z" } });
      assert.equal(result.memory?.decision?.status, "committed_pending", JSON.stringify(result));
      assert.ok(calls.every(item => item.principalRef === first.instance), "one pseudonym is presented under one principal");
      assert.deepEqual(calls.filter(item => item.method === "ingest").map(item => item.headers), [["X-Sentropic-H2A-Mandate"]]);
      return result.memory.decision.candidate_id;
    });
  });
  await f.mesh.request("admit", { principal: "reviewer@demo", candidateId: candidate });
  await f.mesh.restart();
  await withCentral(f, options, async ({ paths }) => client(f, paths, { CLAUDE_CODE_SESSION_ID: "conv-other" }, async call => {
    const result = await run(call, "lane-b", QUESTION);
    assert.equal(result.memory.recall?.details, 1, JSON.stringify(result));
    assert.notEqual(result.memory.session.sessionPseudoId, launched[0].memorySession);
    assert.ok(launched.at(-1).prompt.startsWith(QUESTION) && launched.at(-1).prompt.includes(DECISION));
  }));
}));

test("a central whose memory cannot be composed serves without it and says why", limit, async () => withMemoryFixture(async f => {
  const config = join(f.state, ".config", "sentropic", "h2a"), runtimeBase = join(f.state, "runtime"), physicalPrefix = join(f.state, "prefix");
  for (const path of [config, runtimeBase, physicalPrefix]) mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(config, "config.json"), JSON.stringify({ h2a: { memory: { ...POLICY, hostBindingRef: "memory-pilot" } } }));
  const stderr = new PassThrough(), controller = new AbortController();
  let log = "";
  stderr.on("data", data => { log += data; });
  const serving = runCentralMcpServe({ root: f.root, "runtime-base": runtimeBase }, { stderr, env: { HOME: f.state }, signal: controller.signal, physicalPrefix });
  try {
    for (let attempt = 0; attempt < 300 && !log.includes("listening on"); attempt++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.match(log, new RegExp(`memory is not configured: ${UNBOUND}: `));
    const { report } = await centralMemoryHook({ phase: "launch", workspace: f.workspace, host: "codex", prompt: QUESTION }, { runtimeBase });
    assert.deepEqual(report, { requested: "engram", effective: "unavailable", reason: "memory-service-not-bound", code: UNBOUND }, log);
  } finally { controller.abort(); await serving; }
  assert.equal(await serving, 0);
}));

test("the mandate header carries the exact JCS bytes of the signed envelope", async () => withMemoryFixture(async f => {
  const { mandateHeader } = await import("../dist/memory/mandate.js");
  const envelope = mandate(f.issuer, "claude:demo"), { signatures: _signatures, ...view } = envelope;
  const text = Buffer.from(mandateHeader(envelope), "base64url").toString("utf8"), carrier = JSON.parse(text);
  assert.deepEqual(Object.keys(carrier), ["envelopeDigest", "wireEnvelope"]);
  assert.equal(canonicalize(carrier), text);
  assert.deepEqual(carrier.wireEnvelope, envelope);
  assert.equal(carrier.envelopeDigest, (await import("../dist/canonical.js")).computeHash(view));
  assert.equal(mandateHeader(mandate(f.issuer, "claude:demo", { id: "é" })), undefined, "bytes that C1 would normalize are not sent");
  assert.equal(mandateHeader(mandate(f.issuer, "claude:demo", { conditions: { note: "x".repeat(8_192) } })), undefined, "over the header budget");
}));

test("the central composes memory only from trusted configuration and a complete adapter", async () => withMemoryFixture(async f => {
  const adapter = f.mesh.adapter({ entry, builtin: fixture().memory.builtin, principals: () => "agent@demo" });
  const registration = composeMemoryRegistration(adapter, POLICY);
  assert.deepEqual(Object.keys(registration).sort(), ["builtin", "entry", "service"]);
  assert.equal(registration.service("claude:demo").purposeRef, "purpose-demo");
  for (const broken of [{ ...adapter, contract: "other/v1" }, { ...adapter, ingest: undefined }, { ...adapter, builtin: undefined }]) {
    assert.throws(() => composeMemoryRegistration(broken, POLICY), /invalid_entry/);
  }
  for (const policy of [{ ...POLICY, hostScope: "" }, { ...POLICY, purposeRef: undefined }, { ...POLICY, timeoutMs: 0 }]) {
    assert.throws(() => composeMemoryRegistration(adapter, policy), /invalid_parameters/);
  }

  const config = join(f.state, ".config", "sentropic", "h2a"), env = { HOME: f.state };
  let loads = 0;
  const load = async options => { loads++; assert.deepEqual(options, { hostBindingRef: "memory-pilot" }); return adapter; };
  assert.equal(await configuredMemoryRegistry(env, load), undefined, "no configuration, no memory");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.json"), JSON.stringify({ h2a: { central: {} } }));
  assert.equal(await configuredMemoryRegistry(env, load), undefined);
  assert.equal(loads, 0);
  writeFileSync(join(config, "config.json"), JSON.stringify({ h2a: { memory: { ...POLICY, hostBindingRef: "memory-pilot" } } }));
  const registry = await configuredMemoryRegistry(env, load);
  assert.deepEqual(Object.keys(registry), ["memory"]);
  assert.equal(registry.memory.service("claude:demo").hostScope, "host-demo");
  // No deployment bound a host in this process: configured memory says so instead of pretending.
  await assert.rejects(configuredMemoryRegistry(env), { code: UNBOUND });
  writeFileSync(join(config, "config.json"), JSON.stringify({ h2a: { memory: { ...POLICY, hostBindingRef: "memory-pilot", tenant: "forged" } } }));
  await assert.rejects(configuredMemoryRegistry(env, load), /invalid_parameters/);
}));

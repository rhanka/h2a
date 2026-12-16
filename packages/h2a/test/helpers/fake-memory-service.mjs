// Isolated stand-in for the deployed memory service (MEM-C2 tests only).
//
// It runs as its OWN process over a durable JSON file, so a "mesh restart" is a
// real process death followed by a new process reading what was committed.
// Wire shapes follow the published contracts: the six `engram_memory_*` inputs
// and their result envelope, the closed `sentropic.h2a.session` carrier, the
// host-built `SessionContextBindingV1`, the session-front ingest input and the
// `X-Sentropic-H2A-Mandate` carrier, whose signature is really verified here.
// Refusals follow the C1 host contract `sentropic.h2a-memory-host/v1`: the host
// throws its own codes, and an envelope only ever speaks about the record.
// Every principal, workspace and text in here is fictitious.
import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { canonicalize } from "../../dist/canonical.js";

export const SESSION_META_KEY = "sentropic.h2a.session";
/** Engram 0.29 refuses a shorter key, although the published schema admits four characters. */
const MIN_KEY = 16;
const ISSUED_AT = "2026-12-15T22:00:00.000Z";
const PRINCIPALS = {
  "agent@demo": { tenant: "tenant-demo", workspace: "workspace-demo" },
  "other@demo": { tenant: "tenant-demo", workspace: "workspace-other" },
  "reviewer@demo": { tenant: "tenant-demo", workspace: "workspace-demo", reviewer: true },
  "owner@demo": { tenant: "tenant-demo", workspace: "workspace-demo", owner: true }
};
const sha256 = text => "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
const closed = (value, required, optional = []) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return required.every(key => value[key] !== undefined) && keys.every(key => required.includes(key) || optional.includes(key));
};
const hostRefusal = code => { throw Object.assign(new Error("host refusal"), { code, retriable: false }); };
/** Complete mutation receipt of the published withdraw and forget outputs. */
const receiptOf = (operation, from_state, to_state, cursor) => ({ event_id: `event-${cursor}`, operation, from_state, to_state, cursor,
  event_digest: sha256(`event-${cursor}`), authorization_receipt_digest: sha256("authorization"), transaction_receipt_digest: sha256(`transaction-${cursor}`) });

function serve(storePath) {
  const state = existsSync(storePath)
    ? JSON.parse(readFileSync(storePath, "utf8"))
    : { generation: 0, enrolled: {}, audit: [], sessions: {}, events: {}, candidates: {}, keys: {}, trust: {}, sequence: 0, healthy: false, surfaces: false, faults: [] };
  state.generation += 1;
  const commit = () => {
    writeFileSync(`${storePath}.next`, JSON.stringify(state));
    renameSync(`${storePath}.next`, storePath);
  };
  commit();
  const ok = value => ({ ok: true, output: { schema_version: 1, value }, auditId: "audit-fixture", redactionClass: "high" });
  const refuse = code => ({ ok: false, auditId: "audit-fixture", redactionClass: "high", error: { code, message: "fixture refusal", retriable: false } });
  const scopeOf = who => `${who.tenant}/${who.workspace}`;

  /** The signed mandate of the header; undefined without one, null when it does not verify. */
  function mandateOf(headers) {
    const encoded = headers?.["X-Sentropic-H2A-Mandate"];
    if (encoded === undefined) return undefined;
    try {
      const text = Buffer.from(encoded, "base64url").toString("utf8"), carrier = JSON.parse(text);
      if (encoded.length > 8192 || Buffer.from(text, "utf8").toString("base64url") !== encoded || canonicalize(carrier) !== text ||
          !closed(carrier, ["wireEnvelope", "envelopeDigest"])) return null;
      const { signatures, ...view } = carrier.wireEnvelope, message = canonicalize(view);
      if (sha256(message) !== carrier.envelopeDigest || view.artifactKind !== "MANDATE" || !["PRINCIPAL", "EXECUTIF"].includes(view.actor.role)) return null;
      const signed = signatures.length > 0 && signatures.every(item => item.by === view.actor.instance && state.trust[item.by] &&
        verify(null, Buffer.from(message, "utf8"), createPublicKey(state.trust[item.by]), Buffer.from(item.value, "base64")));
      return signed && (view.body.expiresAt === undefined || Date.parse(view.body.expiresAt) > Date.now()) ? view.body : null;
    } catch { return null; }
  }

  /** The host builds the binding from the verified principal and the closed carrier, or throws its refusal. */
  function bind(principal, who, meta, headers) {
    const carrier = meta?.[SESSION_META_KEY];
    if (!closed(carrier, ["sessionPseudoId", "derivedWorktreeId"]) || !/^wt:[0-9a-f]{64}$/.test(carrier.derivedWorktreeId) ||
        Object.keys(meta).length !== 1) hostRefusal("memory_session_carrier_invalid");
    if (!who) hostRefusal("memory_caller_unverified");
    // A mandate that cannot assemble this workspace's context gives no binding at all.
    const mandate = mandateOf(headers);
    if (mandate === null || (mandate && (!mandate.rights.includes("memory:context:assemble") || mandate.scope !== who.workspace))) hostRefusal("memory_session_unverified");
    // The first principal of a session keeps it, with its worktree.
    const owner = JSON.stringify([principal, carrier.derivedWorktreeId]), noted = state.sessions[carrier.sessionPseudoId];
    if (noted !== undefined && noted !== owner) hostRefusal("memory_session_unverified");
    if (noted === undefined) { state.sessions[carrier.sessionPseudoId] = owner; commit(); }
    return {
      tenant_id: who.tenant, workspace_id: who.workspace, derived_worktree_id: carrier.derivedWorktreeId,
      session_pseudo_id: carrier.sessionPseudoId, reader_is_local: false, reader_content_authorized: false,
      ...(mandate ? { role_ref: mandate.role, mandate_digest: sha256(canonicalize(mandate)) } : {})
    };
  }
  const recordOf = entry => ({
    record_id: entry.record_id, schema_version: 2, purpose_ref: entry.payload.purpose_ref, components: entry.payload.components,
    primary_component_id: entry.payload.primary_component_id, primary_event: entry.payload.primary_event,
    citations: entry.payload.citations, recorded_at: entry.recorded_at, record_digest: entry.record_digest
  });

  const requireEnrolled = who => { if (!state.enrolled[scopeOf(who)]) hostRefusal("memory_workspace_not_enrolled"); };
  /** One planned transient fault of the storage, consumed by the next operation of that name. */
  const injected = name => {
    const index = state.faults.indexOf(name);
    if (index < 0) return;
    state.faults.splice(index, 1); commit();
    throw Object.assign(new Error("transient"), { code: "cluster_mesh_memory_degraded", retriable: true });
  };

  const tools = {
    engram_memory_capture(who, args) {
      if (!closed(args, ["idempotency_key", "payload", "evidence"]) ||
          !closed(args.payload, ["schema_version", "purpose_ref", "valid_time", "components", "primary_component_id", "primary_event", "citations"], ["retention", "reconciliation"])) return refuse("INVALID_SCHEMA");
      const key = `${scopeOf(who)}:${args.idempotency_key}`;
      if (state.keys[key]) return ok({ status: "duplicate_exact", candidate_id: state.keys[key], cursor: String(state.sequence), transaction_receipt_digest: sha256(key) });
      const candidate_id = `candidate-${++state.sequence}`;
      state.keys[key] = candidate_id;
      state.candidates[candidate_id] = { scope: scopeOf(who), state: "pending", payload: args.payload };
      commit();
      return ok({ status: "committed_pending", candidate_id, cursor: String(state.sequence), transaction_receipt_digest: sha256(key) });
    },
    engram_memory_request_admission(who, args) {
      const entry = state.candidates[args?.candidate_id];
      if (!closed(args, ["candidate_id", "idempotency_key"])) return refuse("INVALID_SCHEMA");
      if (!entry || entry.scope !== scopeOf(who)) return refuse("NOT_FOUND");
      // Requesting admission never admits: the reviewer decides elsewhere.
      return ok({ outcome: { status: "pending_adjudication", candidate_id: args.candidate_id, cursor: String(state.sequence),
        decision_receipt_digest: sha256("pending"), transaction_receipt_digest: sha256(args.idempotency_key) }, replayed: false });
    },
    engram_memory_search(who, args) {
      if (!closed(args, ["query", "purpose_ref"], ["limit", "max_packet_bytes", "capability_policy", "page_cursor"])) return refuse("INVALID_SCHEMA");
      const words = new Set(args.query.toLowerCase().match(/[a-z]{4,}/g) ?? []);
      const records = Object.values(state.candidates)
        .filter(entry => entry.scope === scopeOf(who) && entry.state === "accepted_current" && entry.payload.purpose_ref === args.purpose_ref)
        .map(entry => ({ entry, score: (entry.payload.components[0].text.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter(word => words.has(word)).length }))
        .filter(match => match.score > 0).sort((a, b) => b.score - a.score).slice(0, args.limit ?? 10)
        .map((match, index) => ({ record: recordOf(match.entry), redacted_fields: [], redaction_receipt_digest: sha256("none"), score: match.score, rank: index + 1 }));
      const ids = records.map(item => item.record.record_id), cursor = String(state.sequence);
      return ok({ records, rank_receipt: { request_digest: sha256(JSON.stringify(args)), authorization_receipt_digest: sha256("authorization"),
        profile: "offline_lexical_v1", profile_version: "1", profile_config_digest: sha256("profile"), valid_as_of: Date.parse(ISSUED_AT), system_as_of: cursor,
        snapshot_id: `snapshot-${cursor}`, snapshot_digest: sha256(cursor), candidate_count: ids.length, candidate_ids_digest: sha256([...ids].sort().join()),
        scoring_formula_ref: "fixture:word-overlap", ordered_ids_digest: sha256(ids.join()), revalidation_receipt_digest: sha256("revalidation"),
        projection_receipt_digests: [sha256("projection")], issued_at: ISSUED_AT, receipt_digest: sha256(`rank-${cursor}`) },
        response_digest: sha256(JSON.stringify(records)) });
    },
    engram_memory_get(who, args) {
      if (!closed(args, ["record_id", "purpose_ref"], ["max_packet_bytes"])) return refuse("INVALID_SCHEMA");
      const entry = Object.values(state.candidates).find(item => item.record_id === args.record_id);
      if (!entry || entry.scope !== scopeOf(who) || entry.state !== "accepted_current") return refuse("NOT_FOUND");
      const cursor = String(state.sequence);
      return ok({ record: recordOf(entry), redacted_fields: [], redaction_receipt_digest: sha256("none"),
        read_receipt: { record_id: entry.record_id, record_digest: entry.record_digest, valid_as_of: Date.parse(ISSUED_AT), system_as_of: cursor,
          validated_through_cursor: cursor, authorization_receipt_digest: sha256("authorization"), revalidation_receipt_digest: sha256("revalidation"),
          checked_at: ISSUED_AT, receipt_digest: sha256(`read-${cursor}`) }, packet_digest: sha256(entry.record_id) });
    },
    engram_memory_withdraw(who, args) {
      const entry = state.candidates[args?.candidate_id];
      if (!closed(args, ["candidate_id", "idempotency_key", "reason_ref"])) return refuse("INVALID_SCHEMA");
      if (!entry || entry.scope !== scopeOf(who)) return refuse("NOT_FOUND");
      // Published contract: withdraw only leaves `pending`.
      if (entry.state !== "pending") return refuse("ILLEGAL_TRANSITION");
      entry.state = "withdrawn"; state.sequence++; commit();
      return ok({ receipt: receiptOf("withdraw", "pending", "withdrawn", String(state.sequence)), replayed: false, key_destruction: "complete" });
    },
    engram_memory_forget(who, args) {
      const entry = Object.values(state.candidates).find(item => item.record_id === args?.record_id);
      if (!closed(args, ["record_id", "idempotency_key", "reason_ref"])) return refuse("INVALID_SCHEMA");
      if (!entry || entry.scope !== scopeOf(who)) return refuse("NOT_FOUND");
      const from_state = entry.state;
      entry.state = "tombstoned"; state.sequence++; commit();
      // Complete only when the deployment proved its projection surfaces up to the tombstone.
      return ok({ receipt: receiptOf("tombstone", from_state, "tombstoned", String(state.sequence)), replayed: false,
        ...(state.surfaces ? { projection_invalidation: "complete", coverage_receipt_digest: sha256(`coverage-${state.sequence}`) } : { projection_invalidation: "pending" }) });
    }
  };

  const methods = {
    status: () => ({ pid: process.pid, generation: state.generation, events: state.events, candidates: state.candidates, sessions: state.sessions, audit: state.audit, mandates: state.mandates ?? [] }),
    resolveSession({ principal, meta, headers }) {
      injected("resolveSession");
      const who = PRINCIPALS[principal];
      let binding;
      // The reason of a host refusal stays with the deployment; a storage fault is never an answer.
      try { binding = bind(principal, who, meta, headers); } catch { return null; }
      return { binding, enrollment: { enrolled: state.enrolled[scopeOf(who)] === true, workspace_id: who.workspace } };
    },
    callTool({ principal, meta, headers, name, args }) {
      const who = PRINCIPALS[principal], capture = name === "engram_memory_capture";
      if (!Object.hasOwn(tools, name)) hostRefusal("memory_tool_unknown");
      if (capture && mandateOf(headers) === undefined) hostRefusal("memory_authority_absent");
      bind(principal, who, meta, headers);
      requireEnrolled(who);
      if (capture && !mandateOf(headers).rights.includes("memory:capture")) hostRefusal("authority_unverified");
      injected(name);
      if (args?.idempotency_key !== undefined && !(args.idempotency_key.length >= MIN_KEY)) return refuse("INVALID_SCHEMA");
      state.mandates = [...(state.mandates ?? []), { name, rights: mandateOf(headers)?.rights }];
      return tools[name](who, args);
    },
    ingest({ principal, meta, headers, input }) {
      const who = PRINCIPALS[principal], binding = bind(principal, who, meta);
      requireEnrolled(who);
      const mandate = mandateOf(headers);
      if (mandate === undefined) hostRefusal("memory_authority_absent");
      if (!mandate?.rights.includes("memory:capture") || mandate.scope !== who.workspace) hostRefusal("authority_unverified");
      if (!closed(input, ["citation", "metamodelClass", "payloadDigestSha256", "idempotencyKey"], ["transcriptUtf8"]) ||
          input.citation.sessionId !== binding.session_pseudo_id || !(input.citation.ordinal >= 1) || sha256(input.transcriptUtf8) !== input.citation.contentDigest) {
        hostRefusal("invalid_schema");
      }
      injected("ingest");
      state.events[input.idempotencyKey] ??= { commitId: `commit-${++state.sequence}`, journalCursor: String(state.sequence), citation: input.citation };
      commit();
      const { commitId, journalCursor, citation } = state.events[input.idempotencyKey];
      // Degraded until the deployment has proven its remote once.
      return { commitId, journalCursor, citation, degraded: !state.healthy, pendingOutboxUnits: state.healthy ? 0 : Object.keys(state.events).length };
    },
    // Deployment side: a proven remote, projection surfaces, planned faults.
    refreshHealth() { state.healthy = true; commit(); return { healthy: true }; },
    projectionSurfaces({ proven }) { state.surfaces = proven; commit(); return { proven }; },
    fault({ operation }) { state.faults.push(operation); commit(); return { operation }; },
    // Outside the agent surface: the trust root, the owner's audited opt-in, and the reviewer's decision.
    trust({ instance, publicKeyPem }) { state.trust[instance] = publicKeyPem; commit(); return { trusted: instance }; },
    enroll({ principal, workspace, enrolled }) {
      if (!PRINCIPALS[principal]?.owner) throw Object.assign(new Error("refused"), { code: "unauthorized" });
      state.enrolled[`${PRINCIPALS[principal].tenant}/${workspace}`] = enrolled;
      state.audit.push({ principal, workspace, enrolled }); commit();
      return { enrolled };
    },
    admit({ principal, candidateId }) {
      const entry = state.candidates[candidateId];
      if (!PRINCIPALS[principal]?.reviewer || entry?.scope !== scopeOf(PRINCIPALS[principal]) || entry.state !== "pending") {
        throw Object.assign(new Error("refused"), { code: "unauthorized" });
      }
      const letters = createHash("sha256").update(candidateId).digest("hex").replace(/[0189]/g, "a");
      Object.assign(entry, { state: "accepted_current", record_id: `mem_${letters.slice(0, 26)}`,
        recorded_at: ISSUED_AT, record_digest: sha256(candidateId) });
      commit();
      return { status: "accepted", candidate_id: candidateId, record_id: entry.record_id, decision_receipt_digest: sha256(`admit:${candidateId}`) };
    }
  };

  createInterface({ input: process.stdin }).on("line", line => {
    const { id, method, params } = JSON.parse(line);
    let reply;
    try { reply = { id, result: methods[method](params ?? {}) ?? null }; }
    catch (error) { reply = { id, error: { code: error.code ?? "internal", retriable: error.retriable } }; }
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  }).on("close", () => process.exit(0));
}

/** Start the service process; `restart()` kills it and starts a new one on the same store. */
export function startFakeMemoryService(storePath) {
  let child, pending, sequence = 0;
  const boot = () => {
    const replies = new Map();
    const spawned = spawn(process.execPath, [fileURLToPath(import.meta.url), storePath], { stdio: ["pipe", "pipe", "inherit"] });
    createInterface({ input: spawned.stdout }).on("line", line => {
      const reply = JSON.parse(line), waiter = replies.get(reply.id);
      replies.delete(reply.id);
      if (reply.error) waiter.reject(Object.assign(new Error("memory service refusal"), { code: reply.error.code, ...(reply.error.retriable === undefined ? {} : { retriable: reply.error.retriable }) }));
      else waiter.resolve(reply.result);
    });
    spawned.on("exit", () => { for (const waiter of replies.values()) waiter.reject(Object.assign(new Error("gone"), { code: "ECONNRESET" })); });
    spawned.stdin.on("error", () => {});
    child = spawned; pending = replies;
  };
  boot();
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    if (child.exitCode !== null || child.signalCode !== null) return reject(Object.assign(new Error("down"), { code: "ECONNREFUSED" }));
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  });
  const stop = () => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
  return {
    request, stop,
    async restart() { await stop(); boot(); },
    /** The trusted host port of ONE verified principal; h2a never names the principal. */
    port(principal, calls = []) {
      return {
        hostScope: "host-demo", purposeRef: "purpose-demo",
        resolveSession: ({ meta, headers }) => { calls.push("resolveSession"); return request("resolveSession", { principal, meta, headers }); },
        callTool: (name, args, { meta, headers }) => { calls.push(name); return request("callTool", { principal, meta, headers, name, args }); },
        ingest: (input, { meta, headers }) => { calls.push("ingest"); return request("ingest", { principal, meta, headers, input }); }
      };
    },
    /**
     * Stand-in for the typed host adapter of C1. `principals`
     * maps the verified h2a principal of a call to a service principal.
     */
    adapter({ entry, builtin, principals, calls = [] }) {
      const via = (method, call, params) => {
        calls.push({ method, principalRef: call.principalRef, headers: Object.keys(call.headers), ...(params.name ? { name: params.name } : {}) });
        return request(method, { principal: principals(call.principalRef), meta: call.meta, headers: call.headers, ...params });
      };
      return {
        contract: "sentropic.h2a-memory-host/v1", entry, builtin,
        resolveSession: (carrier, call) => via("resolveSession", { ...call, meta: { [SESSION_META_KEY]: carrier } }, {}),
        callTool: (name, args, call) => via("callTool", call, { name, args }),
        ingest: (input, call) => via("ingest", call, { input })
      };
    }
  };
}

/** Stand-in for the binding table of the installed mesh: a deployment binds, then the central opens. */
export function fakeHostBindings() {
  const bound = new Map();
  return {
    register(reference, open) {
      if (bound.has(reference)) hostRefusal("memory_host_binding_conflict");
      bound.set(reference, open);
      return () => bound.delete(reference);
    },
    create: async ({ hostBindingRef }) => (bound.get(hostBindingRef) ?? (() => hostRefusal("memory_host_unbound")))()
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) serve(process.argv[2]);
